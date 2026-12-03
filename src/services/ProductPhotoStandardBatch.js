import { pool } from '../config/db.js';
import { createProductImageStorage } from './ProductImageService.js';
import { processStandardProductPhoto } from './ProductPhotoStandard.js';
import { ProductPublicUpdateService } from './ProductPublicUpdateService.js';
import { bindDisplayFraming, currentDisplayFraming, normalizeDisplayCrop, originalDisplayFraming } from './ProductImageFraming.js';
import { IMAGE_SLOTS, prepareVariant, preservedManagedImageUrls, publishObjects, sha256, transaction, withImageLock } from './ProductImageLifecycle.js';

// Internal, explicitly invoked migration helper. It has no HTTP route, queue,
// timer or startup hook. Dry preparation may only SELECT and read source bytes.
const canonical = value => JSON.stringify(value, (_key, item) => item && typeof item === 'object'
  && !Array.isArray(item) ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item);
const same = (left, right) => canonical(left) === canonical(right);
const configOf = row => row.image_processing_config && typeof row.image_processing_config === 'object'
  ? row.image_processing_config : {};
const snapshotOf = row => Object.fromEntries(Object.entries(row).filter(([key]) => key !== 'article'));
const skip = (id, reason, article) => ({ status: 'SKIPPED', id: Number(id), reason, article });

function eligibility(row) {
  if (!row) return 'MISSING_IMAGE';
  if (row.processing_status === 'PROCESSING') return 'PROCESSING';
  if (row.processing_status !== 'PROCESSED' || row.display_mode !== 'PROCESSED') return 'NOT_PROCESSED';
  if (!row.original_storage_key || !row.original_url) return 'MISSING_ORIGINAL';
  if (IMAGE_SLOTS.some(slot => !row[slot.key] || !row[slot.url])) return 'INCOMPLETE_DERIVATIVES';
  const config = configOf(row);
  const frame = row.image_display_frame;
  if (config.photoStandardVersion === 1 && config.preservePublicUrls === true
    && row.image_branding_mode === 'CLEAN') return 'ALREADY_STANDARD';
  if (['MANUAL', 'ORIGINAL'].includes(frame?.mode) || frame?.reason === 'REVIEWED_SOURCE') return 'PROTECTED_DISPLAY_FRAME';
  if (row.image_review_status !== 'APPROVED') return 'EXISTING_REVIEW';
  if (row.image_processing_mode === 'PRODUCT_FOCUS') {
    if (!normalizeDisplayCrop(config.crop)) return 'INVALID_MANUAL_CROP';
  } else if (config.crop) return 'UNCONFIRMED_SOURCE_CROP';
  return null;
}

function publicationAllowed(processed, recipe) {
  if (processed?.automaticPublicationAllowed !== true || processed.metadata?.reviewStatus !== 'APPROVED') return false;
  return recipe.processingMode === 'PRODUCT_FOCUS'
    ? processed.metadata.detectionMethod === 'MANUAL' && processed.metadata.detectionConfidence === 'MANUAL'
    : processed.metadata.detectionMethod === 'AUTO_CONTENT_BOUNDS' && processed.metadata.detectionConfidence === 'HIGH';
}

function outputBuffers(processed) {
  return IMAGE_SLOTS.map(slot => ({ role: slot.role, body: slot.role === 'merchant-1500'
    ? processed?.merchant?.variant : processed?.variants?.[slot.size] }));
}

function outputHashes(processed) {
  return Object.fromEntries(outputBuffers(processed).map(({ role, body }) => {
    if (!Buffer.isBuffer(body) || !body.length) throw new Error(`Missing standard output: ${role}`);
    return [role, sha256(body)];
  }));
}

function recipeFor(row) {
  const previous = configOf(row);
  const manual = row.image_processing_mode === 'PRODUCT_FOCUS';
  return { brandingMode: 'CLEAN', processingMode: manual ? 'PRODUCT_FOCUS' : 'PRODUCT_MAX',
    processingConfig: { photoStandardVersion: 1, preservePublicUrls: true,
      ...(manual ? { crop: normalizeDisplayCrop(previous.crop) } : {}),
      ...(manual && previous.cropPaddingRatio !== undefined ? { cropPaddingRatio: previous.cropPaddingRatio } : {}),
    } };
}

const publicationFields = new Set(['url', 'storage_key', ...IMAGE_SLOTS.flatMap(slot => [slot.key, slot.url]),
  'original_width', 'original_height', 'processed_width', 'processed_height', 'image_quality_status',
  'processing_version', 'image_review_status', 'image_review_reason', 'image_branding_mode',
  'image_processing_mode', 'image_processing_config', 'image_display_frame', 'processing_request_id',
  'processing_status', 'display_mode', 'processing_error', 'processed_at']);

