import sharp from 'sharp';
import { pool } from '../config/db.js';
import { createProductImageStorage } from './ProductImageService.js';
import { ProductPublicUpdateService } from './ProductPublicUpdateService.js';
import { analyzeDisplayFraming, bindDisplayFraming, originalDisplayFraming, publicDisplayFraming, sameImageComposition } from './ProductImageFraming.js';
import { processMerchantProductImage } from './ProductImageProcessor.js';
import { deliveryBase, IMAGE_SLOTS, managedImageUrl, prepareVariant, publishObjects,
  sha256, stableSiteImageUrl, withImageLock } from './ProductImageLifecycle.js';

// Explicit migration only: no HTTP route, worker, startup hook or deletion.
const SITE_SLOTS = IMAGE_SLOTS.filter(slot => slot.role.startsWith('site-'));
const BACKUP_SLOTS = [{ role: 'original', key: 'original_storage_key', url: 'original_url' }, ...IMAGE_SLOTS];
const canonical = value => JSON.stringify(value, (_key, item) => item && typeof item === 'object'
  && !Array.isArray(item) ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item);
const same = (left, right) => canonical(left) === canonical(right);
const snapshotOf = row => Object.fromEntries(Object.entries(row).filter(([key]) => key !== 'article'));
const validId = value => Number.isSafeInteger(Number(value)) && Number(value) > 0;
const result = (status, id, reason, extra = {}) => ({ status, id: Number(id), ...(reason ? { reason } : {}), ...extra });
const conflict = (reason, extra = {}) => Object.assign(new Error(reason), { cleanPhotoConflict: true, ...extra });
const derivedKey = (key, productId) => new RegExp(`^products/${Number(productId)}/(processed|merchant)/[A-Za-z0-9][A-Za-z0-9._-]*\\.webp$`).test(String(key || ''));
const exactEtag = etag => typeof etag === 'string' && Boolean(etag.trim()) && etag.trim() !== '*' && !/[\r\n]/.test(etag);
const loadLedger = async (db, row) => (await db.query(`SELECT * FROM product_image_objects
  WHERE image_id=$1 OR storage_key=ANY($2::text[]) ORDER BY storage_key`,
[row.id, BACKUP_SLOTS.map(slot => row[slot.key])])).rows;

function eligibility(row) {
  if (!row) return 'MISSING_IMAGE';
  if (row.processing_status !== 'PROCESSED' || !['PROCESSED', 'ORIGINAL'].includes(row.display_mode)) return 'NOT_PROCESSED';
  if (BACKUP_SLOTS.some(slot => !row[slot.key] || !row[slot.url])) return 'INCOMPLETE_OBJECTS';
  if (row.display_mode === 'PROCESSED'
    && (row.url !== row.processed_url_1600 || row.storage_key !== row.processed_storage_key_1600)) return 'INCONSISTENT_CURRENT_IMAGE';
  if (new Set(BACKUP_SLOTS.map(slot => row[slot.key])).size !== BACKUP_SLOTS.length) return 'SHARED_OBJECT_KEYS';
  return null;
}

async function checkedRead(storage, key) {
  const first = await storage.head(key);
  const body = await storage.read(key);
  const last = await storage.head(key);
  if (!Buffer.isBuffer(body) || !body.length) throw new Error(`Empty source object: ${key}`);
  if (first.ETag !== last.ETag || Number(last.ContentLength) !== body.length) throw conflict('OBJECT_CHANGED_DURING_READ', { key });
  return { body, sha256: sha256(body), etag: last.ETag ?? null };
}

