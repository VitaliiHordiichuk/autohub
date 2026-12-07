import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import sharp from 'sharp';
import { createProductPlaceholderHandler } from './product-placeholder.controller.js';
import { ProductPlaceholderService } from '../services/ProductPlaceholderService.js';
import { primaryImageAliasEnabled, readPrimaryImageAlias } from '../services/ProductPrimaryImageAliasService.js';

const product = { id: 451, article: 'A4513230340', article_normalized: 'A4513230340', name: 'Кронштейн' };
const hash = buffer => createHash('sha256').update(buffer).digest('hex');
const key = 'products/451/processed/main-photo.webp';

function response() {
  return {
    statusCode: 200, headers: {}, body: undefined,
    set(name, value) {
      for (const [key, item] of Object.entries(typeof name === 'object' ? name : { [name]: value })) {
        this.headers[key.toLowerCase()] = item;
      }
      return this;
    },
    status(value) { this.statusCode = value; return this; },
    send(value) { this.body = value; return this; },
    json(value) { this.body = value; return this; },
    end() { return this; },
  };
}

function fixture(selectedProduct = product) {
  const state = { product: selectedProduct, image: null, reads: [], heads: [], queries: [], objects: new Map(), fail: false };
  const db = { async query(sql, args) {
    // The entire alias path is read-only, including failures and retries.
    assert.match(sql.trim(), /^SELECT\b/i);
    state.queries.push({ sql, args });
    if (sql.includes('FROM products p')) return { rows: state.product ? [{ ...state.product }] : [] };
    assert.match(sql, /WHERE pi\.product_id = \$1/);
    assert.match(sql, /ORDER BY pi\.priority, pi\.id/);
    assert.deepEqual(args, [Number(state.product.id)]);
    return { rows: state.image ? [{ ...state.image }] : [] };
  } };
  const storage = {
    publicUrl: storageKey => `https://images.example.test/${storageKey}`,
    async head(storageKey) {
      state.heads.push(storageKey);
      if (state.fail) throw new Error('R2 temporarily unavailable');
      return { ContentLength: state.objects.get(storageKey)?.length ?? 0 };
    },
    async read(storageKey) {
      state.reads.push(storageKey);
      if (state.fail) throw new Error('R2 temporarily unavailable');
      return state.objects.get(storageKey);
    },
  };
  const handler = createProductPlaceholderHandler({ db, storageFactory: () => storage, logger: { error() {} } });
  async function request(headers = {}, method = 'GET', query = {}) {
    const res = response();
    await handler({ params: { article: selectedProduct?.article || product.article }, headers, method, query }, res);
    return res;
  }
  function publish(buffer, storageKey = key) {
    state.objects.set(storageKey, buffer);
    state.image = { id: 18, storage_key: storageKey, state: 'CURRENT', sha256: hash(buffer), byte_size: buffer.length };
  }
  return { state, db, storage, request, publish };
}

test('every valid product keeps its old alias; existing real-photo URLs are presented unchanged', () => {
  assert.equal(primaryImageAliasEnabled(product), true);
  assert.equal(primaryImageAliasEnabled({ article: 'A2975400441' }), true);
  assert.equal(primaryImageAliasEnabled({ article: 'А 297 540 04 41' }), true);
  assert.equal(primaryImageAliasEnabled({ article: 'А 451 323 03 40' }), true);
  for (const article of ['A1668307401', 'A1673340300', 'B66959846', 'A45132303400']) {
    assert.equal(primaryImageAliasEnabled({ article }), true);
  }
  assert.equal(primaryImageAliasEnabled({ article: '' }), false);
  const urls = ['https://cdn.example.test/old-image.webp', 'https://cdn.example.test/second.jpg'];
  for (const article of ['A4513230340', 'A2975400441', 'A1673340300']) {
    const result = ProductPlaceholderService.getProductImage({ article, imageUrls: urls });
    assert.equal(result.imageUrl, urls[0]);
    assert.deepEqual(result.imageUrls, urls);
    assert.equal(result.hasRealImage, true);
  }
});

