import { createHash } from 'node:crypto';
import { normalizeArticle } from './articleEngine/normalize.js';

const MAX_IMAGE_BYTES = 32 * 1024 * 1024;

export function primaryImageAliasEnabled(product) {
  return Boolean(normalizeArticle(product?.article_normalized || product?.article));
}

function imageContentType(buffer) {
  if (buffer.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return 'image/png';
  if (buffer[0] === 255 && buffer[1] === 216 && buffer[2] === 255) return 'image/jpeg';
  if (buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  throw new Error('Unsupported stored product image');
}

export async function readPrimaryImageAlias(product, db, storageFactory, { view = 'site' } = {}) {
  if (!primaryImageAliasEnabled(product)) return null;
  if (!['site', 'merchant'].includes(view)) throw new Error('Invalid primary image view');
  const productId = Number(product.id);
  if (!Number.isSafeInteger(productId) || productId <= 0) throw new Error('Invalid product id');
  // Use the same priority/id order and selected display object as the storefront.
  // Never fetch a URL supplied by a request or fall through to another product's photo.
  const selectedKey = view === 'merchant'
    ? "COALESCE(NULLIF(pi.merchant_storage_key_1500, ''), NULLIF(pi.original_storage_key, ''))"
    : 'pi.storage_key';
  const result = await db.query(`SELECT pi.id, ${selectedKey} AS storage_key,
      pi.url AS selected_url, pi.display_mode, pi.original_url, pi.original_storage_key,
      pi.processed_url_1600, pi.processed_storage_key_1600,
      pi.merchant_url_1500, pi.merchant_storage_key_1500,
      obj.storage_key AS registered_storage_key, obj.state, obj.sha256, obj.byte_size
    FROM product_images pi
    LEFT JOIN product_image_objects obj ON obj.storage_key = ${selectedKey}
    WHERE pi.product_id = $1
    ORDER BY pi.priority, pi.id
    LIMIT 1`, [productId]);
  const image = result.rows[0];
  if (!image) return null;
  const key = String(image.storage_key || '');
  const trustedPath = view === 'merchant'
    ? /^products\/\d+\/(originals|merchant)\/[a-zA-Z0-9._/-]+\.(webp|png|jpe?g)$/
    : /^products\/\d+\/(originals|processed)\/[a-zA-Z0-9._/-]+\.(webp|png|jpe?g)$/;
  if (!key.startsWith(`products/${productId}/`)
      || !trustedPath.test(key)
      || key.split('/').some(part => part === '.' || part === '..')) {
    throw new Error('Primary product image is not a trusted current object');
  }

  // Older R2 photos predate the object ledger. Their current DB pointers and
  // exact controlled R2 URL prove publication without registering/copying them.
  const legacyUrl = view === 'merchant'
    ? image.merchant_storage_key_1500 ? image.merchant_url_1500 : image.original_url
    : image.selected_url;
  const legacyPointer = view === 'merchant'
    ? key === (image.merchant_storage_key_1500 || image.original_storage_key)
    : (image.display_mode === 'PROCESSED' && key === image.processed_storage_key_1600
        && legacyUrl === image.processed_url_1600)
      || (image.display_mode === 'ORIGINAL' && key === image.original_storage_key
        && legacyUrl === image.original_url);
  const untrackedLegacy = image.state == null && image.registered_storage_key == null && legacyPointer;
  if (image.state !== 'CURRENT' && !untrackedLegacy) throw new Error('Primary product image is not a trusted current object');
  const storage = storageFactory();
  if (untrackedLegacy && (typeof storage.publicUrl !== 'function' || legacyUrl !== storage.publicUrl(key))) {
    throw new Error('Legacy product image is not a controlled published object');
  }
  const head = await storage.head(key);
  const size = Number(head.ContentLength);
  if (!Number.isSafeInteger(size) || size <= 0 || size > MAX_IMAGE_BYTES
      || (image.byte_size != null && size !== Number(image.byte_size))) {
    throw new Error('Stored product image size mismatch');
  }
  const buffer = await storage.read(key);
  if (!Buffer.isBuffer(buffer) || buffer.length !== size) throw new Error('Stored product image size mismatch');
  const hash = createHash('sha256').update(buffer).digest('hex');
  if (image.sha256 && hash !== image.sha256) throw new Error('Stored product image checksum mismatch');
  return { buffer, contentType: imageContentType(buffer), etag: `"${hash}"` };
}