async function routesFor(db, storage, row, ledger) {
  const routes = {};
  const base = deliveryBase();
  for (const slot of SITE_SLOTS) {
    const key = row[slot.key], url = row[slot.url];
    if (!derivedKey(key, row.product_id)) throw new Error(`Unsafe derivative key: ${slot.role}`);
    const current = ledger.find(object => object.storage_key === key);
    if (current && (Number(current.image_id) !== Number(row.id) || Number(current.product_id) !== Number(row.product_id)
      || current.role !== slot.role)) throw new Error(`Derivative ledger ownership mismatch: ${slot.role}`);
    if (url === storage.publicUrl(key)) { routes[slot.role] = 'DIRECT'; continue; }
    const hash = /\/([a-f0-9]{64})\.webp$/.exec(String(url))?.[1];
    const stable = base && url === stableSiteImageUrl(row.id, slot.role, base);
    if (!base || (!stable && (!hash || url !== managedImageUrl(row.id, slot.role, hash, base)))
      || current?.state !== 'CURRENT' || !current.published_at || !/^[a-f0-9]{64}$/.test(current.sha256 || '')
      || (!stable && !ledger.some(object => object.role === slot.role && object.sha256 === hash
        && object.public_url === url && object.published_at))) throw new Error(`Unpublished managed URL: ${slot.role}`);
    routes[slot.role] = 'MANAGED';
  }
  return routes;
}

async function dimensions(body, width, role) {
  const metadata = await sharp(body, { limitInputPixels: 80_000_000, failOn: 'warning' }).metadata();
  if (!metadata.width || !metadata.height || Number(metadata.pages || 1) !== 1 || metadata.format !== 'webp'
    || (role === 'merchant-1500' && (metadata.width !== width || metadata.height !== width))) {
    throw new Error(`Unexpected processed canvas: ${role}`);
  }
  return { width: metadata.width, height: metadata.height, standard: metadata.width === width && metadata.height === width };
}

function cleanFrame(row, key, request, prepared) {
  const previous = prepared?.displayFrame ?? (row.image_display_frame && typeof row.image_display_frame === 'object'
    ? row.image_display_frame : originalDisplayFraming(1500, 1500));
  return bindDisplayFraming({ ...previous, stamp: null }, { ...row, storage_key: key, processing_request_id: request });
}

function preparedFingerprint(prepared) {
  return canonical({ snapshot: prepared.snapshot, routeMode: prepared.routeMode, outputSha256: prepared.outputSha256,
    ledgerSnapshot: prepared.ledgerSnapshot,
    displayFrame: prepared.displayFrame, sourceProof: prepared.sourceProof,
    beforeObjects: prepared.beforeObjects?.map(({ role, key, url, sha256: hash, etag }) => ({ role, key, url, sha256: hash, etag })) });
}

function validatePrepared(prepared) {
  if (!validId(prepared?.id) || Number(prepared.snapshot?.id) !== Number(prepared.id)
    || eligibility(prepared.snapshot) || !Array.isArray(prepared.ledgerSnapshot) || !Array.isArray(prepared.beforeObjects)
    || prepared.beforeObjects.length !== BACKUP_SLOTS.length) throw new Error('Invalid prepared clean photo');
  for (const slot of BACKUP_SLOTS) {
    const found = prepared.beforeObjects.filter(object => object.role === slot.role);
    const object = found[0];
    if (found.length !== 1 || object.key !== prepared.snapshot[slot.key] || object.url !== prepared.snapshot[slot.url]
      || !Buffer.isBuffer(object.body) || !object.body.length || sha256(object.body) !== object.sha256) {
      throw new Error(`Prepared backup checksum mismatch: ${slot.role}`);
    }
  }
  for (const slot of SITE_SLOTS) {
    const body = prepared.outputs?.[slot.role];
    if (!Buffer.isBuffer(body) || !body.length || sha256(body) !== prepared.outputSha256?.[slot.role]
      || !['DIRECT', 'MANAGED'].includes(prepared.routeMode?.[slot.role])) throw new Error(`Prepared output checksum mismatch: ${slot.role}`);
  }
  if (!prepared.outputs['site-1500'].equals(prepared.beforeObjects.find(object => object.role === 'merchant-1500').body)) {
    throw new Error('Clean master must be the unchanged merchant canvas');
  }
  if (prepared.sourceProof != null) {
    if (prepared.sourceProof.method !== 'IMMUTABLE_ORIGINAL_EXACT_MERCHANT'
      || prepared.sourceProof.processingMode !== prepared.snapshot.image_processing_mode
      || prepared.sourceProof.originalSha256 !== prepared.beforeObjects.find(object => object.role === 'original').sha256
      || prepared.sourceProof.merchantSha256 !== prepared.beforeObjects.find(object => object.role === 'merchant-1500').sha256) {
      throw new Error('Prepared original-to-merchant proof mismatch');
    }
  }
  if (prepared.displayFrame != null && (!prepared.sourceProof || prepared.snapshot.display_mode !== 'PROCESSED'
    || !publicDisplayFraming(prepared.displayFrame) || prepared.displayFrame.stamp !== null)) {
    throw new Error('Prepared clean display frame is invalid');
  }
}

