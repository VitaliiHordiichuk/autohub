import test, { before, beforeEach, afterEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import sharp from 'sharp';
import { pool } from '../config/db.js';
import { IMAGE_SLOTS, managedImageUrl, sha256, stableSiteImageUrl } from './ProductImageLifecycle.js';
import { analyzeDisplayFraming, bindDisplayFraming, currentDisplayFraming, originalDisplayFraming } from './ProductImageFraming.js';
import { productImageBrandingOverlay, processMerchantProductImage } from './ProductImageProcessor.js';
import { prepareCleanProductPhoto, applyCleanProductPhoto } from './CleanProductPhotoBatch.js';

const enabled = process.env.NODE_ENV === 'test' && /_test$/.test(process.env.DB_NAME || '')
  && ['127.0.0.1', 'localhost', '::1'].includes(process.env.DB_HOST);
const previousBase = process.env.PRODUCT_IMAGE_DELIVERY_BASE_URL;
let productId, row, clean, branded, original, objects, storage, uploads, replacements;
const etag = body => `"${createHash('md5').update(body).digest('hex')}"`;
const current = async () => (await pool.query('SELECT * FROM product_images WHERE id=$1', [row.id])).rows[0];
const ledger = async () => (await pool.query('SELECT * FROM product_image_objects WHERE image_id=$1 ORDER BY storage_key', [row.id])).rows;
const urls = photo => [photo.url, photo.original_url, ...IMAGE_SLOTS.map(slot => photo[slot.url])];
const prepare = (options = {}) => prepareCleanProductPhoto(row.id, { db: pool, storage, ...options });
const apply = (prepared, options = {}) => applyCleanProductPhoto(prepared,
  { db: pool, storage, backup: async () => 'durable-local-backup', ...options });

before(async () => {
  assert.ok(enabled, 'A new isolated local *_test PostgreSQL cluster is required');
  process.env.PRODUCT_IMAGE_DELIVERY_BASE_URL = 'https://maka.example.test/api/product-media';
  productId = (await pool.query('SELECT id FROM products ORDER BY id LIMIT 1')).rows[0].id;
  original = await sharp({ create: { width: 900, height: 700, channels: 3, background: '#29415c' } }).png().toBuffer();
  const part = await sharp({ create: { width: 950, height: 680, channels: 3, background: '#29415c' } }).png().toBuffer();
  clean = await sharp({ create: { width: 1500, height: 1500, channels: 3, background: '#fff' } })
    .composite([{ input: part, left: 275, top: 410 }]).webp({ quality: 90, effort: 5, smartSubsample: true }).toBuffer();
  const overlay = await productImageBrandingOverlay('FULL_BRANDED', 1500);
  branded = await sharp(clean).composite([{ input: overlay, raw: { width: 1500, height: 1500, channels: 4 } }])
    .webp({ quality: 90, effort: 5, smartSubsample: true }).toBuffer();
});

beforeEach(async () => {
  if (!enabled) return;
  objects = new Map(); uploads = []; replacements = [];
  storage = {
    read: async key => { if (!objects.has(key)) throw Object.assign(new Error('Missing test object'), { name: 'NoSuchKey' }); return Buffer.from(objects.get(key)); },
    head: async key => { const body = await storage.read(key); return { ETag: etag(body), ContentLength: body.length }; },
    verify: async (key, body) => assert.deepEqual(await storage.read(key), body),
    uploadWebp: async (key, body) => { assert.ok(!objects.has(key), 'immutable staging must not overwrite'); objects.set(key, Buffer.from(body)); uploads.push(key); },
    replaceWebp: async (key, body, { ifMatch }) => {
      assert.match(key, /\/(processed|merchant)\/[^/]+\.webp$/);
      if ((await storage.head(key)).ETag !== ifMatch) throw Object.assign(new Error('ETag changed'), { name: 'PreconditionFailed', $metadata: { httpStatusCode: 412 } });
      objects.set(key, Buffer.from(body)); replacements.push(key); return { ETag: etag(body) };
    },
    publicUrl: key => `https://r2.example.test/${key}`,
  };
  const key = `products/${productId}/originals/clean-batch-${randomUUID()}.png`;
  row = (await pool.query(`INSERT INTO product_images(product_id,url,original_url,original_storage_key,storage_key,
    source,processing_status,display_mode,image_branding_mode,image_processing_mode,image_processing_config)
    VALUES($1,$2,$2,$3,$3,'TEST','PROCESSED','PROCESSED','FULL_BRANDED','PRODUCT_FOCUS',$4::jsonb) RETURNING *`,
  [productId, storage.publicUrl(key), key, JSON.stringify({ crop: { left: .1, top: .2, width: .7, height: .6 }, cropPaddingRatio: .08 })])).rows[0];
  objects.set(key, original);
  await pool.query(`INSERT INTO product_image_objects(storage_key,image_id,product_id,role,sha256,byte_size,state,public_url,legacy_public)
    VALUES($1,$2,$3,'original',$4,$5,'CURRENT',$6,TRUE)`, [key, row.id, productId, sha256(original), original.length, storage.publicUrl(key)]);
  for (const slot of IMAGE_SLOTS) {
    const body = slot.role === 'merchant-1500' ? clean : slot.size === 1500 ? branded
      : await sharp(branded).resize(slot.size, slot.size).webp({ quality: 90, effort: 5, smartSubsample: true }).toBuffer();
    const objectKey = `products/${productId}/${slot.role === 'merchant-1500' ? 'merchant' : 'processed'}/legacy-${row.id}-${slot.role}.webp`;
    const hash = sha256(body), url = storage.publicUrl(objectKey);
    objects.set(objectKey, body);
    await pool.query(`UPDATE product_images SET ${slot.key}=$2,${slot.url}=$3 WHERE id=$1`, [row.id, objectKey, url]);
    await pool.query(`INSERT INTO product_image_objects(storage_key,image_id,product_id,role,sha256,byte_size,state,public_url,legacy_public,published_at)
      VALUES($1,$2,$3,$4,$5,$6,'CURRENT',$7,TRUE,NOW())`, [objectKey, row.id, productId, slot.role, hash, body.length, url]);
  }
  await pool.query('UPDATE product_images SET url=processed_url_1600,storage_key=processed_storage_key_1600 WHERE id=$1', [row.id]);
  row = await current();
  const frame = bindDisplayFraming({ ...originalDisplayFraming(), mode: 'MANUAL',
    crop: { left: .12, top: .18, width: .72, height: .61 }, stamp: { left: .64, top: .9, width: .33, height: .07 } }, row);
  await pool.query('UPDATE product_images SET image_display_frame=$2::jsonb WHERE id=$1', [row.id, JSON.stringify(frame)]);
  row = await current();
});

afterEach(async () => {
  if (!enabled || !row) return;
  await pool.query('DELETE FROM product_images WHERE id=$1', [row.id]);
  await pool.query('DELETE FROM product_image_objects WHERE image_id=$1', [row.id]);
});
after(async () => {
  if (previousBase === undefined) delete process.env.PRODUCT_IMAGE_DELIVERY_BASE_URL;
  else process.env.PRODUCT_IMAGE_DELIVERY_BASE_URL = previousBase;
  await pool.end();
});

async function managed() {
  for (const slot of IMAGE_SLOTS) {
    const url = slot.role.startsWith('site-') ? stableSiteImageUrl(row.id, slot.role)
      : managedImageUrl(row.id, slot.role, sha256(objects.get(row[slot.key])));
    await pool.query(`UPDATE product_images SET ${slot.url}=$2 WHERE id=$1`, [row.id, url]);
    await pool.query('UPDATE product_image_objects SET public_url=$2,legacy_public=FALSE WHERE storage_key=$1',
      [row[slot.key], managedImageUrl(row.id, slot.role, sha256(objects.get(row[slot.key])))]);
  }
  await pool.query('UPDATE product_images SET url=processed_url_1600 WHERE id=$1', [row.id]);
  row = await current();
}

function observedDb(observe) {
  return {
    query: (sql, args) => observe(sql, args, pool),
    connect: async () => { const session = await pool.connect(); return {
      query: (sql, args) => observe(sql, args, session), release: error => session.release(error),
    }; },
  };
}

async function historicalCanvas({ rectangular = false, originalDisplay = false, mode = 'LEGACY' } = {}) {
  const config = mode === 'PRODUCT_FOCUS' ? row.image_processing_config : {};
  const merchant = (await processMerchantProductImage(original, { processingMode: mode, ...config })).variant;
  objects.set(row.merchant_storage_key_1500, merchant);
  await pool.query('UPDATE product_image_objects SET sha256=$2,byte_size=$3 WHERE storage_key=$1',
    [row.merchant_storage_key_1500, sha256(merchant), merchant.length]);
  let master;
  if (rectangular) master = await sharp(original).resize({ width: 1600, height: 1600, fit: 'inside' }).png().toBuffer();
  else {
    // Before the current 85% fill policy, the same source occupied ~94%.
    const larger = await sharp(original).resize({ width: 1402, height: 1402, fit: 'inside' }).png().toBuffer();
    const size = await sharp(larger).metadata();
    master = await sharp({ create: { width: 1500, height: 1500, channels: 3, background: '#fff' } })
      .composite([{ input: larger, left: Math.floor((1500 - size.width) / 2), top: Math.floor((1500 - size.height) / 2) }]).png().toBuffer();
  }
  const meta = await sharp(master).metadata(), raw = await productImageBrandingOverlay('FULL_BRANDED', 1500);
  const overlay = await sharp(raw, { raw: { width: 1500, height: 1500, channels: 4 } }).resize(meta.width, meta.height).png().toBuffer();
  master = await sharp(master).composite([{ input: overlay }]).png().toBuffer();
  for (const slot of IMAGE_SLOTS.filter(item => item.role.startsWith('site-'))) {
    const edge = rectangular && slot.size === 1500 ? 1600 : slot.size;
    const body = await sharp(master).resize({ width: edge, height: edge, fit: rectangular ? 'inside' : 'fill' }).webp({ quality: 89 }).toBuffer();
    objects.set(row[slot.key], body);
    await pool.query('UPDATE product_image_objects SET sha256=$2,byte_size=$3 WHERE storage_key=$1', [row[slot.key], sha256(body), body.length]);
  }
  await pool.query(`UPDATE product_images SET image_processing_mode=$2,image_processing_config=$3::jsonb,
    processed_width=$4,processed_height=$5,original_width=900,original_height=700 WHERE id=$1`,
  [row.id, mode, JSON.stringify(config), meta.width, meta.height]);
  if (originalDisplay) await pool.query("UPDATE product_images SET display_mode='ORIGINAL',url=original_url,storage_key=original_storage_key WHERE id=$1", [row.id]);
  row = await current();
  if (originalDisplay) await pool.query('UPDATE product_images SET image_display_frame=$2::jsonb WHERE id=$1',
    [row.id, JSON.stringify(bindDisplayFraming({ ...row.image_display_frame, imageWidth: 900, imageHeight: 700 }, row))]);
  row = await current();
  return merchant;
}

test('preparation is read-only, checks historical alignment and retains every source and URL', async () => {
  const previousKey = row.processed_storage_key_1600;
  const realFormatKey = `products/${productId}/processed/a1673340300-photo-695-19db073d-d73e-42f3-9861-a65b35e841e0-1500.webp`;
  objects.set(realFormatKey, objects.get(previousKey)); objects.delete(previousKey);
  await pool.query('UPDATE product_image_objects SET storage_key=$2,public_url=$3 WHERE storage_key=$1', [previousKey, realFormatKey, storage.publicUrl(realFormatKey)]);
  await pool.query("UPDATE product_images SET processed_storage_key_1600=$2,storage_key=$2,processed_url_1600=$3,url=$3,image_branding_mode='CLEAN' WHERE id=$1",
    [row.id, realFormatKey, storage.publicUrl(realFormatKey)]);
  const writes = [], before = await current(), oldLedger = await ledger();
  const db = observedDb((sql, args, connection) => { if (/^\s*(UPDATE|INSERT|DELETE|BEGIN)/i.test(sql)) writes.push(sql); return connection.query(sql, args); });
  const prepared = await prepare({ db });
  assert.equal(prepared.status, 'READY'); assert.equal(prepared.alignment, 'FULL_BRANDED');
  assert.equal(prepared.snapshot.image_branding_mode, 'CLEAN', 'stale metadata must not skip actual branded bytes');
  assert.equal(prepared.beforeObjects.length, 6); assert.ok(prepared.beforeObjects.every(object => sha256(object.body) === object.sha256 && object.etag));
  assert.deepEqual(prepared.outputs['site-1500'], clean);
  assert.deepEqual(Object.values(prepared.routeMode), ['DIRECT', 'DIRECT', 'DIRECT', 'DIRECT']);
  assert.deepEqual(writes, []); assert.deepEqual(await current(), before); assert.deepEqual(await ledger(), oldLedger);
  assert.equal(uploads.length + replacements.length, 0);
});

test('direct publication backs up first, keeps every URL and object count, clears stamp and preserves both crops', async () => {
  const prepared = await prepare(), before = await current(), initialCount = objects.size;
  let backedUp = false;
  const replace = storage.replaceWebp;
  storage.replaceWebp = async (...args) => { assert.equal(backedUp, true); return replace(...args); };
  const applied = await apply(prepared, { backup: async payload => {
    assert.deepEqual(payload.snapshot, before); assert.equal(payload.objects.length, 6);
    assert.equal(replacements.length + uploads.length, 0); backedUp = true; return 'fsynced';
  } });
  assert.equal(applied.status, 'APPLIED'); assert.equal(applied.backup, 'fsynced'); assert.deepEqual(applied.cleanupCandidates, []);
  const after = await current();
  assert.deepEqual(urls(after), urls(before)); assert.equal(after.id, before.id); assert.equal(objects.size, initialCount);
  assert.equal(after.image_branding_mode, 'CLEAN'); assert.deepEqual(after.image_processing_config, before.image_processing_config);
  assert.equal(after.image_processing_mode, before.image_processing_mode); assert.deepEqual(after.image_display_frame.crop, before.image_display_frame.crop);
  assert.equal(currentDisplayFraming(after).stamp, null); assert.equal(after.image_display_frame.sourceRequest, after.processing_request_id);
  assert.deepEqual(objects.get(after.original_storage_key), original); assert.deepEqual(objects.get(after.merchant_storage_key_1500), clean);
  assert.ok((await ledger()).filter(object => object.role.startsWith('site-')).every(object => object.legacy_public && object.state === 'CURRENT'));
  const count = replacements.length;
  const replay = await apply(prepared);
  assert.equal(replay.status, 'UNCHANGED'); assert.equal(replay.cleanupCandidates.length, 0);
  assert.equal((await prepare()).status, 'UNCHANGED');
  assert.equal(replacements.length, count);
});

test('managed publication retains stable and content-addressed aliases, merchant and original; returns retired site keys', async () => {
  await managed();
  const slot = IMAGE_SLOTS[1], hash = sha256(objects.get(row[slot.key]));
  await pool.query(`UPDATE product_images SET ${slot.url}=$2 WHERE id=$1`, [row.id, managedImageUrl(row.id, slot.role, hash)]);
  const before = await current(), prepared = await prepare();
  assert.equal(prepared.status, 'READY'); assert.ok(Object.values(prepared.routeMode).every(mode => mode === 'MANAGED'));
  const applied = await apply(prepared), after = await current();
  assert.equal(applied.status, 'APPLIED'); assert.deepEqual(urls(after), urls(before));
  assert.equal(after.original_storage_key, before.original_storage_key); assert.equal(after.merchant_storage_key_1500, before.merchant_storage_key_1500);
  assert.equal(replacements.length, 0); assert.equal(uploads.length, 4); assert.equal(applied.cleanupCandidates.length, 4);
  const oldKeys = new Set(applied.cleanupCandidates.map(object => object.key));
  assert.ok((await ledger()).filter(object => oldKeys.has(object.storage_key)).every(object => object.state === 'RETIRED' && object.published_at));
  const replay = await apply(prepared);
  assert.equal(replay.status, 'UNCHANGED'); assert.equal(replay.cleanupCandidates.length, 4);
  assert.equal((await prepare()).status, 'UNCHANGED');
});

test('ORIGINAL display remains exactly original while only derived slots are cleaned', async () => {
  await pool.query("UPDATE product_images SET display_mode='ORIGINAL',url=original_url,storage_key=original_storage_key WHERE id=$1", [row.id]);
  const before = await current(), prepared = await prepare();
  assert.equal(prepared.status, 'READY'); assert.equal((await apply(prepared)).status, 'APPLIED');
  const after = await current();
  for (const field of ['display_mode', 'url', 'storage_key', 'original_url', 'original_storage_key', 'merchant_url_1500', 'merchant_storage_key_1500']) assert.equal(after[field], before[field], field);
  assert.deepEqual(objects.get(before.original_storage_key), original); assert.equal(currentDisplayFraming(after).stamp, null);
});

test('historical rectangular canvas needs exact original proof and publishes correct 1500 metadata with a fresh CLEAN frame', async () => {
  const merchant = await historicalCanvas({ rectangular: true }), before = await current();
  assert.equal(before.processed_width, 1600); assert.notEqual(before.processed_height, 1600);
  const prepared = await prepare();
  assert.equal(prepared.status, 'READY'); assert.equal(prepared.alignment, 'EXACT_ORIGINAL_MERCHANT');
  assert.equal(prepared.sourceProof.originalSha256, sha256(original)); assert.equal(prepared.sourceProof.merchantSha256, sha256(merchant));
  assert.equal(prepared.displayFrame.mode, 'AUTO'); assert.equal(prepared.displayFrame.imageWidth, 1500);
  assert.notDeepEqual(prepared.displayFrame.crop, before.image_display_frame.crop);
  const applied = await apply(prepared), after = await current();
  assert.equal(applied.status, 'APPLIED'); assert.deepEqual(urls(after), urls(before));
  assert.equal(after.processed_width, 1500); assert.equal(after.processed_height, 1500);
  assert.equal(after.original_width, before.original_width); assert.equal(after.original_height, before.original_height);
  assert.deepEqual(currentDisplayFraming(after).crop, prepared.displayFrame.crop); assert.equal(currentDisplayFraming(after).stamp, null);
  assert.deepEqual(objects.get(after.processed_storage_key_1600), merchant);
  assert.equal((await apply(prepared)).status, 'UNCHANGED');
});

test('older square fill and manual processing recipe are accepted only through exact source reproduction', async () => {
  await historicalCanvas({ mode: 'PRODUCT_FOCUS' });
  const before = await current(), prepared = await prepare();
  assert.equal(prepared.status, 'READY'); assert.equal(prepared.alignment, 'EXACT_ORIGINAL_MERCHANT');
  assert.equal(prepared.sourceProof.processingMode, 'PRODUCT_FOCUS');
  assert.equal((await apply(prepared)).status, 'APPLIED');
  const after = await current();
  assert.deepEqual(after.image_processing_config, before.image_processing_config); assert.equal(after.image_processing_mode, 'PRODUCT_FOCUS');
  assert.deepEqual(currentDisplayFraming(after).crop, prepared.displayFrame.crop);
});

test('fresh CLEAN framing does not reuse a reviewed URL window from the older canvas', async () => {
  const merchant = await historicalCanvas({ rectangular: true });
  const previousArticle = (await pool.query('SELECT article FROM products WHERE id=$1', [productId])).rows[0].article;
  try {
    await pool.query("UPDATE products SET article='B66961520' WHERE id=$1", [productId]);
    const previousKey = row.processed_storage_key_1600;
    const key = `products/${productId}/processed/b66961520-photo-670-historical-1600.webp`, url = storage.publicUrl(key);
    objects.set(key, objects.get(previousKey)); objects.delete(previousKey);
    await pool.query('UPDATE product_image_objects SET storage_key=$2,public_url=$3 WHERE storage_key=$1', [previousKey, key, url]);
    await pool.query('UPDATE product_images SET processed_storage_key_1600=$2,storage_key=$2,processed_url_1600=$3,url=$3 WHERE id=$1', [row.id, key, url]);
    const prepared = await prepare();
    assert.equal(prepared.status, 'READY'); assert.equal(prepared.alignment, 'EXACT_ORIGINAL_MERCHANT');
    assert.deepEqual(prepared.displayFrame, await analyzeDisplayFraming(merchant, { processed: true, cleanSource: true, brandingMode: 'CLEAN' }));
    assert.notEqual(prepared.displayFrame.reason, 'REVIEWED_SOURCE');
  } finally { await pool.query('UPDATE products SET article=$2 WHERE id=$1', [productId, previousArticle]); }
});

test('historical fallback preserves ORIGINAL framing, visible source and all original dimensions', async () => {
  await historicalCanvas({ rectangular: true, originalDisplay: true });
  const before = await current(), prepared = await prepare();
  assert.equal(prepared.status, 'READY'); assert.equal(prepared.alignment, 'EXACT_ORIGINAL_MERCHANT');
  assert.equal(prepared.displayFrame, undefined);
  assert.equal((await apply(prepared)).status, 'APPLIED');
  const after = await current();
  for (const field of ['url', 'storage_key', 'display_mode', 'original_width', 'original_height']) assert.equal(after[field], before[field]);
  assert.deepEqual(after.image_display_frame.crop, before.image_display_frame.crop);
  assert.equal(after.image_display_frame.imageWidth, before.image_display_frame.imageWidth);
  assert.equal(after.image_display_frame.imageHeight, before.image_display_frame.imageHeight);
  assert.equal(currentDisplayFraming(after).stamp, null);
});

test('a rectangular site does not authorize a wrong clean merchant, even with consistent ledger checksums', async () => {
  await historicalCanvas({ rectangular: true });
  const foreign = await sharp({ create: { width: 1500, height: 1500, channels: 3, background: '#b62918' } }).webp().toBuffer();
  objects.set(row.merchant_storage_key_1500, foreign);
  await pool.query('UPDATE product_image_objects SET sha256=$2,byte_size=$3 WHERE storage_key=$1', [row.merchant_storage_key_1500, sha256(foreign), foreign.length]);
  const prepared = await prepare();
  assert.equal(prepared.status, 'SKIPPED'); assert.equal(prepared.reason, 'CLEAN_CANVAS_NOT_ALIGNED');
  assert.match(prepared.detail, /Immutable original does not reproduce/); assert.equal(replacements.length + uploads.length, 0);
});

test('historical partial replacement recovers COMMIT and frame proof, while a backup-time frame mutation is rejected', async () => {
  await historicalCanvas({ rectangular: true });
  const changed = await prepare();
  await assert.rejects(apply(changed, { backup: async () => { changed.displayFrame.crop.left += .01; return 'backup'; } }), /changed during backup/);
  const changedProof = await prepare();
  await assert.rejects(apply(changedProof, { backup: async () => { changedProof.sourceProof.merchantSha256 = '0'.repeat(64); return 'backup'; } }), /original-to-merchant proof mismatch/);
  assert.equal(replacements.length + uploads.length, 0);
  const prepared = await prepare(), first = prepared.beforeObjects.find(object => object.role === 'site-1500');
  await storage.replaceWebp(first.key, prepared.outputs[first.role], { ifMatch: first.etag });
  const db = observedDb(async (sql, args, connection) => {
    const value = await connection.query(sql, args); if (sql === 'COMMIT') throw new Error('lost historical COMMIT response'); return value;
  });
  const applied = await apply(prepared, { db });
  assert.equal(applied.status, 'APPLIED'); assert.equal(applied.reason, 'COMMIT_RESPONSE_RECOVERED');
  assert.deepEqual(currentDisplayFraming(await current()).crop, prepared.displayFrame.crop);
  assert.equal((await apply(prepared)).status, 'UNCHANGED'); assert.equal(replacements.filter(key => key === first.key).length, 1);
});

test('six independent source reads overlap, while conditional replacements remain sequential', async () => {
  const head = storage.head, replace = storage.replaceWebp;
  let heads = 0, maxHeads = 0, puts = 0, maxPuts = 0;
  storage.head = async (...args) => { heads++; maxHeads = Math.max(maxHeads, heads); await new Promise(resolve => setTimeout(resolve, 2)); try { return await head(...args); } finally { heads--; } };
  storage.replaceWebp = async (...args) => { puts++; maxPuts = Math.max(maxPuts, puts); await new Promise(resolve => setTimeout(resolve, 2)); try { return await replace(...args); } finally { puts--; } };
  const prepared = await prepare(); assert.equal(prepared.status, 'READY'); assert.equal(maxHeads, 6);
  assert.equal((await apply(prepared)).status, 'APPLIED'); assert.equal(maxPuts, 1); assert.equal(maxHeads, 6);
});

test('misalignment, unsupported public URL and source corruption are rejected without writes', async () => {
  const before = await current();
  const other = await sharp({ create: { width: 1500, height: 1500, channels: 3, background: '#b62918' } }).webp().toBuffer();
  objects.set(row.merchant_storage_key_1500, other);
  await pool.query('UPDATE product_image_objects SET sha256=$2,byte_size=$3 WHERE storage_key=$1', [row.merchant_storage_key_1500, sha256(other), other.length]);
  assert.equal((await prepare()).reason, 'CLEAN_CANVAS_NOT_ALIGNED');
  objects.set(row.merchant_storage_key_1500, clean);
  await pool.query('UPDATE product_image_objects SET sha256=$2,byte_size=$3 WHERE storage_key=$1', [row.merchant_storage_key_1500, sha256(clean), clean.length]);
  await pool.query('UPDATE product_images SET processed_url_400=$2 WHERE id=$1', [row.id, 'https://untrusted.example/photo.webp']);
  assert.match((await prepare()).detail, /Unpublished managed/);
  await pool.query('UPDATE product_images SET processed_url_400=$2 WHERE id=$1', [row.id, before.processed_url_400]);
  const prepared = await prepare(); objects.set(row.original_storage_key, Buffer.from('changed original'));
  let backups = 0;
  assert.equal((await apply(prepared, { backup: async () => { backups++; return 'backup'; } })).status, 'CONFLICT');
  assert.equal(backups, 0); assert.equal(replacements.length + uploads.length, 0);
});

test('SQL publication failure rolls back direct replacements without losing original, merchant or ledger', async () => {
  const prepared = await prepare(), before = await current(), previousLedger = await ledger();
  const db = observedDb((sql, args, connection) => { if (/UPDATE products/.test(sql)) throw new Error('injected publication failure'); return connection.query(sql, args); });
  await assert.rejects(apply(prepared, { db }), error => error.message === 'injected publication failure' && error.rollback.restored.length === 4);
  assert.deepEqual(await current(), before); assert.deepEqual(await ledger(), previousLedger);
  for (const object of prepared.beforeObjects) assert.deepEqual(objects.get(object.key), object.body);
  assert.equal((await apply(prepared)).status, 'APPLIED');
});

test('partial prior replacement resumes using backed-up old bytes and does not duplicate the first replacement', async () => {
  const prepared = await prepare(), first = prepared.beforeObjects.find(object => object.role === 'site-1500');
  await storage.replaceWebp(first.key, prepared.outputs[first.role], { ifMatch: first.etag });
  const result = await apply(prepared, { backup: async payload => {
    assert.equal(payload.objects.find(object => object.role === first.role).sha256, first.sha256);
    assert.notEqual(first.sha256, prepared.outputSha256[first.role]); return 'preserved-pre-crash-backup';
  } });
  assert.equal(result.status, 'APPLIED'); assert.equal(replacements.filter(key => key === first.key).length, 1);
  assert.equal(replacements.length, 4);
});

test('replacement failure never overwrites a concurrent third-party object during rollback', async () => {
  const prepared = await prepare(), first = prepared.beforeObjects.find(object => object.role === 'site-1500');
  const other = Buffer.from('third-party-owned-content');
  const replace = storage.replaceWebp; let count = 0;
  storage.replaceWebp = async (...args) => {
    count++;
    if (count === 2) { objects.set(first.key, other); throw new Error('injected upload failure'); }
    return replace(...args);
  };
  await assert.rejects(apply(prepared), error => error.message === 'injected upload failure' && error.rollback.untouched.includes(first.key));
  assert.deepEqual(objects.get(first.key), other); assert.deepEqual(objects.get(row.original_storage_key), original);
  assert.deepEqual(objects.get(row.merchant_storage_key_1500), clean); assert.equal((await current()).image_branding_mode, 'FULL_BRANDED');
});

test('conditional replacement conflict rolls back our earlier writes while preserving the third-party replacement', async () => {
  const prepared = await prepare(), second = prepared.beforeObjects.find(object => object.role === 'site-1200');
  const foreign = Buffer.from('third-party replacement wins its ETag race');
  const replace = storage.replaceWebp; let calls = 0;
  storage.replaceWebp = async (...args) => { calls++; if (calls === 2) objects.set(second.key, foreign); return replace(...args); };
  const applied = await apply(prepared);
  assert.equal(applied.status, 'CONFLICT'); assert.equal(applied.reason, 'STORED_OBJECT_CHANGED_DURING_REPLACEMENT');
  assert.deepEqual(applied.rollback.untouched, [second.key]); assert.equal(applied.rollback.restored.length, 1);
  assert.deepEqual(objects.get(second.key), foreign); assert.equal((await current()).image_branding_mode, 'FULL_BRANDED');
  assert.equal(replacements.length, 2, 'one successful write plus its conditional rollback, no fallback for the losing object');
});

test('managed staged failures retain the same durable backup payload and retry without duplicate uploads', async () => {
  await managed(); const prepared = await prepare(), before = await current();
  let savedBackup;
  const backup = async payload => {
    const serialized = JSON.stringify(payload);
    if (savedBackup === undefined) savedBackup = serialized; else assert.equal(serialized, savedBackup);
    return 'same-durable-backup';
  };
  const db = observedDb((sql, args, connection) => { if (/UPDATE products/.test(sql)) throw new Error('injected managed publication failure'); return connection.query(sql, args); });
  await assert.rejects(apply(prepared, { db, backup }), /injected managed publication failure/);
  assert.deepEqual(await current(), before); assert.ok((await ledger()).some(object => object.state === 'STAGED'));
  const count = uploads.length;
  assert.equal((await apply(prepared, { backup })).status, 'APPLIED'); assert.equal(uploads.length, count);
});

test('framing edit during managed staging wins whole-row CAS and leaves staged objects accounted', async () => {
  await managed(); const prepared = await prepare(), before = await current();
  const upload = storage.uploadWebp; let edited = false;
  const frame = { ...before.image_display_frame, crop: { left: .2, top: .2, width: .6, height: .5 } };
  storage.uploadWebp = async (...args) => { await upload(...args); if (!edited) {
    edited = true; await pool.query('UPDATE product_images SET image_display_frame=$2::jsonb WHERE id=$1', [row.id, JSON.stringify(frame)]);
  } };
  const result = await apply(prepared), after = await current();
  assert.equal(result.status, 'CONFLICT'); assert.equal(result.reason, 'PHOTO_CHANGED_BEFORE_PUBLICATION');
  assert.deepEqual(after.image_display_frame, frame); assert.deepEqual(urls(after), urls(before));
  assert.equal(after.processing_request_id, before.processing_request_id); assert.ok((await ledger()).some(object => object.state === 'STAGED'));
});

test('changed outputs, missing backup acknowledgement and lost COMMIT responses fail safely', async () => {
  const corrupted = await prepare(); corrupted.outputs['site-400'] = Buffer.from('bad output');
  await assert.rejects(apply(corrupted), /output checksum/);
  const prepared = await prepare(); await assert.rejects(apply(prepared, { backup: async () => undefined }), /backup.*receipt/);
  assert.equal(replacements.length + uploads.length, 0);
  const db = observedDb(async (sql, args, connection) => {
    const value = await connection.query(sql, args); if (sql === 'COMMIT') throw new Error('lost COMMIT response'); return value;
  });
  const result = await apply(prepared, { db });
  assert.equal(result.status, 'APPLIED'); assert.equal(result.reason, 'COMMIT_RESPONSE_RECOVERED');
  assert.equal((await current()).image_branding_mode, 'CLEAN'); assert.equal(replacements.length, 4);
});
