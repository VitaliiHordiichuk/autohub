import test, { before, beforeEach, afterEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { pool } from '../config/db.js';
import { IMAGE_SLOTS, sha256 } from './ProductImageLifecycle.js';
import { collectProductImageGarbage } from './ProductImageGarbageCollector.js';

const enabled = process.env.NODE_ENV === 'test' && /_test$/.test(process.env.DB_NAME || '')
  && ['127.0.0.1', 'localhost', '::1'].includes(process.env.DB_HOST);
let productId, images, objects, removed, storage, allowed, unrelated, merchant, otherImage, original;
const priorGc = process.env.PRODUCT_IMAGE_GC_ENABLED;

before(async () => {
  assert.ok(enabled, 'A new isolated local *_test PostgreSQL cluster is required');
  process.env.PRODUCT_IMAGE_GC_ENABLED = 'true';
  productId = (await pool.query('SELECT id FROM products ORDER BY id LIMIT 1')).rows[0].id;
});

async function object(imageId, role, label, state = 'RETIRED', legacy = false) {
  const body = Buffer.from(label), hash = sha256(body);
  const directory = role === 'original' ? 'originals' : role.startsWith('merchant') ? 'merchant' : 'processed';
  const key = `products/${productId}/${directory}/photo-${imageId}-${hash}-${role}.webp`;
  objects.set(key, body);
  await pool.query(`INSERT INTO product_image_objects
    (storage_key,image_id,product_id,role,sha256,byte_size,state,public_url,legacy_public,delete_after)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,NOW()-INTERVAL '1 day')`,
  [key, imageId, productId, role, hash, body.length, state, `https://photos.example.test/${key}`, legacy]);
  return key;
}

beforeEach(async () => {
  if (!enabled) return;
  images = []; objects = new Map(); removed = [];
  for (let n = 0; n < 2; n++) {
    const photo = (await pool.query(`INSERT INTO product_images(product_id,url,source,processing_status,display_mode)
      VALUES($1,$2,'TEST','PROCESSED','PROCESSED') RETURNING *`,
    [productId, `https://photos.example.test/current-${randomUUID()}`])).rows[0];
    images.push(photo);
    for (const slot of IMAGE_SLOTS) {
      const key = await object(photo.id, slot.role, `current-${n}-${slot.role}`, 'CURRENT');
      await pool.query(`UPDATE product_images SET ${slot.key}=$2,${slot.url}=$3 WHERE id=$1`,
        [photo.id, key, `https://photos.example.test/${key}`]);
    }
  }
  allowed = await object(images[0].id, 'site-1500', 'allowed');
  unrelated = await object(images[0].id, 'site-400', 'unrelated-site');
  merchant = await object(images[0].id, 'merchant-1500', 'merchant-master');
  otherImage = await object(images[1].id, 'site-1500', 'another-image');
  original = await object(images[0].id, 'original', 'immutable-original');
  storage = {
    head: async key => { assert.ok(objects.has(key)); return { ContentLength: objects.get(key).length }; },
    remove: async key => { removed.push(key); objects.delete(key); },
  };
});

afterEach(async () => {
  if (!enabled || !images?.length) return;
  const ids = images.map(image => image.id);
  await pool.query('DELETE FROM product_images WHERE id=ANY($1::int[])', [ids]);
  await pool.query('DELETE FROM product_image_objects WHERE image_id=ANY($1::bigint[])', [ids]);
});
after(async () => {
  if (priorGc === undefined) delete process.env.PRODUCT_IMAGE_GC_ENABLED;
  else process.env.PRODUCT_IMAGE_GC_ENABLED = priorGc;
  await pool.end();
});

test('scoped dry-run selects only explicitly allowed managed keys', async () => {
  const result = await collectProductImageGarbage({ storageKeys: [allowed] }, { db: pool, storage });
  assert.deepEqual(result.results, [{ key: allowed, result: 'eligible' }]);
  assert.deepEqual(removed, []);
});

test('scoped deletion leaves unrelated site versions, other images, merchant masters and originals intact', async () => {
  const result = await collectProductImageGarbage({ apply: true, storageKeys: [allowed, allowed] }, { db: pool, storage });
  assert.deepEqual(result.results, [{ key: allowed, result: 'deleted' }]);
  assert.deepEqual(removed, [allowed]);
  for (const key of [unrelated, merchant, otherImage, original]) assert.ok(objects.has(key), key);
  assert.equal((await pool.query('SELECT state FROM product_image_objects WHERE storage_key=$1', [allowed])).rows[0].state, 'DELETED');
});

test('empty explicit scope selects no objects rather than falling back to global collection', async () => {
  const result = await collectProductImageGarbage({ apply: true, storageKeys: [] }, { db: pool, storage });
  assert.equal(result.scanned, 0); assert.deepEqual(removed, []);
});

test('invalid scopes fail before querying or removing anything', async () => {
  let queries = 0;
  const db = { query: async () => { queries++; throw new Error('Must not query'); } };
  for (const storageKeys of [null, allowed, [original], ['../' + allowed], [allowed + '?x=1'], [allowed.replace('/processed/', '/merchant/')], [1], ['']]) {
    await assert.rejects(collectProductImageGarbage({ apply: true, storageKeys }, { db, storage }), /managed derivative keys/);
  }
  assert.equal(queries, 0); assert.deepEqual(removed, []);
});

test('scope never bypasses reference protection for a retired object still used by a product', async () => {
  await pool.query('UPDATE product_images SET processed_storage_key_1600=$2 WHERE id=$1', [images[0].id, allowed]);
  const result = await collectProductImageGarbage({ apply: true, storageKeys: [allowed] }, { db: pool, storage });
  assert.deepEqual(result.results, [{ key: allowed, result: 'referenced' }]);
  assert.deepEqual(removed, []); assert.ok(objects.has(allowed));
});

test('scope never bypasses directly published legacy URL protection', async () => {
  await pool.query('UPDATE product_image_objects SET legacy_public=TRUE WHERE storage_key=$1', [allowed]);
  const result = await collectProductImageGarbage({ apply: true, storageKeys: [allowed] }, { db: pool, storage });
  assert.equal(result.scanned, 0); assert.deepEqual(removed, []);
});

test('omitting scope retains the existing global dry-run behavior', async () => {
  const result = await collectProductImageGarbage({}, { db: pool, storage });
  assert.deepEqual(new Set(result.results.map(item => item.key)), new Set([allowed, unrelated, merchant, otherImage]));
  assert.ok(result.results.every(item => item.result === 'eligible')); assert.deepEqual(removed, []);
});