export async function prepareCleanProductPhoto(imageId, { db = pool, storage = createProductImageStorage() } = {}) {
  if (!validId(imageId)) throw new Error('Invalid photo identifier');
  const id = Number(imageId);
  const row = (await db.query('SELECT pi.*,p.article FROM product_images pi JOIN products p ON p.id=pi.product_id WHERE pi.id=$1', [id])).rows[0];
  const reason = eligibility(row);
  if (reason) return result('SKIPPED', id, reason, { article: row?.article });
  try {
    const ledger = await loadLedger(db, row);
    const routeMode = await routesFor(db, storage, row, ledger);
    const sources = await Promise.all(BACKUP_SLOTS.map(async slot => {
      const object = await checkedRead(storage, row[slot.key]);
      const canvas = slot.role !== 'original' ? await dimensions(object.body, slot.size, slot.role) : null;
      const known = ledger.find(item => item.storage_key === row[slot.key]);
      if (known?.sha256 && known.sha256 !== object.sha256) throw new Error(`Source ledger checksum mismatch: ${slot.role}`);
      if (routeMode[slot.role] === 'DIRECT' && !exactEtag(object.etag)) throw new Error(`Missing conditional replacement ETag: ${slot.role}`);
      return { object: { role: slot.role, key: row[slot.key], url: row[slot.url], ...object }, canvas };
    }));
    const beforeObjects = sources.map(source => source.object);
    const clean = beforeObjects.find(object => object.role === 'merchant-1500').body;
    const site = beforeObjects.find(object => object.role === 'site-1500').body;
    const modes = [...new Set([row.image_branding_mode, 'FULL_BRANDED', 'STAMP_ONLY', 'CLEAN'])]
      .filter(mode => ['FULL_BRANDED', 'STAMP_ONLY', 'CLEAN'].includes(mode));
    let alignment = site.equals(clean) ? 'EXACT_CLEAN' : null;
    for (const mode of modes) {
      if (alignment) break;
      if (await sameImageComposition(site, clean, mode)) alignment = mode;
    }
    const historicalCanvas = sources.some(source => source.object.role.startsWith('site-') && !source.canvas.standard);
    let sourceProof, displayFrame;
    if (!alignment || historicalCanvas) {
      // Historical 1600px rectangular canvases and earlier scale policies cannot
      // be certified with the current overlay mask. An exact reconstruction of
      // the existing CLEAN merchant object from its immutable original is a
      // stronger source check; a visual resemblance alone never enables this.
      const original = beforeObjects.find(object => object.role === 'original');
      const merchant = beforeObjects.find(object => object.role === 'merchant-1500');
      const config = row.image_processing_config && typeof row.image_processing_config === 'object' ? row.image_processing_config : {};
      const options = { processingMode: row.image_processing_mode,
        ...(config.crop ? { crop: config.crop } : {}),
        ...(config.cropPaddingRatio !== undefined ? { cropPaddingRatio: config.cropPaddingRatio } : {}) };
      const reproduced = await processMerchantProductImage(original.body, options);
      if (sha256(reproduced.variant) !== merchant.sha256) return result('SKIPPED', id, 'CLEAN_CANVAS_NOT_ALIGNED', {
        article: row.article, detail: 'Immutable original does not reproduce the stored CLEAN merchant canvas' });
      sourceProof = { method: 'IMMUTABLE_ORIGINAL_EXACT_MERCHANT', processingMode: row.image_processing_mode,
        originalSha256: original.sha256, merchantSha256: merchant.sha256 };
      alignment = 'EXACT_ORIGINAL_MERCHANT';
      if (row.display_mode === 'PROCESSED') displayFrame = await analyzeDisplayFraming(clean, {
        // Old URL-based reviewed windows describe the previous canvas. Analyse
        // these proven clean pixels without carrying those historical bounds.
        processed: true, cleanSource: true, brandingMode: 'CLEAN' });
    }
    const outputs = { 'site-1500': Buffer.from(clean) };
    const quality = row.image_processing_mode === 'LEGACY' ? 89 : 90;
    for (const slot of SITE_SLOTS.slice(1)) outputs[slot.role] = await sharp(clean)
      .resize({ width: slot.size, height: slot.size, fit: 'fill', withoutEnlargement: true })
      .webp({ quality, effort: 5, smartSubsample: true }).toBuffer();
    const outputSha256 = Object.fromEntries(SITE_SLOTS.map(slot => [slot.role, sha256(outputs[slot.role])]));
    const unchanged = row.image_branding_mode === 'CLEAN' && row.image_display_frame?.stamp === null
      && row.processed_width === 1500 && row.processed_height === 1500
      && SITE_SLOTS.every(slot => beforeObjects.find(object => object.role === slot.role).sha256 === outputSha256[slot.role]);
    return { status: unchanged ? 'UNCHANGED' : 'READY', id, article: row.article, snapshot: snapshotOf(row),
      ledgerSnapshot: ledger, routeMode, beforeObjects, outputs, outputSha256, alignment,
      ...(sourceProof ? { sourceProof } : {}), ...(displayFrame ? { displayFrame } : {}) };
  } catch (error) {
    return result('SKIPPED', id, error.cleanPhotoConflict ? error.message : 'UNSAFE_OR_UNREADABLE_SOURCE', { article: row.article, detail: error.message });
  }
}