test('a product without photos keeps its placeholder bytes with revalidation; no storage is consulted', async () => {
  const oldProduct = { ...product, article: 'A1668307401', article_normalized: 'A1668307401' };
  const f = fixture(oldProduct);
  const expected = await ProductPlaceholderService.generatePlaceholder(oldProduct);
  const res = await f.request();
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.body, expected.buffer);
  assert.equal(res.headers.etag, expected.etag);
  assert.equal(res.headers['cache-control'], 'public, no-cache, must-revalidate');
  assert.equal(f.state.queries.length, 2);
  assert.deepEqual(f.state.heads, []);
  assert.deepEqual(f.state.reads, []);
});

test('same placeholder URL returns a placeholder, then the real bytes, then a newer photo without rewriting old objects', async () => {
  const f = fixture();
  const before = await f.request();
  assert.equal(before.statusCode, 200);
  assert.equal(before.headers['content-type'], 'image/webp');
  assert.equal(before.headers['cache-control'], 'public, no-cache, must-revalidate');
  assert.equal((await sharp(before.body).metadata()).width, 800);

  const first = await sharp({ create: { width: 4, height: 3, channels: 3, background: '#d3d4d5' } }).webp().toBuffer();
  f.publish(first);
  const after = await f.request({ 'if-none-match': before.headers.etag });
  assert.equal(after.statusCode, 200);
  assert.deepEqual(after.body, first);
  assert.notEqual(after.headers.etag, before.headers.etag);
  assert.equal(after.headers.location, undefined);

  const second = await sharp({ create: { width: 4, height: 3, channels: 3, background: '#121314' } }).webp().toBuffer();
  const secondKey = 'products/451/processed/second-photo.webp';
  f.publish(second, secondKey);
  const replacement = await f.request({ 'if-none-match': after.headers.etag });
  assert.equal(replacement.statusCode, 200);
  assert.deepEqual(replacement.body, second);
  assert.notEqual(replacement.headers.etag, after.headers.etag);
  assert.deepEqual(f.state.objects.get(key), first, 'the original R2 object is still byte-for-byte intact');
  assert.equal(ProductPlaceholderService.productPlaceholderUrl(product), '/api/products/A4513230340/placeholder');
});

test('real photo supports conditional GET with weak/list ETags and HEAD without a response body', async () => {
  const f = fixture();
  const body = await sharp({ create: { width: 2, height: 2, channels: 3, background: '#ededed' } }).webp().toBuffer();
  f.publish(body);
  const etag = `"${hash(body)}"`;
  for (const header of [etag, `W/${etag}`, `"obsolete", W/${etag}`, '*']) {
    const res = await f.request({ 'if-none-match': header, 'cache-control': 'no-cache' });
    assert.equal(res.statusCode, 304);
    assert.equal(res.headers.etag, etag);
    assert.equal(res.body, undefined);
    assert.equal(res.headers['cache-control'], 'public, no-cache, must-revalidate');
  }
  const head = await f.request({}, 'HEAD');
  assert.equal(head.statusCode, 200);
  assert.equal(head.headers['content-length'], String(body.length));
  assert.equal(head.body, undefined);
});

test('placeholder conditional GET and HEAD use revalidation before the first photo is uploaded', async () => {
  const f = fixture();
  const first = await f.request();
  const notModified = await f.request({ 'if-none-match': first.headers.etag });
  assert.equal(notModified.statusCode, 304);
  assert.equal(notModified.headers['cache-control'], 'public, no-cache, must-revalidate');
  const head = await f.request({}, 'HEAD');
  assert.equal(head.headers['content-length'], String(first.body.length));
  assert.equal(head.body, undefined);
});

test('the selected ORIGINAL photo is served as PNG/JPEG without conversion or a forced WebP content type', async () => {
  for (const [format, extension, contentType] of [['png', 'png', 'image/png'], ['jpeg', 'jpg', 'image/jpeg']]) {
    const f = fixture();
    const body = await sharp({ create: { width: 2, height: 2, channels: 3, background: '#ffffff' } })[format]().toBuffer();
    f.publish(body, `products/451/originals/photo.${extension}`);
    // Newly uploaded originals may not yet have a hash recorded by the processor.
    f.state.image.sha256 = null;
    f.state.image.byte_size = null;
    const res = await f.request();
    assert.equal(res.statusCode, 200);
    assert.equal(res.headers['content-type'], contentType);
    assert.deepEqual(res.body, body);
  }
});