async function isExactPreviousPublication(db, row, prepared) {
  if (!row || BigInt(row.processing_request_id) !== BigInt(prepared.snapshot.processing_request_id) + 1n
    || row.processing_status !== 'PROCESSED' || row.display_mode !== 'PROCESSED'
    || row.image_branding_mode !== prepared.recipe.brandingMode
    || row.image_processing_mode !== prepared.recipe.processingMode
    || !same(row.image_processing_config, prepared.recipe.processingConfig)
    || row.image_review_status !== 'APPROVED' || row.image_review_reason !== null
    || row.url !== prepared.snapshot.url
    || IMAGE_SLOTS.some(slot => row[slot.url] !== prepared.snapshot[slot.url])) return false;
  const immutableFields = photo => Object.fromEntries(Object.entries(photo).filter(([key]) => !publicationFields.has(key)));
  if (!same(immutableFields(row), immutableFields(prepared.snapshot))) return false;
  const frame = currentDisplayFraming(row);
  if (frame?.mode !== 'ORIGINAL' || frame.reason !== 'STANDARDIZED_CANVAS'
    || !same(frame.crop, { left: 0, top: 0, width: 1, height: 1 })) return false;
  await preservedManagedImageUrls(db, row);
  const objects = (await db.query('SELECT * FROM product_image_objects WHERE image_id=$1 ORDER BY storage_key', [row.id])).rows;
  return IMAGE_SLOTS.every(slot => objects.some(object => object.role === slot.role
    && object.storage_key === row[slot.key] && object.state === 'CURRENT' && object.published_at
    && object.sha256 === prepared.outputSha256[slot.role]));
}

export async function prepareProductPhotoStandard(imageId, {
  db = pool, storage = createProductImageStorage(), processStandard = processStandardProductPhoto,
} = {}) {
  const id = Number(imageId);
  if (!Number.isSafeInteger(id) || id <= 0) throw new Error('Invalid photo identifier');
  const found = await db.query('SELECT pi.*,p.article FROM product_images pi JOIN products p ON p.id=pi.product_id WHERE pi.id=$1', [id]);
  const row = found.rows[0];
  const reason = eligibility(row);
  if (reason) return skip(id, reason, row?.article);
  try { await preservedManagedImageUrls(db, row); }
  catch (error) { return { ...skip(id, 'UNPRESERVABLE_PUBLIC_URLS', row.article), detail: error.message }; }
  let source;
  try { source = await storage.read(row.original_storage_key); }
  catch (error) { return { ...skip(id, 'UNREADABLE_ORIGINAL', row.article), detail: error.message }; }
  if (!Buffer.isBuffer(source) || !source.length) return skip(id, 'EMPTY_ORIGINAL', row.article);
  const recipe = recipeFor(row);
  const processed = await processStandard(source, { crop: recipe.processingConfig.crop,
    cropApproved: Boolean(recipe.processingConfig.crop), cropPaddingRatio: recipe.processingConfig.cropPaddingRatio });
  if (!publicationAllowed(processed, recipe)) return { ...skip(id, 'STANDARD_REQUIRES_REVIEW', row.article),
    metadata: processed?.metadata, automaticPublicationAllowed: processed?.automaticPublicationAllowed === true };
  const hashes = outputHashes(processed);
  return { status: 'READY', id, article: row.article, snapshot: snapshotOf(row),
    source, sourceSha256: sha256(source), recipe, processed, outputSha256: hashes };
}