async function checkLive(prepared, storage) {
  const entries = await Promise.all(prepared.beforeObjects.map(async object => {
    const current = await checkedRead(storage, object.key);
    const planned = prepared.routeMode[object.role] === 'DIRECT' ? prepared.outputSha256[object.role] : null;
    if (current.sha256 !== object.sha256 && current.sha256 !== planned) throw conflict('STORED_OBJECT_CHANGED', { role: object.role, key: object.key });
    if (planned && !exactEtag(current.etag)) throw conflict('MISSING_CURRENT_ETAG', { role: object.role });
    return [object.role, current];
  }));
  return new Map(entries);
}

const changedFields = new Set(['storage_key', ...SITE_SLOTS.map(slot => slot.key), 'image_branding_mode',
  'image_display_frame', 'processing_request_id', 'processed_at', 'processed_width', 'processed_height']);
const cleanupObject = ({ role, key, url, sha256: hash, body }) => ({ role, key, url, sha256: hash, byte_size: body.length });
function retiredManagedObjects(prepared, applied) {
  return SITE_SLOTS.filter(slot => prepared.routeMode[slot.role] === 'MANAGED'
    && applied[slot.key] !== prepared.snapshot[slot.key])
    .map(slot => cleanupObject(prepared.beforeObjects.find(object => object.role === slot.role)));
}
async function alreadyApplied(prepared, row, db, storage) {
  if (!row || BigInt(row.processing_request_id) !== BigInt(prepared.snapshot.processing_request_id) + 1n
    || row.image_branding_mode !== 'CLEAN' || row.image_display_frame?.stamp != null
    || row.processed_width !== 1500 || row.processed_height !== 1500) return false;
  const retained = photo => Object.fromEntries(Object.entries(photo).filter(([key]) => !changedFields.has(key)));
  if (!same(retained(row), retained(prepared.snapshot))) return false;
  const expectedFrame = cleanFrame(prepared.snapshot, row.storage_key, row.processing_request_id, prepared);
  const withoutTime = frame => Object.fromEntries(Object.entries(frame || {}).filter(([key]) => key !== 'updatedAt'));
  if (!same(withoutTime(row.image_display_frame), withoutTime(expectedFrame))) return false;
  const ledger = await loadLedger(db, row);
  await routesFor(db, storage, row, ledger);
  for (const slot of SITE_SLOTS) {
    const object = ledger.find(item => item.storage_key === row[slot.key] && item.role === slot.role);
    if (object?.state !== 'CURRENT' || !object.published_at || object.sha256 !== prepared.outputSha256[slot.role]
      || (await checkedRead(storage, row[slot.key])).sha256 !== object.sha256) return false;
  }
  for (const role of ['original', 'merchant-1500']) {
    const before = prepared.beforeObjects.find(item => item.role === role);
    if ((await checkedRead(storage, before.key)).sha256 !== before.sha256) return false;
  }
  return true;
}