test('a temporary R2 failure returns an uncacheable 503, never a stale placeholder/304; retry recovers', async () => {
  const f = fixture();
  const placeholder = await f.request();
  const body = await sharp({ create: { width: 2, height: 2, channels: 3, background: '#999999' } }).webp().toBuffer();
  f.publish(body);
  f.state.fail = true;
  const unavailable = await f.request({ 'if-none-match': placeholder.headers.etag });
  assert.equal(unavailable.statusCode, 503);
  assert.equal(unavailable.headers['cache-control'], 'no-store');
  assert.equal(unavailable.headers['retry-after'], '60');
  assert.equal(unavailable.headers.etag, undefined);
  f.state.fail = false;
  assert.deepEqual((await f.request()).body, body);
});

test('after the last photo is removed, the same address returns the original placeholder with a changed ETag', async () => {
  const f = fixture();
  const before = await f.request();
  const body = await sharp({ create: { width: 2, height: 2, channels: 3, background: '#222222' } }).webp().toBuffer();
  f.publish(body);
  const withPhoto = await f.request();
  f.state.image = null;
  const removed = await f.request({ 'if-none-match': withPhoto.headers.etag });
  assert.equal(removed.statusCode, 200);
  assert.deepEqual(removed.body, before.body);
  assert.equal(removed.headers.etag, before.headers.etag);
  assert.deepEqual(f.state.objects.get(key), body);
});

test('unknown or inactive products return an uncacheable 404 and do not read storage', async () => {
  const f = fixture(null);
  const res = await f.request();
  assert.equal(res.statusCode, 404);
  assert.equal(res.headers['cache-control'], 'no-store');
  assert.deepEqual(f.state.reads, []);
  assert.equal(f.state.queries.length, 1);
  assert.match(f.state.queries[0].sql, /p\.is_active = TRUE/);
});

test('another product key, traversal, external URL and unpublished objects are rejected before storage access', async () => {
  for (const [storageKey, state] of [
    ['products/999/processed/photo.webp', 'CURRENT'],
    ['products/451/processed/../originals/photo.webp', 'CURRENT'],
    ['https://untrusted.example.test/photo.webp', 'CURRENT'],
    ['products/451/merchant/photo.webp', 'CURRENT'],
    [key, 'STAGED'], [key, 'GARBAGE'], [key, null], ['', 'CURRENT'],
  ]) {
    const f = fixture();
    f.state.image = { storage_key: storageKey, state };
    const res = await f.request();
    assert.equal(res.statusCode, 503);
    assert.equal(res.headers['cache-control'], 'no-store');
    assert.deepEqual(f.state.heads, []);
    assert.deepEqual(f.state.reads, []);
  }
});

test('corrupt bytes, size mismatch and unexpected content never become cacheable photo responses', async () => {
  const good = await sharp({ create: { width: 2, height: 2, channels: 3, background: '#ffffff' } }).webp().toBuffer();
  for (const corrupt of ['checksum', 'size', 'content', 'oversize']) {
    const f = fixture();
    f.publish(good);
    if (corrupt === 'checksum') f.state.image.sha256 = '0'.repeat(64);
    if (corrupt === 'size') f.state.image.byte_size = good.length + 1;
    if (corrupt === 'content') f.publish(Buffer.from('<html>not an image</html>'));
    if (corrupt === 'oversize') f.storage.head = async () => ({ ContentLength: 33 * 1024 * 1024 });
    const res = await f.request();
    assert.equal(res.statusCode, 503);
    assert.equal(res.headers['cache-control'], 'no-store');
  }
});

test('an empty article cannot access DB or R2 even when called directly', async () => {
  assert.equal(await readPrimaryImageAlias({ article: '', id: 1 }, {
    query() { throw new Error('must not query'); },
  }, () => { throw new Error('must not read R2'); }), null);
});

test('a former non-pilot placeholder serves the uploaded photo without redirect or writes', async () => {
  const f = fixture({ ...product, article: 'A1673340300', article_normalized: 'A1673340300' });
  const placeholder = await f.request();
  const body = await sharp({ create: { width: 4, height: 3, channels: 3, background: '#abcdef' } }).webp().toBuffer();
  f.publish(body);
  const photo = await f.request({ 'if-none-match': placeholder.headers.etag });
  assert.equal(photo.statusCode, 200);
  assert.deepEqual(photo.body, body);
  assert.equal(photo.headers.location, undefined);
  assert.notEqual(photo.headers.etag, placeholder.headers.etag);
});

