import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import pg from 'pg';
import sharp from 'sharp';
import { readPrimaryImageAlias } from './ProductPrimaryImageAliasService.js';
import { ProductPlaceholderService } from './ProductPlaceholderService.js';
import { primarySeoImageUrls } from './ProductPrimaryImageUrl.js';

const enabled = process.env.NODE_ENV === 'test' && /_test$/.test(process.env.DB_NAME || '')
  && ['127.0.0.1', 'localhost', '::1'].includes(process.env.DB_HOST);
const db = new pg.Pool({ host: process.env.DB_HOST, port: Number(process.env.DB_PORT),
  database: process.env.DB_NAME, user: process.env.DB_USER, password: process.env.DB_PASSWORD,
  options: '-c search_path=primary_image_alias_test,pg_catalog' });
const objects = new Map();
const storage = { publicUrl: key => `https://images.example.test/${key}`,
  head: async key => ({ ContentLength: objects.get(key)?.length || 0 }), read: async key => objects.get(key) };
let beforeProducts, beforeImages, migration;
const product = async id => (await db.query('SELECT * FROM products WHERE id=$1', [id])).rows[0];
const imageRows = async () => (await db.query('SELECT * FROM product_images ORDER BY id')).rows;
const hash = bytes => createHash('sha256').update(bytes).digest('hex');

before(async () => {
  assert.ok(enabled, 'Only a disposable localhost *_test database may run photo alias integration checks');
  await db.query(`CREATE SCHEMA primary_image_alias_test;
    CREATE TABLE schema_migrations(version TEXT PRIMARY KEY);
    CREATE TABLE products(id SERIAL PRIMARY KEY, article TEXT NOT NULL, article_normalized TEXT NOT NULL,
      name TEXT NOT NULL, is_active BOOLEAN NOT NULL DEFAULT TRUE, updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW());
    CREATE TABLE product_images(id BIGSERIAL PRIMARY KEY,product_id INTEGER REFERENCES products(id),url TEXT,
      storage_key TEXT,original_storage_key TEXT,merchant_storage_key_1500 TEXT,priority INTEGER DEFAULT 0,
      original_url TEXT,merchant_url_1500 TEXT,processed_url_1600 TEXT,processed_storage_key_1600 TEXT,display_mode TEXT);
    CREATE TABLE product_image_objects(storage_key TEXT PRIMARY KEY,state TEXT,sha256 TEXT,byte_size BIGINT);
    INSERT INTO products(article,article_normalized,name) VALUES('OLD','OLD','Existing photo'),('NEW','NEW','No photo'),('INACTIVE','INACTIVE','Inactive');
    UPDATE products SET is_active=FALSE WHERE id=3;
    INSERT INTO product_images(product_id,url,storage_key,processed_url_1600,processed_storage_key_1600,display_mode)
      VALUES(1,'https://images.example.test/products/1/processed/existing.webp','products/1/processed/existing.webp',
        'https://images.example.test/products/1/processed/existing.webp','products/1/processed/existing.webp','PROCESSED');`);
  objects.set('products/1/processed/existing.webp',await sharp({create:{width:3,height:3,channels:3,background:'#eeeeee'}}).webp().toBuffer());
  beforeProducts = (await db.query('SELECT * FROM products ORDER BY id')).rows;
  beforeImages = await imageRows();
  migration=await readFile(new URL('../../migrations/139_product_primary_image_alias.sql', import.meta.url), 'utf8');
});
after(async () => { if(enabled) await db.query('DROP SCHEMA IF EXISTS primary_image_alias_test CASCADE'); await db.end(); });

async function publish(key, bytes) {
  objects.set(key, bytes);
  await db.query(`INSERT INTO product_image_objects(storage_key,state,sha256,byte_size) VALUES($1,'CURRENT',$2,$3)`, [key, hash(bytes), bytes.length]);
}

test('an interrupted migration rolls back the policy column and leaves every existing value intact', async () => {
  const client=await db.connect();
  try{
    await assert.rejects(client.query(migration.replace('INSERT INTO schema_migrations','SELECT 1/0; INSERT INTO schema_migrations')),/division by zero/);
  }finally{await client.query('ROLLBACK');client.release();}
  const columns=await db.query("SELECT column_name FROM information_schema.columns WHERE table_schema='primary_image_alias_test' AND table_name='products' AND column_name='primary_image_alias'");
  assert.equal(columns.rows.length,0);
  assert.deepEqual((await db.query('SELECT * FROM products ORDER BY id')).rows,beforeProducts);
  assert.deepEqual(await imageRows(),beforeImages);
  assert.equal(Number((await db.query('SELECT COUNT(*) FROM schema_migrations')).rows[0].count),0);
});

