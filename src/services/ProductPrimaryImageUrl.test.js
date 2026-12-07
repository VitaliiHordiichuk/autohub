import test from 'node:test';
import assert from 'node:assert/strict';
import { ProductPlaceholderService } from './ProductPlaceholderService.js';
import { primaryImageAliasUrl, primarySeoImageUrls } from './ProductPrimaryImageUrl.js';

const product = { article: 'HU718/5X', article_normalized: 'HU7185X', primary_image_alias: true };
const first = 'https://images.example.test/processed/first.webp';
const second = 'https://images.example.test/processed/second.webp';
const framing = { version: 2, mode: 'AUTO', status: 'READY', reason: null, imageWidth: 1500, imageHeight: 1500,
  crop: { left: .1, top: .1, width: .8, height: .8 }, stamp: null };

test('first upload and replacement keep the exact pre-upload primary URL and responsive framing', () => {
  const placeholder = ProductPlaceholderService.getProductImage(product);
  for (const url of [first, 'https://images.example.test/processed/replacement.webp']) {
    const photo = ProductPlaceholderService.getProductImage({ ...product, imageUrls: [url, second],
      imageVariants: [{ url, framing, variants: [{ width: 400, url: url.replace('.webp', '-400.webp') }] }] });
    assert.equal(photo.imageUrl, placeholder.imageUrl);
    assert.deepEqual(photo.imageUrls, [placeholder.imageUrl, second]);
    assert.equal(photo.hasRealImage, true);
    assert.equal(photo.isPlaceholder, false);
    assert.deepEqual(photo.imageVariant.framing, framing);
    assert.equal(photo.imageVariant.variants[0].width, 400);
    assert.deepEqual(ProductPlaceholderService.getProductImage({ ...product, ...photo }), photo);
  }
});

test('existing photos without the persisted policy retain every URL exactly', () => {
  for (const primary_image_alias of [false, undefined, 'true', 1]) {
    const image = ProductPlaceholderService.getProductImage({ ...product, primary_image_alias, imageUrls: [first, second] });
    assert.deepEqual(image.imageUrls, [first, second]);
    const clean = ['https://images.example.test/merchant/first.webp', 'https://images.example.test/merchant/second.webp'];
    assert.deepEqual(primarySeoImageUrls({ ...product, primary_image_alias }, clean), clean);
  }
});

test('SEO uses a separate fixed CLEAN alias only once an actual SEO photo exists', () => {
  assert.deepEqual(primarySeoImageUrls(product, []), []);
  assert.deepEqual(primarySeoImageUrls(product, ['https://images.example.test/merchant/new.webp', second]),
    ['/api/products/HU7185X/placeholder?view=merchant', second]);
  assert.equal(primaryImageAliasUrl(product), '/api/products/HU7185X/placeholder');
  assert.equal(primaryImageAliasUrl({ article: 'A123' }), '/api/products/A123/placeholder');
});

test('fallback article formatting matches the legacy placeholder URL before and after upload', () => {
  const legacy = { article: ' A  42\t', primary_image_alias: true };
  const before = ProductPlaceholderService.getProductImage(legacy);
  const after = ProductPlaceholderService.getProductImage({ ...legacy, imageUrls: [first] });
  assert.equal(before.imageUrl, '/api/products/A%2042/placeholder');
  assert.equal(after.imageUrl, before.imageUrl);
});