test('the fixed merchant view serves CLEAN/original objects and never the branded site branch', async () => {
  for (const branch of ['merchant', 'originals']) {
    const f = fixture();
    const body = await sharp({ create: { width: 4, height: 3, channels: 3, background: '#ffffff' } }).webp().toBuffer();
    f.publish(body, `products/451/${branch}/clean.webp`);
    const photo = await f.request({}, 'GET', { view: 'merchant' });
    assert.equal(photo.statusCode, 200);
    assert.deepEqual(photo.body, body);
    assert.match(f.state.queries[1].sql, /COALESCE\(NULLIF\(pi\.merchant_storage_key_1500/);
    assert.equal((await f.request({ 'if-none-match': photo.headers.etag }, 'GET', { view: 'merchant' })).statusCode, 304);
  }
  const f = fixture();
  f.publish(await sharp({ create: { width: 2, height: 2, channels: 3, background: '#ffffff' } }).webp().toBuffer());
  assert.equal((await f.request({}, 'GET', { view: 'merchant' })).statusCode, 503);
  assert.deepEqual(f.state.reads, []);
});

test('unsupported image views fail before querying the database or storage', async () => {
  const f = fixture();
  for (const view of ['original', 'https://example.test/image', ['site', 'merchant'], '']) {
    const result = await f.request({}, 'GET', { view });
    assert.equal(result.statusCode, 400);
    assert.equal(result.headers['cache-control'], 'no-store');
  }
  assert.deepEqual(f.state.queries, []);
  assert.deepEqual(f.state.reads, []);
});

test('untracked legacy R2 photos require exact current pointers and the controlled public URL', async () => {
  const body = await sharp({ create: { width: 3, height: 3, channels: 3, background: '#abcdef' } }).webp().toBuffer();
  for (const corrupt of [null, 'url', 'pointer', 'state']) {
    const f = fixture(); f.publish(body);
    Object.assign(f.state.image, { state: null, sha256: null, byte_size: null,
      display_mode: 'PROCESSED', processed_storage_key_1600: key,
      selected_url: f.storage.publicUrl(key), processed_url_1600: f.storage.publicUrl(key) });
    if(corrupt === 'url') f.state.image.selected_url = f.state.image.processed_url_1600 = 'https://another.example.test/photo.webp';
    if(corrupt === 'pointer') f.state.image.processed_storage_key_1600 = 'products/451/processed/other.webp';
    if(corrupt === 'state') f.state.image.state = 'STAGED';
    const response = await f.request();
    assert.equal(response.statusCode, corrupt ? 503 : 200);
    assert.equal(f.state.reads.length, corrupt ? 0 : 1);
    if(!corrupt) assert.deepEqual(response.body, body);
  }
});


test('A2975400441 keeps its exact placeholder address when its first real photo is uploaded', async () => {
  const selected = { id: 838, article: 'A2975400441', article_normalized: 'A2975400441', name: 'Блок запобіжників' };
  const f = fixture(selected);
  const before = await f.request();
  assert.equal(before.statusCode, 200);
  assert.equal(before.headers['cache-control'], 'public, no-cache, must-revalidate');
  const photo = await sharp({ create: { width: 3, height: 2, channels: 3, background: '#d1d2d3' } }).webp().toBuffer();
  const storageKey = 'products/838/processed/test-photo.webp';
  f.publish(photo, storageKey);
  const after = await f.request({ 'if-none-match': before.headers.etag });
  assert.equal(after.statusCode, 200);
  assert.deepEqual(after.body, photo);
  assert.notEqual(after.headers.etag, before.headers.etag);
  assert.equal(after.headers.location, undefined);
  assert.equal(ProductPlaceholderService.productPlaceholderUrl(selected), '/api/products/A2975400441/placeholder');
  assert.deepEqual(f.state.reads, [storageKey]);
  assert.equal((await f.request({ 'if-none-match': after.headers.etag })).statusCode, 304);
});