async function restoreReplacements(prepared, storage) {
  const restored = [], untouched = [], failures = [];
  for (const object of prepared.beforeObjects.filter(item => prepared.routeMode[item.role] === 'DIRECT').reverse()) {
    if (object.sha256 === prepared.outputSha256[object.role]) continue;
    try {
      const live = await checkedRead(storage, object.key);
      if (live.sha256 === object.sha256) continue;
      if (live.sha256 !== prepared.outputSha256[object.role]) { untouched.push(object.key); continue; }
      await storage.replaceWebp(object.key, object.body, { ifMatch: live.etag });
      if ((await checkedRead(storage, object.key)).sha256 !== object.sha256) throw new Error('Restored object checksum mismatch');
      restored.push(object.key);
    } catch (error) { failures.push({ key: object.key, message: error.message }); }
  }
  return { restored, untouched, failures };
}

export async function applyCleanProductPhoto(prepared, { db = pool, storage = createProductImageStorage(), backup } = {}) {
  if (prepared?.status !== 'READY') return prepared;
  validatePrepared(prepared);
  if (typeof backup !== 'function') throw new Error('A durable backup callback is required before publication');
  const id = Number(prepared.id), fingerprint = preparedFingerprint(prepared);
  const locked = await withImageLock(db, id, async session => {
    let row = (await session.query('SELECT * FROM product_images WHERE id=$1', [id])).rows[0];
    if (!row || !same(row, prepared.snapshot)) {
      if (await alreadyApplied(prepared, row, session, storage)) return result('UNCHANGED', id, 'ALREADY_PUBLISHED', {
        appliedSnapshot: row, outputSha256: prepared.outputSha256, cleanupCandidates: retiredManagedObjects(prepared, row) });
      return result('CONFLICT', id, 'PHOTO_CHANGED');
    }
    const ledger = await loadLedger(session, row);
    let routes;
    try {
      routes = await routesFor(session, storage, row, ledger);
      if (!same(routes, prepared.routeMode)) return result('CONFLICT', id, 'PHOTO_ROUTES_CHANGED');
      await checkLive(prepared, storage);
    } catch (error) { return result('CONFLICT', id, error.message); }
    const receipt = await backup({ snapshot: prepared.snapshot, ledger: prepared.ledgerSnapshot, objects: prepared.beforeObjects,
      beforeObjects: prepared.beforeObjects, outputs: prepared.outputs, outputSha256: prepared.outputSha256, routeMode: prepared.routeMode,
      ...(prepared.sourceProof ? { sourceProof: prepared.sourceProof } : {}), ...(prepared.displayFrame ? { displayFrame: prepared.displayFrame } : {}) });
    if (receipt == null || receipt === false) throw new Error('Durable backup callback must return a receipt');
    validatePrepared(prepared);
    if (fingerprint !== preparedFingerprint(prepared)) throw new Error('Prepared photo changed during backup');
    row = (await session.query('SELECT * FROM product_images WHERE id=$1', [id])).rows[0];
    if (!row || !same(row, prepared.snapshot)) return result('CONFLICT', id, 'PHOTO_CHANGED_DURING_BACKUP', { backup: receipt });
    const variants = [];
    for (const slot of SITE_SLOTS) {
      if (routes[slot.role] === 'MANAGED') {
        const variant = await prepareVariant(session, storage, row, slot, prepared.outputs[slot.role]);
        variants.push({ ...variant, url: row[slot.url], preservePublicUrl: true });
      } else variants.push({ ...slot, key: row[slot.key], url: row[slot.url], hash: prepared.outputSha256[slot.role], reused: false, preservePublicUrl: true });
    }
    const cleanupCandidates = variants.filter(item => routes[item.role] === 'MANAGED'
      && item.key !== row[SITE_SLOTS.find(slot => slot.role === item.role).key])
      .map(item => cleanupObject(prepared.beforeObjects.find(object => object.role === item.role)));
    let transactionOpen = false, replacementsStarted = false, commitStarted = false;
    try {
      await session.query('BEGIN'); transactionOpen = true;
      const current = (await session.query('SELECT * FROM product_images WHERE id=$1 FOR UPDATE', [id])).rows[0];
      if (!current || !same(current, prepared.snapshot)) throw conflict('PHOTO_CHANGED_BEFORE_PUBLICATION');
      let live = await checkLive(prepared, storage);
      if (fingerprint !== preparedFingerprint(prepared)) throw new Error('Prepared photo changed before publication');
      validatePrepared(prepared);
      replacementsStarted = true;
      for (const slot of SITE_SLOTS.filter(item => routes[item.role] === 'DIRECT')) {
        const object = prepared.beforeObjects.find(item => item.role === slot.role);
        const currentObject = live.get(slot.role);
        if (currentObject.sha256 !== prepared.outputSha256[slot.role]) {
          try { await storage.replaceWebp(object.key, prepared.outputs[slot.role], { ifMatch: currentObject.etag }); }
          catch (error) { if (error?.$metadata?.httpStatusCode === 412 || error?.name === 'PreconditionFailed') throw conflict('STORED_OBJECT_CHANGED_DURING_REPLACEMENT', { cause: error }); throw error; }
        }
        if ((await checkedRead(storage, object.key)).sha256 !== prepared.outputSha256[slot.role]) throw conflict('REPLACEMENT_CHECKSUM_MISMATCH');
        const registered = await session.query(`INSERT INTO product_image_objects
          (storage_key,image_id,product_id,role,sha256,byte_size,state,public_url,legacy_public,published_at)
          VALUES($1,$2,$3,$4,$5,$6,'CURRENT',$7,TRUE,NOW()) ON CONFLICT(storage_key) DO UPDATE SET
          sha256=EXCLUDED.sha256,byte_size=EXCLUDED.byte_size,state='CURRENT',public_url=EXCLUDED.public_url,
          legacy_public=TRUE,published_at=COALESCE(product_image_objects.published_at,NOW()),delete_after=NULL,last_error=NULL
          WHERE product_image_objects.image_id=EXCLUDED.image_id AND product_image_objects.product_id=EXCLUDED.product_id
          AND product_image_objects.role=EXCLUDED.role RETURNING storage_key`,
        [object.key, id, row.product_id, slot.role, prepared.outputSha256[slot.role], prepared.outputs[slot.role].length, object.url]);
        if (!registered.rows[0]) throw conflict('DERIVATIVE_LEDGER_OWNERSHIP_CHANGED');
      }
      // Original and merchant sources are read again immediately before publication.
      live = await checkLive(prepared, storage);
      if (SITE_SLOTS.some(slot => routes[slot.role] === 'DIRECT' && live.get(slot.role).sha256 !== prepared.outputSha256[slot.role])) throw conflict('REPLACED_OBJECT_CHANGED_BEFORE_PUBLICATION');
      for (const item of variants.filter(variant => routes[variant.role] === 'MANAGED')) {
        if ((await checkedRead(storage, item.key)).sha256 !== prepared.outputSha256[item.role]) throw conflict('STAGED_OBJECT_CHANGED_BEFORE_PUBLICATION');
      }
      validatePrepared(prepared);
      const latest = (await session.query('SELECT * FROM product_images WHERE id=$1 FOR UPDATE', [id])).rows[0];
      if (!latest || !same(latest, prepared.snapshot)) throw conflict('PHOTO_CHANGED_DURING_PUBLICATION');
      const request = (BigInt(row.processing_request_id) + 1n).toString();
      const frame = cleanFrame(row, row.display_mode === 'PROCESSED' ? variants[0].key : row.storage_key, request, prepared);
      const updated = await session.query(`UPDATE product_images SET
        processed_storage_key_1600=$2,processed_storage_key_1200=$3,processed_storage_key_800=$4,processed_storage_key_400=$5,
        storage_key=CASE WHEN display_mode='PROCESSED' THEN $2 ELSE storage_key END,
        image_branding_mode='CLEAN',image_display_frame=$6::jsonb,processed_width=1500,processed_height=1500,
        processing_request_id=processing_request_id+1,processed_at=CURRENT_TIMESTAMP
        WHERE id=$1 AND processing_request_id=$7 RETURNING *`,
      [id, ...variants.map(item => item.key), JSON.stringify(frame), row.processing_request_id]);
      if (!updated.rows[0]) throw conflict('PHOTO_GENERATION_CHANGED');
      await publishObjects(session, row, variants);
      await ProductPublicUpdateService.touch(row.product_id, session);
      commitStarted = true;
      await session.query('COMMIT'); transactionOpen = false;
      return result('APPLIED', id, null, { article: prepared.article, backup: receipt, appliedSnapshot: updated.rows[0],
        outputSha256: prepared.outputSha256, cleanupCandidates, reused: variants.every(item => item.reused) });
    } catch (error) {
      if (transactionOpen) await session.query('ROLLBACK').catch(() => {});
      if (commitStarted) {
        let after;
        try {
          after = (await session.query('SELECT * FROM product_images WHERE id=$1', [id])).rows[0];
          if (await alreadyApplied(prepared, after, session, storage)) return result('APPLIED', id, 'COMMIT_RESPONSE_RECOVERED', {
            backup: receipt, appliedSnapshot: after, outputSha256: prepared.outputSha256, cleanupCandidates });
        } catch (checkError) { throw Object.assign(new Error('Publication outcome is unknown; retain backup and resume without blind rollback'), { cause: error, verificationError: checkError, backup: receipt }); }
        if (!same(after, prepared.snapshot)) return result('CONFLICT', id, 'PUBLICATION_OUTCOME_CHANGED', { backup: receipt });
      }
      const rollback = replacementsStarted ? await restoreReplacements(prepared, storage) : { restored: [], untouched: [], failures: [] };
      if (error.cleanPhotoConflict && !rollback.failures.length) return result('CONFLICT', id, error.message, { backup: receipt, rollback });
      throw Object.assign(error, { backup: receipt, rollback });
    }
  });
  return locked?.busy ? result('CONFLICT', id, 'PHOTO_BUSY') : locked;
}