export async function applyProductPhotoStandard(prepared, {
  db = pool, storage = createProductImageStorage(), backup,
} = {}) {
  if (prepared?.status !== 'READY') return prepared;
  if (typeof backup !== 'function') throw new Error('A durable backup callback is required before publication');
  const id = Number(prepared.id);
  if (!Number.isSafeInteger(id) || id <= 0 || Number(prepared.snapshot?.id) !== id) throw new Error('Invalid prepared photo');
  if (!same(prepared.recipe, recipeFor(prepared.snapshot)) || !publicationAllowed(prepared.processed, prepared.recipe)) {
    throw new Error('Prepared recipe is not approved for automatic publication');
  }
  if (!same(outputHashes(prepared.processed), prepared.outputSha256)) throw new Error('Prepared output checksum mismatch');
  const result = await withImageLock(db, id, async session => {
    const row = (await session.query('SELECT * FROM product_images WHERE id=$1', [id])).rows[0];
    if (!row || !same(row, prepared.snapshot)) {
      if (await isExactPreviousPublication(session, row, prepared)) return { status: 'UNCHANGED', id,
        reason: 'ALREADY_PUBLISHED', appliedSnapshot: row, outputSha256: prepared.outputSha256 };
      return { status: 'CONFLICT', id, reason: 'PHOTO_CHANGED' };
    }
    const reason = eligibility(row);
    if (reason) return skip(id, reason, prepared.article);
    const retainedUrls = await preservedManagedImageUrls(session, row);
    const ledger = (await session.query('SELECT * FROM product_image_objects WHERE image_id=$1 ORDER BY storage_key', [id])).rows;
    const objects = [];
    for (const slot of [{ role: 'original', key: 'original_storage_key', url: 'original_url' }, ...IMAGE_SLOTS]) {
      const body = await storage.read(row[slot.key]);
      if (!Buffer.isBuffer(body) || !body.length) throw new Error(`Backup source is unavailable: ${slot.role}`);
      const hash = sha256(body);
      const known = ledger.find(object => object.storage_key === row[slot.key] && object.role === slot.role);
      if (known?.sha256 && known.sha256 !== hash) throw new Error(`Stored backup checksum mismatch: ${slot.role}`);
      objects.push({ role: slot.role, key: row[slot.key], url: row[slot.url], sha256: hash, body });
    }
    if (objects[0].sha256 !== prepared.sourceSha256) throw new Error('Original source checksum changed');
    const receipt = await backup({ snapshot: row, ledger, objects, sourceSha256: prepared.sourceSha256,
      recipe: prepared.recipe, outputSha256: prepared.outputSha256 });
    // A framing edit does not take the image advisory lock or increment request
    // generation. Check the complete row again both here and under FOR UPDATE.
    const afterBackup = (await session.query('SELECT * FROM product_images WHERE id=$1', [id])).rows[0];
    if (!afterBackup || !same(afterBackup, prepared.snapshot)) return { status: 'CONFLICT', id, reason: 'PHOTO_CHANGED_DURING_BACKUP' };
    const variants = [];
    for (const [index, slot] of IMAGE_SLOTS.entries()) {
      const body = outputBuffers(prepared.processed)[index].body;
      if (sha256(body) !== prepared.outputSha256[slot.role]) throw new Error('Prepared output changed during backup');
      const variant = await prepareVariant(session, storage, row, slot, body);
      variants.push({ ...variant, url: retainedUrls[slot.role], preservePublicUrl: true });
    }
    return transaction(session, async () => {
      const current = (await session.query('SELECT * FROM product_images WHERE id=$1 FOR UPDATE', [id])).rows[0];
      if (!current || !same(current, prepared.snapshot)) return { status: 'CONFLICT', id, reason: 'PHOTO_CHANGED_BEFORE_PUBLICATION' };
      const request = BigInt(row.processing_request_id) + 1n;
      const frame = bindDisplayFraming({ ...originalDisplayFraming(1500, 1500),
        mode: 'ORIGINAL', reason: 'STANDARDIZED_CANVAS' }, { ...row, url: retainedUrls['site-1500'],
        storage_key: variants[0].key, processing_request_id: request.toString() });
      const metadata = prepared.processed.metadata;
      const updated = await session.query(`UPDATE product_images SET
        processed_url_1600=$2,processed_url_1200=$3,processed_url_800=$4,processed_url_400=$5,
        processed_storage_key_1600=$6,processed_storage_key_1200=$7,processed_storage_key_800=$8,processed_storage_key_400=$9,
        merchant_url_1500=$10,merchant_storage_key_1500=$11,url=$2,storage_key=$6,
        original_width=$12,original_height=$13,processed_width=$14,processed_height=$15,
        image_quality_status=$16,processing_version=$17,image_review_status='APPROVED',image_review_reason=NULL,
        image_branding_mode='CLEAN',image_processing_mode=$18,image_processing_config=$19::jsonb,
        image_display_frame=$20::jsonb,processing_request_id=processing_request_id+1,
        processing_status='PROCESSED',display_mode='PROCESSED',processing_error=NULL,processed_at=CURRENT_TIMESTAMP
        WHERE id=$1 AND processing_request_id=$21 RETURNING *`,
      [id, ...variants.slice(0, 4).map(item => item.url), ...variants.slice(0, 4).map(item => item.key),
        variants[4].url, variants[4].key, metadata.originalWidth, metadata.originalHeight,
        metadata.processedWidth, metadata.processedHeight, metadata.qualityStatus,
        metadata.processingVersion, prepared.recipe.processingMode, JSON.stringify(prepared.recipe.processingConfig),
        JSON.stringify(frame), row.processing_request_id]);
      if (!updated.rows[0]) throw new Error('Photo generation changed during publication');
      await publishObjects(session, row, variants);
      await ProductPublicUpdateService.touch(row.product_id, session);
      return { status: 'APPLIED', id, article: prepared.article, backup: receipt,
        reused: variants.every(item => item.reused), appliedSnapshot: updated.rows[0], outputSha256: prepared.outputSha256 };
    });
  });
  return result?.busy ? { status: 'BUSY', id } : result;
}

