import test, { after, afterEach, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { GetObjectCommand, HeadObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import sharp from 'sharp';
import { pool } from '../config/db.js';
import { ProductImageService, processProductImageRecord } from './ProductImageService.js';
import { IMAGE_SLOTS } from './ProductImageLifecycle.js';
import { processStandardProductPhoto } from './ProductPhotoStandard.js';

// Only the independently created local photo-test cluster is permitted. Storage
// is in memory throughout; these tests cannot publish to R2 or a live product.
const enabled = process.env.NODE_ENV === 'test' && /_test$/.test(process.env.DB_NAME || '')
  && ['127.0.0.1', 'localhost', '::1'].includes(process.env.DB_HOST);
const environmentNames = ['PRODUCT_IMAGE_DELIVERY_BASE_URL', 'PRODUCT_PHOTO_STANDARD_ENABLED',
  'SMART_PRODUCT_IMAGES_ENABLED', 'PRODUCT_IMAGE_DISPLAY_FRAMING_ENABLED', 'AUTH_JWT_SECRET',
  'R2_ENDPOINT', 'R2_BUCKET', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY', 'R2_PUBLIC_BASE_URL'];
const originalEnvironment = Object.fromEntries(environmentNames.map(name => [name, process.env[name]]));
const originalSend = S3Client.prototype.send;
const imageIds = new Set();
let productId, source, file, objects, storage, uploads;

before(async () => {
  assert.ok(enabled, 'An isolated local *_test PostgreSQL cluster is required');
  Object.assign(process.env, {
    PRODUCT_IMAGE_DELIVERY_BASE_URL: 'https://maka.example.test/api/product-media',
    R2_ENDPOINT: 'https://r2.example.test', R2_BUCKET: 'test', R2_ACCESS_KEY_ID: 'test',
    R2_SECRET_ACCESS_KEY: 'test', R2_PUBLIC_BASE_URL: 'https://images.example.test',
    AUTH_JWT_SECRET: 'isolated-product-photo-tests-secret-at-least-thirty-two-characters',
  });
  productId = (await pool.query('SELECT id FROM products ORDER BY id LIMIT 1')).rows[0].id;
  const part = await sharp({ create: { width: 650, height: 400, channels: 3,
    background: '#273340' } }).png().toBuffer();
  source = await sharp({ create: { width: 1600, height: 1200, channels: 3,
    background: '#ffffff' } }).composite([{ input: part, left: 475, top: 400 }]).png().toBuffer();
  file = { mimetype: 'image/png', buffer: source };
});

beforeEach(() => {
  process.env.PRODUCT_PHOTO_STANDARD_ENABLED = 'true';
  process.env.SMART_PRODUCT_IMAGES_ENABLED = 'true';
  delete process.env.PRODUCT_IMAGE_DISPLAY_FRAMING_ENABLED;
  objects = new Map(); uploads = [];
  const read = async key => {
    if (!objects.has(key)) throw Object.assign(new Error('missing'), { name: 'NoSuchKey' });
    return objects.get(key);
  };
  storage = {
    read,
    verify: async (key, body) => assert.deepEqual(await read(key), body),
    uploadWebp: async (key, body) => {
      assert.ok(!objects.has(key), 'an immutable object must never be overwritten');
      objects.set(key, Buffer.from(body)); uploads.push(key);
    },
    publicUrl: key => `https://images.example.test/${key}`,
  };
  S3Client.prototype.send = async function send(command) {
    const key = command.input.Key;
    if (command instanceof GetObjectCommand) return { Body: { transformToByteArray: () => read(key) } };
    if (command instanceof HeadObjectCommand) {
      const body = await read(key);
      return { ContentLength: body.length, ETag: createHash('md5').update(body).digest('hex') };
    }
    if (command instanceof PutObjectCommand) {
      assert.equal(command.input.IfNoneMatch, '*');
      assert.ok(!objects.has(key));
      objects.set(key, Buffer.from(command.input.Body)); return {};
    }
    throw new Error(`Unexpected storage command: ${command.constructor.name}`);
  };
});

afterEach(async () => {
  S3Client.prototype.send = originalSend;
  if (!enabled) return;
  for (const id of imageIds) {
    await pool.query('DELETE FROM product_images WHERE id=$1', [id]);
    await pool.query('DELETE FROM product_image_objects WHERE image_id=$1', [id]);
  }
  imageIds.clear();
});

after(async () => {
  S3Client.prototype.send = originalSend;
  for (const name of environmentNames) {
    if (originalEnvironment[name] === undefined) delete process.env[name];
    else process.env[name] = originalEnvironment[name];
  }
  await pool.end();
});

async function current(id) {
  return (await pool.query('SELECT * FROM product_images WHERE id=$1', [id])).rows[0];
}

async function initialImage(config = { photoStandardVersion: 1 }) {
  const key = `products/${productId}/originals/standard-test-${randomUUID()}.png`;
  const row = (await pool.query(`INSERT INTO product_images(product_id,url,original_url,
    original_storage_key,storage_key,source,processing_status,display_mode,image_branding_mode,
    image_processing_mode,image_processing_config)
    VALUES($1,$2,$2,$3,$3,'TEST','PROCESSING','ORIGINAL','CLEAN','PRODUCT_MAX',$4::jsonb) RETURNING *`,
  [productId, storage.publicUrl(key), key, JSON.stringify(config)])).rows[0];
  imageIds.add(row.id); objects.set(key, source);
  return row;
}

async function publishedImage() {
  const row = await initialImage();
  await processProductImageRecord(row.id, pool, { storage });
  return current(row.id);
}

function publicUrls(row) {
  return [row.url, ...IMAGE_SLOTS.map(slot => row[slot.url])];
}

function observeWrites(writes) {
  return { connect: async () => {
    const session = await pool.connect();
    return { query: (sql, parameters) => {
      if (/^\s*(UPDATE|INSERT|DELETE|BEGIN|COMMIT)/i.test(sql)) writes.push(sql);
      return session.query(sql, parameters);
    }, release: error => session.release(error) };
  } };
}

test('new default upload confirms CLEAN standard preview, publishes once, then retains all URLs on repeat', async t => {
  t.mock.method(globalThis, 'setImmediate', () => {});
  assert.equal(ProductImageService.capabilities().preferredBrandingMode, 'CLEAN');
  assert.equal(ProductImageService.capabilities().photoStandardVersion, 1);
  const preview = await ProductImageService.previewUpload(productId, file, {}, pool);
  assert.equal(preview.processing.brandingMode, 'CLEAN');
  assert.equal(preview.processing.photoStandardVersion, 1);
  assert.equal((await pool.query('SELECT count(*) FROM product_images')).rows[0].count, '0');
  const [added] = await ProductImageService.upload(productId, [file], {
    ...preview.processing, previewToken: preview.previewToken,
  }, pool);
  imageIds.add(added.id);
  assert.deepEqual(added.image_processing_config, { photoStandardVersion: 1 });
  assert.equal(added.display_mode, 'ORIGINAL');
  assert.equal(added.image_branding_mode, 'CLEAN');
  assert.ok(!added.processed_url_1600, 'an initial ORIGINAL upload has no derivatives to guard');
  await processProductImageRecord(added.id, pool, { storage });
  const first = await current(added.id);
  assert.deepEqual(first.image_processing_config, { photoStandardVersion: 1, preservePublicUrls: true });
  assert.deepEqual(objects.get(first.processed_storage_key_1600),
    Buffer.from(preview.preview.split(',')[1], 'base64'), 'published pixels exactly match the signed preview');
  assert.ok(IMAGE_SLOTS.every(slot => first[slot.url].startsWith('https://maka.example.test/api/product-media/')));
  assert.equal(uploads.length, 5);
  const repeat = await processProductImageRecord(added.id, pool, { storage });
  assert.deepEqual(repeat, { processed: true, reused: true });
  assert.deepEqual(publicUrls(await current(added.id)), publicUrls(first));
  assert.equal(uploads.length, 5, 'identical repeat produces no extra objects');
  assert.deepEqual(objects.get(added.original_storage_key), source);
});

test('admin reprocess retains protection, profile and exact preview when rollout flag is later disabled', async t => {
  const queued = [];
  t.mock.method(globalThis, 'setImmediate', callback => { queued.push(callback); });
  const first = await publishedImage();
  delete process.env.PRODUCT_PHOTO_STANDARD_ENABLED;
  assert.equal(ProductImageService.capabilities().preferredBrandingMode, 'CLEAN');
  assert.ok(!Object.hasOwn(ProductImageService.capabilities(), 'photoStandardVersion'));
  const preview = await ProductImageService.previewExisting(productId, first.id, {
    processingMode: 'PRODUCT_FOCUS', crop: { left: .1, top: .1, width: .8, height: .8 },
    cropPaddingRatio: .08,
  }, pool);
  assert.equal(preview.processing.brandingMode, 'CLEAN');
  assert.equal(preview.processing.photoStandardVersion, 1);
  await ProductImageService.reprocess(productId, first.id, {
    ...preview.processing, previewToken: preview.previewToken,
  }, pool);
  const queuedRow = await current(first.id);
  assert.equal(queuedRow.image_processing_config.preservePublicUrls, true);
  assert.equal(queuedRow.image_processing_config.photoStandardVersion, 1);
  assert.equal(queued.length, 1);
  await processProductImageRecord(first.id, pool, { storage });
  const revised = await current(first.id);
  assert.deepEqual(publicUrls(revised), publicUrls(first));
  assert.notEqual(revised.processed_storage_key_1600, first.processed_storage_key_1600);
  assert.deepEqual(objects.get(revised.processed_storage_key_1600),
    Buffer.from(preview.preview.split(',')[1], 'base64'));
  assert.equal(revised.id, first.id, 'editing a photo reuses its database record');
  assert.equal((await pool.query("SELECT count(*) FROM product_image_objects WHERE image_id=$1 AND role<>'original' AND state='CURRENT'", [first.id])).rows[0].count, '5');
});

test('active standard refuses reprocessing direct legacy R2 URLs before writes or queuing', async t => {
  const queued = [];
  t.mock.method(globalThis, 'setImmediate', callback => { queued.push(callback); });
  const legacy = await initialImage({});
  for (const slot of IMAGE_SLOTS) {
    const key = `products/${productId}/legacy-${legacy.id}-${slot.role}.webp`;
    await pool.query(`UPDATE product_images SET ${slot.key}=$2,${slot.url}=$3 WHERE id=$1`,
      [legacy.id, key, storage.publicUrl(key)]);
  }
  await pool.query("UPDATE product_images SET display_mode='PROCESSED',processing_status='PROCESSED',url=processed_url_1600,storage_key=processed_storage_key_1600 WHERE id=$1", [legacy.id]);
  const before = await current(legacy.id);
  const writes = [];
  await assert.rejects(ProductImageService.reprocess(productId, legacy.id, {
    processingMode: 'LEGACY', brandingMode: 'FULL_BRANDED',
  }, observeWrites(writes)), /existing published managed images/);
  assert.deepEqual(writes, []);
  assert.equal(queued.length, 0);
  assert.deepEqual(await current(legacy.id), before);
  assert.equal((await pool.query('SELECT count(*) FROM product_image_objects WHERE image_id=$1', [legacy.id])).rows[0].count, '0');
});

test('row protection fails closed in worker and blocks ORIGINAL mode before any mutation', async () => {
  const first = await publishedImage();
  const writes = [];
  await assert.rejects(ProductImageService.setDisplayMode(productId, first.id, 'ORIGINAL', observeWrites(writes)),
    /сохранены публичные ссылки/);
  assert.deepEqual(writes, []);
  assert.deepEqual(await current(first.id), first);
  await pool.query('UPDATE product_images SET merchant_url_1500=$2 WHERE id=$1',
    [first.id, 'https://images.example.test/legacy-direct-merchant.webp']);
  const damaged = await current(first.id);
  await assert.rejects(processProductImageRecord(first.id, observeWrites(writes), {
    storage, process: () => { throw new Error('processing must not begin'); },
  }), /existing published managed images/);
  assert.deepEqual(writes, []);
  assert.deepEqual(await current(first.id), damaged);
});

test('an initial ORIGINAL with no derivatives can be reprocessed while standard is enabled', async t => {
  t.mock.method(globalThis, 'setImmediate', () => {});
  const row = await initialImage({});
  const preview = await ProductImageService.previewExisting(productId, row.id, {}, pool);
  await ProductImageService.reprocess(productId, row.id, {
    ...preview.processing, previewToken: preview.previewToken,
  }, pool);
  const pending = await current(row.id);
  assert.deepEqual(pending.image_processing_config, { photoStandardVersion: 1 });
  await processProductImageRecord(row.id, pool, { storage });
  assert.equal((await current(row.id)).image_processing_config.preservePublicUrls, true);
});

test('first-publication policy failure rolls back URLs and publication; retry reuses staged objects', async () => {
  const row = await initialImage();
  const failingDatabase = { connect: async () => {
    const session = await pool.connect();
    return { query: (sql, parameters) => {
      if (/^UPDATE product_images SET image_processing_config=\$2/.test(sql)) {
        throw new Error('synthetic policy persistence failure');
      }
      return session.query(sql, parameters);
    }, release: error => session.release(error) };
  } };
  await assert.rejects(processProductImageRecord(row.id, failingDatabase, { storage }),
    /synthetic policy persistence failure/);
  const failed = await current(row.id);
  assert.equal(failed.url, row.url);
  assert.equal(failed.display_mode, 'ORIGINAL');
  assert.equal(failed.processed_url_1600, null);
  assert.deepEqual(failed.image_processing_config, { photoStandardVersion: 1 });
  assert.equal((await pool.query("SELECT count(*) FROM product_image_objects WHERE image_id=$1 AND role<>'original' AND published_at IS NOT NULL", [row.id])).rows[0].count, '0');
  assert.equal(uploads.length, 5);
  await processProductImageRecord(row.id, pool, { storage });
  assert.equal((await current(row.id)).image_processing_config.preservePublicUrls, true);
  assert.equal(uploads.length, 5, 'recovery reuses verified staged objects instead of adding copies');
});

test('non-protected legacy photos keep their existing ORIGINAL display option', async () => {
  const row = await initialImage({});
  await processProductImageRecord(row.id, pool, { storage });
  assert.ok(!(await current(row.id)).image_processing_config.preservePublicUrls);
  await ProductImageService.setDisplayMode(productId, row.id, 'ORIGINAL', pool);
  const original = await current(row.id);
  assert.equal(original.url, row.original_url);
  assert.equal(original.storage_key, row.original_storage_key);
  assert.equal(original.display_mode, 'ORIGINAL');
});

test('signed preview binds the standard version while stale branding requests remain clean', async () => {
  delete process.env.PRODUCT_PHOTO_STANDARD_ENABLED;
  const oldPreview = await ProductImageService.previewUpload(productId, file, {
    processingMode: 'PRODUCT_MAX', brandingMode: 'CLEAN',
  }, pool);
  assert.ok(!oldPreview.processing.photoStandardVersion);
  process.env.PRODUCT_PHOTO_STANDARD_ENABLED = 'true';
  const writes = [];
  await assert.rejects(ProductImageService.upload(productId, [file], {
    ...oldPreview.processing, previewToken: oldPreview.previewToken,
  }, observeWrites(writes)), /подтверди предварительный просмотр/);
  assert.deepEqual(writes, []);
  const branded = await ProductImageService.previewUpload(productId, file, {
    processingMode: 'PRODUCT_MAX', brandingMode: 'STAMP_ONLY',
  }, pool);
  assert.equal(branded.processing.brandingMode, 'CLEAN');
  assert.equal(branded.processing.photoStandardVersion, 1);
  assert.deepEqual(branded.metadata.brandingLayers, []);
  const safe = await ProductImageService.previewUpload(productId, file, {
    processingMode: 'SMART_SAFE', brandingMode: 'CLEAN',
  }, pool);
  assert.ok(!safe.processing.photoStandardVersion, 'SMART SAFE must not be converted into the standard profile');
  const standard = await processStandardProductPhoto(source);
  assert.equal(standard.metadata.brandingMode, 'CLEAN');
});