test('migration pins only products without photos and preserves all prior product/image values', async () => {
  await db.query(migration);
  const products = (await db.query('SELECT * FROM products ORDER BY id')).rows;
  assert.deepEqual(products.map(({primary_image_alias,...rest}) => rest), beforeProducts);
  assert.deepEqual(products.map(p => p.primary_image_alias), [false,true,true]);
  assert.deepEqual(await imageRows(), beforeImages);
  const old = ProductPlaceholderService.getProductImage({ ...products[0], imageUrls: [beforeImages[0].url] });
  assert.equal(old.imageUrl, beforeImages[0].url);
  const legacy = await readPrimaryImageAlias(products[0], db, () => storage);
  assert.deepEqual(legacy.buffer, objects.get('products/1/processed/existing.webp'));
  assert.equal((await db.query('SELECT version FROM schema_migrations')).rows[0].version, '139_product_primary_image_alias');
});

test('first upload and later replacement keep one image row and the exact pre-upload primary URL', async () => {
  const row = await product(2), placeholder = ProductPlaceholderService.getProductImage(row);
  assert.equal(await readPrimaryImageAlias(row, db, () => storage), null);
  const first = await sharp({create:{width:4,height:3,channels:3,background:'#abcdef'}}).webp().toBuffer();
  const key = 'products/2/originals/first.webp'; await publish(key, first);
  await db.query('INSERT INTO product_images(product_id,url,storage_key,original_storage_key) VALUES(2,$1,$2,$2)', ['https://images.example.test/first.webp', key]);
  const alias = await readPrimaryImageAlias(row, db, () => storage);
  assert.deepEqual(alias.buffer, first);
  const shown = ProductPlaceholderService.getProductImage({ ...row, imageUrls: ['https://images.example.test/first.webp'] });
  assert.equal(shown.imageUrl, placeholder.imageUrl);
  assert.equal(shown.hasRealImage, true);
  const second = await sharp({create:{width:4,height:3,channels:3,background:'#111111'}}).webp().toBuffer();
  const secondKey = 'products/2/processed/replaced.webp'; await publish(secondKey, second);
  await db.query('UPDATE product_images SET storage_key=$1 WHERE product_id=2', [secondKey]);
  const replacement = await readPrimaryImageAlias(row, db, () => storage);
  assert.deepEqual(replacement.buffer, second); assert.notEqual(replacement.etag, alias.etag);
  assert.deepEqual(objects.get(key), first);
  assert.equal(Number((await db.query('SELECT COUNT(*) FROM product_images WHERE product_id=2')).rows[0].count), 1);
  assert.equal((await db.query('SELECT url FROM product_images WHERE product_id=2')).rows[0].url, 'https://images.example.test/first.webp');
});

test('stable CLEAN URL reads the existing merchant object and falls back only to the original', async () => {
  const row = await product(2);
  const before = await readPrimaryImageAlias(row, db, () => storage, { view: 'merchant' });
  assert.deepEqual(before.buffer, objects.get('products/2/originals/first.webp'));
  const clean = await sharp({create:{width:4,height:3,channels:3,background:'#eeeeee'}}).webp().toBuffer();
  const key = 'products/2/merchant/clean.webp'; await publish(key, clean);
  await db.query('UPDATE product_images SET merchant_storage_key_1500=$1 WHERE product_id=2', [key]);
  const image = await readPrimaryImageAlias(row, db, () => storage, { view: 'merchant' });
  assert.deepEqual(image.buffer, clean);
  assert.deepEqual(primarySeoImageUrls(row, ['https://images.example.test/merchant/first.webp']), ['/api/products/NEW/placeholder?view=merchant']);
});

test('deleting the last photo retains the policy; new products opt in automatically', async () => {
  await db.query('DELETE FROM product_images WHERE product_id=2');
  const row = await product(2);
  assert.equal(row.primary_image_alias, true);
  assert.equal(await readPrimaryImageAlias(row, db, () => storage), null);
  const placeholder = ProductPlaceholderService.getProductImage(row);
  assert.equal(placeholder.imageUrl, '/api/products/NEW/placeholder');
  assert.equal(placeholder.isPlaceholder, true);
  const created = (await db.query("INSERT INTO products(article,article_normalized,name) VALUES('FUTURE','FUTURE','Future') RETURNING *")).rows[0];
  assert.equal(created.primary_image_alias, true);
  assert.equal((await product(1)).primary_image_alias, false);
  assert.deepEqual((await imageRows()), beforeImages);
});