export async function rollbackProductPhotoStandard({ snapshot, ledger, appliedSnapshot }, {
  db = pool, storage = createProductImageStorage(),
} = {}) {
  const id = Number(snapshot?.id);
  if (!Number.isSafeInteger(id) || id <= 0 || Number(appliedSnapshot?.id) !== id || !Array.isArray(ledger)) {
    throw new Error('A complete photo backup and exact applied snapshot are required for rollback');
  }
  const result = await withImageLock(db, id, async session => {
    const row = (await session.query('SELECT * FROM product_images WHERE id=$1', [id])).rows[0];
    if (!row || !same(row, appliedSnapshot)) return { status: 'CONFLICT', id, reason: 'PHOTO_CHANGED_AFTER_PUBLICATION' };
    await preservedManagedImageUrls(session, row);
    if (row.url !== snapshot.url || IMAGE_SLOTS.some(slot => row[slot.url] !== snapshot[slot.url])
      || row.original_url !== snapshot.original_url || row.original_storage_key !== snapshot.original_storage_key
      || snapshot.display_mode !== 'PROCESSED') throw new Error('Rollback cannot change public URLs or the original source');
    // A URL alias does not guarantee that its former physical object survived GC.
    // Restore missing backup files separately, then retry; never publish a broken set.
    for (const slot of [{ role: 'original', key: 'original_storage_key' }, ...IMAGE_SLOTS]) {
      const object = ledger.find(item => item.storage_key === snapshot[slot.key] && item.role === slot.role);
      if (!/^[a-f0-9]{64}$/.test(object?.sha256 || '')) throw new Error(`Rollback backup checksum is missing: ${slot.role}`);
      const body = await storage.read(snapshot[slot.key]);
      if (!Buffer.isBuffer(body) || sha256(body) !== object.sha256) throw new Error(`Rollback source checksum mismatch: ${slot.role}`);
    }
    return transaction(session, async () => {
      const current = (await session.query('SELECT * FROM product_images WHERE id=$1 FOR UPDATE', [id])).rows[0];
      if (!current || !same(current, appliedSnapshot)) return { status: 'CONFLICT', id, reason: 'PHOTO_CHANGED_BEFORE_ROLLBACK' };
      const patch = Object.fromEntries([...publicationFields].map(key => [key, snapshot[key]]));
      patch.processing_request_id = (BigInt(row.processing_request_id) + 1n).toString();
      patch.image_processing_config = { ...configOf(snapshot), preservePublicUrls: true };
      patch.image_display_frame = currentDisplayFraming(snapshot)
        ? bindDisplayFraming(snapshot.image_display_frame, { ...snapshot, processing_request_id: patch.processing_request_id })
        : snapshot.image_display_frame;
      const columns = Object.keys(patch);
      const values = columns.map(key => ['image_processing_config', 'image_display_frame'].includes(key)
        ? patch[key] == null ? null : JSON.stringify(patch[key]) : patch[key]);
      const assignments = columns.map((key, index) => `${key}=$${index + 2}${['image_processing_config', 'image_display_frame'].includes(key) ? '::jsonb' : ''}`);
      const updated = await session.query(`UPDATE product_images SET ${assignments.join(',')}
        WHERE id=$1 AND processing_request_id=$${values.length + 2} RETURNING *`,
      [id, ...values, row.processing_request_id]);
      if (!updated.rows[0]) throw new Error('Photo generation changed during rollback');
      const keys = IMAGE_SLOTS.map(slot => snapshot[slot.key]);
      await session.query(`UPDATE product_image_objects SET state='RETIRED',delete_after=NOW()+INTERVAL '7 days'
        WHERE image_id=$1 AND role<>'original' AND state='CURRENT' AND NOT(storage_key=ANY($2::text[]))`, [id, keys]);
      for (const slot of IMAGE_SLOTS) {
        const object = ledger.find(item => item.storage_key === snapshot[slot.key] && item.role === slot.role);
        const restored = await session.query(`UPDATE product_image_objects SET state='CURRENT',sha256=$3,byte_size=$4,
          published_at=$5,public_url=$6,legacy_public=$7,delete_after=NULL,last_error=$8
          WHERE storage_key=$1 AND image_id=$2 AND role=$9 RETURNING storage_key`,
        [object.storage_key, id, object.sha256, object.byte_size, object.published_at,
          object.public_url, object.legacy_public, object.last_error, slot.role]);
        if (!restored.rows[0]) throw new Error(`Rollback ledger object is missing: ${slot.role}`);
      }
      await ProductPublicUpdateService.touch(row.product_id, session);
      return { status: 'ROLLED_BACK', id, rolledBackSnapshot: updated.rows[0] };
    });
  });
  return result?.busy ? { status: 'BUSY', id } : result;
}
