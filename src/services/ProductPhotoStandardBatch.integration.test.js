import test, { before, beforeEach, afterEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import sharp from 'sharp';
import { pool } from '../config/db.js';
import { processProductImageRecord } from './ProductImageService.js';
import { IMAGE_SLOTS, managedImageUrl, sha256 } from './ProductImageLifecycle.js';
import { productImageBrandingOverlay } from './ProductImageProcessor.js';
import { bindDisplayFraming, currentDisplayFraming, originalDisplayFraming } from './ProductImageFraming.js';
import { prepareProductPhotoStandard, applyProductPhotoStandard, rollbackProductPhotoStandard } from './ProductPhotoStandardBatch.js';

const enabled = process.env.NODE_ENV === 'test' && /_test$/.test(process.env.DB_NAME || '')
  && ['127.0.0.1', 'localhost', '::1'].includes(process.env.DB_HOST);
const environmentNames = ['PRODUCT_IMAGE_DELIVERY_BASE_URL', 'SMART_PRODUCT_IMAGES_ENABLED',
  'PRODUCT_PHOTO_STANDARD_ENABLED', 'PRODUCT_IMAGE_DISPLAY_FRAMING_ENABLED'];
const originals = Object.fromEntries(environmentNames.map(name => [name, process.env[name]]));
let productId, source, row, objects, storage, uploads;

before(async () => {
  assert.ok(enabled, 'An isolated local *_test PostgreSQL cluster is required');
  process.env.PRODUCT_IMAGE_DELIVERY_BASE_URL = 'https://maka.example.test/api/product-media';
  process.env.SMART_PRODUCT_IMAGES_ENABLED = 'true';
  delete process.env.PRODUCT_PHOTO_STANDARD_ENABLED;
  delete process.env.PRODUCT_IMAGE_DISPLAY_FRAMING_ENABLED;
  productId = (await pool.query('SELECT id FROM products ORDER BY id LIMIT 1')).rows[0].id;
  const part = await sharp({ create: { width: 500, height: 350, channels: 3, background: '#243145' } }).png().toBuffer();
  source = await sharp({ create: { width: 1200, height: 900, channels: 3, background: '#ffffff' } })
    .composite([{ input: part, left: 350, top: 275 }]).png().toBuffer();
});

beforeEach(async () => {
  if (!enabled) return;
  objects = new Map(); uploads = [];
  storage = {
    read: async key => {
      if (!objects.has(key)) throw Object.assign(new Error('missing'), { name: 'NoSuchKey' });
      return objects.get(key);
    },
    verify: async (key, body) => assert.deepEqual(await storage.read(key), body),
    uploadWebp: async (key, body) => {
      assert.ok(!objects.has(key), 'never overwrite an immutable image');
      uploads.push(key); objects.set(key, Buffer.from(body));
    },
    publicUrl: key => `https://r2.example.test/${key}`,
  };
  const key = `products/${productId}/originals/batch-${randomUUID()}.png`;
  row = (await pool.query(`INSERT INTO product_images(product_id,url,original_url,
    original_storage_key,storage_key,source,processing_status,display_mode,image_branding_mode,
    image_processing_mode,image_processing_config)
    VALUES($1,$2,$2,$3,$3,'TEST','PROCESSING','ORIGINAL','FULL_BRANDED','PRODUCT_MAX','{}'::jsonb) RETURNING *`,
  [productId, storage.publicUrl(key), key])).rows[0];
  objects.set(key, source);
  await processProductImageRecord(row.id, pool, { storage });
  row = await current(); uploads = [];
});

afterEach(async () => {
  if (!enabled || !row) return;
  await pool.query('DELETE FROM product_images WHERE id=$1', [row.id]);
  await pool.query('DELETE FROM product_image_objects WHERE image_id=$1', [row.id]);
});
after(async () => {
  for (const name of environmentNames) {
    if (originals[name] === undefined) delete process.env[name]; else process.env[name] = originals[name];
  }
  await pool.end();
});

const current = async () => (await pool.query('SELECT * FROM product_images WHERE id=$1', [row.id])).rows[0];
const ledger = async () => (await pool.query('SELECT * FROM product_image_objects WHERE image_id=$1 ORDER BY storage_key', [row.id])).rows;
const urls = photo => [photo.url, ...IMAGE_SLOTS.map(slot => photo[slot.url])];
const prepare = (options = {}) => prepareProductPhotoStandard(row.id, { db: pool, storage, ...options });
const apply = (prepared, options = {}) => applyProductPhotoStandard(prepared,
  { db: pool, storage, backup: async () => 'durable-test-backup', ...options });

// New workers deliberately normalize stale FULL_BRANDED requests to CLEAN.
// These two staging/concurrency regressions need an actual historical branded
// object set, rather than relying on the current upload policy to create one.
async function historicalBrandedFixture() {
  const overlay = await productImageBrandingOverlay('FULL_BRANDED', 1500);
  const canvas = await sharp(objects.get(row.merchant_storage_key_1500))
    .composite([{ input: overlay, raw: { width: 1500, height: 1500, channels: 4 } }]).png().toBuffer();
  for (const slot of IMAGE_SLOTS.filter(item => item.role.startsWith('site-'))) {
    const body = await sharp(canvas).resize(slot.size, slot.size).webp({ quality: 90, effort: 5, smartSubsample: true }).toBuffer();
    const hash = sha256(body), key = `products/${productId}/processed/historical-${row.id}-${slot.role}.webp`;
    // A real historical source does not already have the future CLEAN object
    // available in storage. Retain its published alias metadata, as after GC.
    objects.delete(row[slot.key]);
    objects.set(key, body);
    await pool.query("UPDATE product_image_objects SET state='RETIRED' WHERE storage_key=$1", [row[slot.key]]);
    await pool.query(`INSERT INTO product_image_objects(storage_key,image_id,product_id,role,sha256,byte_size,state,public_url,published_at)
      VALUES($1,$2,$3,$4,$5,$6,'CURRENT',$7,NOW())`, [key, row.id, productId, slot.role, hash, body.length, managedImageUrl(row.id, slot.role, hash)]);
    await pool.query(`UPDATE product_images SET ${slot.key}=$2 WHERE id=$1`, [row.id, key]);
  }
  await pool.query("UPDATE product_images SET storage_key=processed_storage_key_1600,image_branding_mode='FULL_BRANDED' WHERE id=$1", [row.id]);
  row = await current();
}
function observedDatabase(writes, intercept = null) {
  const query = async (session, sql, parameters) => {
    if (/^\s*(UPDATE|INSERT|DELETE|BEGIN|COMMIT)/i.test(sql)) writes.push(sql);
    if (intercept) {
      const result = await intercept(sql, parameters, session);
      if (result !== undefined) return result;
    }
    return session.query(sql, parameters);
  };
  return { query: (sql, parameters) => query(pool, sql, parameters), connect: async () => {
    const session = await pool.connect();
    return { query: (sql, parameters) => query(session, sql, parameters), release: error => session.release(error) };
  } };
}

test('dry preparation is read-only and returns a serializable approved recipe plus checked output buffers', async () => {
  const before = await current(); const beforeLedger = await ledger(); const writes = [];
  const prepared = await prepare({ db: observedDatabase(writes) });
  assert.equal(prepared.status, 'READY');
  assert.ok(!Object.hasOwn(prepared.snapshot, 'article'));
  assert.equal(prepared.processed.automaticPublicationAllowed, true);
  assert.equal(prepared.processed.metadata.detectionConfidence, 'HIGH');
  assert.deepEqual(prepared.recipe, { brandingMode: 'CLEAN', processingMode: 'PRODUCT_MAX',
    processingConfig: { photoStandardVersion: 1, preservePublicUrls: true } });
  assert.equal(prepared.sourceSha256, sha256(source));
  assert.ok(IMAGE_SLOTS.every(slot => prepared.outputSha256[slot.role].length === 64));
  assert.deepEqual(writes, []); assert.equal(uploads.length, 0);
  assert.deepEqual(await current(), before); assert.deepEqual(await ledger(), beforeLedger);
});

test('REVIEW, direct URLs and protected display decisions are skipped without status, ledger or R2 writes', async () => {
  const writes = []; const db = observedDatabase(writes);
  const review = await prepare({ db, processStandard: async () => ({ automaticPublicationAllowed: false,
    metadata: { reviewStatus: 'NEEDS_REVIEW', detectionMethod: 'SAFE_FULL_FRAME', detectionConfidence: 'LOW' } }) });
  assert.equal(review.reason, 'STANDARD_REQUIRES_REVIEW');
  for (const frame of [{ mode: 'MANUAL' }, { mode: 'ORIGINAL' }, { mode: 'AUTO', reason: 'REVIEWED_SOURCE' }]) {
    await pool.query('UPDATE product_images SET image_display_frame=$2::jsonb WHERE id=$1', [row.id, JSON.stringify(frame)]);
    assert.equal((await prepare({ db })).reason, 'PROTECTED_DISPLAY_FRAME');
  }
  await pool.query('UPDATE product_images SET image_display_frame=NULL,merchant_url_1500=$2 WHERE id=$1',
    [row.id, 'https://r2.example.test/legacy-direct.webp']);
  assert.equal((await prepare({ db })).reason, 'UNPRESERVABLE_PUBLIC_URLS');
  assert.deepEqual(writes, []); assert.equal(uploads.length, 0);
});

test('successful migration awaits six-object backup, preserves every URL and row id, and resumes without duplicate work', async () => {
  const prepared = await prepare(); const before = await current(); const beforeLedger = await ledger();
  let backupDone = false; const writes = [];
  const db = observedDatabase(writes, sql => {
    if (/^\s*(UPDATE|INSERT|DELETE|BEGIN)/i.test(sql)) assert.equal(backupDone, true, 'backup completes before first mutation');
  });
  const result = await apply(prepared, { db, backup: async payload => {
    assert.deepEqual(payload.snapshot, before); assert.deepEqual(payload.ledger, beforeLedger);
    assert.equal(payload.objects.length, 6);
    assert.ok(payload.objects.every(object => sha256(object.body) === object.sha256));
    assert.equal(writes.length, 0); assert.equal(uploads.length, 0);
    await new Promise(resolve => setTimeout(resolve, 2)); backupDone = true; return 'fsynced-backup-marker';
  } });
  assert.equal(result.status, 'APPLIED'); assert.equal(result.backup, 'fsynced-backup-marker');
  const after = await current();
  assert.equal(after.id, before.id); assert.deepEqual(urls(after), urls(before));
  assert.equal(after.image_branding_mode, 'CLEAN');
  assert.deepEqual(after.image_processing_config, { photoStandardVersion: 1, preservePublicUrls: true });
  assert.equal(BigInt(after.processing_request_id), BigInt(before.processing_request_id) + 1n);
  assert.equal(currentDisplayFraming(after).reason, 'STANDARDIZED_CANVAS');
  assert.deepEqual(currentDisplayFraming(after).crop, { left: 0, top: 0, width: 1, height: 1 });
  assert.deepEqual(objects.get(after.original_storage_key), source);
  assert.equal((await pool.query('SELECT count(*) FROM product_images')).rows[0].count, '1');
  const afterUploads = uploads.length;
  assert.equal((await prepare()).reason, 'ALREADY_STANDARD');
  assert.equal(uploads.length, afterUploads);
});

test('approved raw PRODUCT_FOCUS crop and padding survive migration and replay exactly', async () => {
  const crop = { left: .2, top: .15, width: .65, height: .7 };
  await pool.query("UPDATE product_images SET image_processing_mode='PRODUCT_FOCUS',image_processing_config=$2::jsonb WHERE id=$1",
    [row.id, JSON.stringify({ crop, cropPaddingRatio: .08 })]);
  const prepared = await prepare();
  assert.equal(prepared.status, 'READY'); assert.equal(prepared.recipe.processingMode, 'PRODUCT_FOCUS');
  assert.deepEqual(prepared.recipe.processingConfig.crop, crop);
  const expected = Buffer.from(prepared.processed.variants[1500]);
  await apply(prepared);
  const after = await current();
  assert.deepEqual(after.image_processing_config.crop, crop);
  assert.equal(after.image_processing_config.cropPaddingRatio, .08);
  assert.deepEqual(objects.get(after.processed_storage_key_1600), expected);
});

test('a failed or missing durable backup cannot cause any database or R2 mutation', async () => {
  const prepared = await prepare(); const before = await current(); const beforeLedger = await ledger(); const writes = [];
  await assert.rejects(apply(prepared, { db: observedDatabase(writes), backup: undefined }), /durable backup/);
  await assert.rejects(apply(prepared, { db: observedDatabase(writes), backup: async () => { throw new Error('disk full'); } }), /disk full/);
  assert.deepEqual(writes, []); assert.equal(uploads.length, 0);
  assert.deepEqual(await current(), before); assert.deepEqual(await ledger(), beforeLedger);
});

test('whole-row CAS catches a framing-only edit without a generation change', async () => {
  const prepared = await prepare(); const writes = [];
  const frame = bindDisplayFraming({ ...originalDisplayFraming(), mode: 'MANUAL',
    crop: { left: .2, top: .2, width: .6, height: .6 } }, row);
  const result = await apply(prepared, { db: observedDatabase(writes), backup: async () => {
    await pool.query('UPDATE product_images SET image_display_frame=$2::jsonb WHERE id=$1', [row.id, JSON.stringify(frame)]);
  } });
  assert.equal(result.status, 'CONFLICT'); assert.equal(result.reason, 'PHOTO_CHANGED_DURING_BACKUP');
  assert.deepEqual(writes, []); assert.equal(uploads.length, 0);
  assert.deepEqual((await current()).image_display_frame, frame);
  assert.equal((await current()).processing_request_id, row.processing_request_id);
});

test('source or precomputed output mutations are rejected before publication writes', async () => {
  const prepared = await prepare(); const writes = [];
  prepared.processed.variants[1500] = Buffer.from('tampered output');
  await assert.rejects(apply(prepared, { db: observedDatabase(writes) }), /output checksum/);
  const valid = await prepare(); objects.set(row.original_storage_key, Buffer.from('tampered original'));
  await assert.rejects(apply(valid, { db: observedDatabase(writes) }), /source checksum|backup checksum/);
  assert.deepEqual(writes, []); assert.equal(uploads.length, 0);
});

test('publication transaction failure retains old images and recipe; retry reuses accounted staged objects', async () => {
  await historicalBrandedFixture();
  const prepared = await prepare(); const before = await current();
  const db = observedDatabase([], sql => { if (/UPDATE products/.test(sql)) throw new Error('synthetic touch failure'); });
  await assert.rejects(apply(prepared, { db }), /synthetic touch failure/);
  assert.deepEqual(await current(), before);
  assert.ok((await ledger()).filter(object => object.state === 'STAGED').length > 0);
  const uploadedOnce = uploads.length;
  const result = await apply(prepared);
  assert.equal(result.status, 'APPLIED'); assert.deepEqual(urls(await current()), urls(before));
  assert.equal(uploads.length, uploadedOnce, 'retry deduplicates by verified object content');
});

test('serialized manifest reconstructed with output files still binds the whole photo snapshot', async () => {
  const prepared = await prepare();
  const manifest = JSON.parse(JSON.stringify({ ...prepared, source: undefined, processed: {
    metadata: prepared.processed.metadata, automaticPublicationAllowed: prepared.processed.automaticPublicationAllowed,
  } }));
  manifest.source = prepared.source;
  manifest.processed.variants = prepared.processed.variants;
  manifest.processed.merchant = prepared.processed.merchant;
  assert.equal((await apply(manifest)).status, 'APPLIED');
});

test('an approved existing CLEAN standard is skipped without replacing its previously reviewed framing', async () => {
  const frame = bindDisplayFraming(originalDisplayFraming(), row);
  await pool.query("UPDATE product_images SET image_branding_mode='CLEAN',image_processing_config=$2::jsonb,image_display_frame=$3::jsonb WHERE id=$1",
    [row.id, JSON.stringify({ photoStandardVersion: 1, preservePublicUrls: true }), JSON.stringify(frame)]);
  const before = await current(); const writes = [];
  const prepared = await prepare({ db: observedDatabase(writes), processStandard: () => { throw new Error('must not reprocess'); } });
  assert.equal(prepared.reason, 'ALREADY_STANDARD'); assert.deepEqual(writes, []);
  assert.deepEqual(await current(), before); assert.equal(uploads.length, 0);
});

test('stored derivative corruption is rejected before backup acknowledgement or any mutation', async () => {
  const prepared = await prepare(); const writes = []; let backups = 0;
  objects.set(row.processed_storage_key_1600, Buffer.from('corrupt stored derivative'));
  await assert.rejects(apply(prepared, { db: observedDatabase(writes), backup: async () => { backups++; } }), /backup checksum/);
  assert.equal(backups, 0); assert.deepEqual(writes, []); assert.equal(uploads.length, 0);
});

test('lost successful COMMIT acknowledgement is reconciled without backup, PUT or a second generation', async () => {
  const prepared = await prepare();
  const db = observedDatabase([], async (sql, parameters, session) => {
    if (sql === 'COMMIT') { await session.query(sql, parameters); throw new Error('lost commit response'); }
  });
  await assert.rejects(apply(prepared, { db }), /lost commit response/);
  const published = await current(); const previousUploads = uploads.length;
  const writes = []; let backups = 0;
  const recovered = await apply(prepared, { db: observedDatabase(writes), backup: async () => { backups++; } });
  assert.equal(recovered.status, 'UNCHANGED'); assert.equal(recovered.reason, 'ALREADY_PUBLISHED');
  assert.deepEqual(await current(), published); assert.deepEqual(writes, []);
  assert.equal(backups, 0); assert.equal(uploads.length, previousUploads);
});

test('a concurrent framing edit during staged uploads wins the final whole-row CAS', async () => {
  await historicalBrandedFixture();
  const prepared = await prepare(); const before = await current(); const upload = storage.uploadWebp;
  const frame = bindDisplayFraming({ ...originalDisplayFraming(), mode: 'MANUAL',
    crop: { left: .1, top: .1, width: .7, height: .7 } }, row);
  let edited = false;
  storage.uploadWebp = async (key, body) => {
    await upload(key, body);
    if (!edited) { edited = true; await pool.query('UPDATE product_images SET image_display_frame=$2::jsonb WHERE id=$1', [row.id, JSON.stringify(frame)]); }
  };
  const result = await apply(prepared);
  assert.equal(result.status, 'CONFLICT'); assert.equal(result.reason, 'PHOTO_CHANGED_BEFORE_PUBLICATION');
  const after = await current();
  assert.deepEqual(urls(after), urls(before)); assert.deepEqual(after.image_processing_config, before.image_processing_config);
  assert.deepEqual(after.image_display_frame, frame); assert.equal(after.processing_request_id, before.processing_request_id);
  assert.equal((await ledger()).filter(object => object.role !== 'original' && object.state === 'CURRENT').length, 5);
});

test('rollback restores old bytes, recipe, ledger and bound frame while preserving URLs and monotonic generation', async () => {
  const frame = bindDisplayFraming({ ...originalDisplayFraming(), crop: { left: .1, top: .1, width: .8, height: .8 } }, row);
  await pool.query('UPDATE product_images SET image_display_frame=$2::jsonb WHERE id=$1', [row.id, JSON.stringify(frame)]);
  const prepared = await prepare(); let backup;
  const result = await apply(prepared, { backup: async payload => { backup = payload; } });
  const beforeUploads = uploads.length;
  const rollback = await rollbackProductPhotoStandard({ ...backup, appliedSnapshot: result.appliedSnapshot }, { db: pool, storage });
  assert.equal(rollback.status, 'ROLLED_BACK');
  const restored = await current();
  assert.deepEqual(urls(restored), urls(backup.snapshot));
  assert.equal(restored.image_branding_mode, backup.snapshot.image_branding_mode);
  assert.equal(restored.image_processing_mode, backup.snapshot.image_processing_mode);
  assert.equal(restored.image_processing_config.preservePublicUrls, true);
  assert.ok(!restored.image_processing_config.photoStandardVersion);
  assert.equal(BigInt(restored.processing_request_id), BigInt(result.appliedSnapshot.processing_request_id) + 1n);
  assert.deepEqual(currentDisplayFraming(restored).crop, frame.crop);
  for (const slot of IMAGE_SLOTS) {
    assert.equal(restored[slot.key], backup.snapshot[slot.key]);
    assert.deepEqual(objects.get(restored[slot.key]), backup.objects.find(object => object.role === slot.role).body);
  }
  const afterLedger = await ledger();
  assert.equal(afterLedger.filter(object => object.role !== 'original' && object.state === 'CURRENT').length, 5);
  assert.equal(uploads.length, beforeUploads, 'rollback reuses the protected original object set');
});

test('rollback cannot overwrite a newer manual frame or publish an unavailable backup object', async () => {
  const prepared = await prepare(); let backup;
  const applied = await apply(prepared, { backup: async payload => { backup = payload; } });
  const receipt = { ...backup, appliedSnapshot: applied.appliedSnapshot };
  const currentRow = await current();
  const frame = bindDisplayFraming({ ...originalDisplayFraming(), mode: 'MANUAL' }, currentRow);
  await pool.query('UPDATE product_images SET image_display_frame=$2::jsonb WHERE id=$1', [row.id, JSON.stringify(frame)]);
  const writes = [];
  const conflict = await rollbackProductPhotoStandard(receipt, { db: observedDatabase(writes), storage });
  assert.equal(conflict.status, 'CONFLICT'); assert.deepEqual(writes, []);
  assert.deepEqual((await current()).image_display_frame, frame);
  await pool.query('UPDATE product_images SET image_display_frame=$2::jsonb WHERE id=$1', [row.id, JSON.stringify(currentRow.image_display_frame)]);
  const oldKey = backup.snapshot.processed_storage_key_1600;
  objects.delete(oldKey);
  await assert.rejects(rollbackProductPhotoStandard(receipt, { db: observedDatabase(writes), storage }), /missing/);
  assert.deepEqual(writes, []); assert.deepEqual(await current(), currentRow);
});
