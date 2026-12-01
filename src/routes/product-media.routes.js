import { Router } from 'express';
import { pool } from '../config/db.js';
import { createProductImageStorage } from '../services/ProductImageService.js';
import { isPreservedPublishedAlias, resolveCurrentPublishedImage, resolvePublishedImage, sha256 } from '../services/ProductImageLifecycle.js';

function matchesIfNoneMatch(value, etag) {
  if (typeof value !== 'string') return false;
  return value.split(',').some(candidate => {
    const tag = candidate.trim();
    return tag === '*' || tag === etag || tag === `W/${etag}`;
  });
}

export function createProductMediaRouter({ db = pool, storageFactory = createProductImageStorage } = {}) {
  const router = Router();
  // Storefront URLs are stable; the R2 object behind them remains immutable.
  // Must revalidate on every access so reprocessing cannot leave a stale cached image.
  router.get('/:imageId/:role/current.webp', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
      const image = await resolveCurrentPublishedImage(db, req.params.imageId, req.params.role);
      if (!image) return res.sendStatus(404);
      if (Number(image.current_image_id) !== Number(req.params.imageId)) {
        return res.set('Cache-Control', 'public, no-cache, must-revalidate')
          .redirect(302, `/api/product-media/${image.current_image_id}/${req.params.role}/current.webp`);
      }
      const etag = `"${image.sha256}"`;
      res.set({
        'Content-Type': 'image/webp',
        'Cache-Control': 'public, no-cache, must-revalidate',
        'X-Content-Type-Options': 'nosniff',
        ETag: etag,
      });
      // A client may send Cache-Control: no-cache while revalidating. Express's
      // req.fresh treats that as stale even when If-None-Match matches.
      if (matchesIfNoneMatch(req.headers['if-none-match'], etag)) return res.status(304).end();
      const storage = storageFactory();
      if (req.method === 'HEAD') {
        const head = await storage.head(image.storage_key);
        if (image.byte_size !== null && Number(head.ContentLength) !== Number(image.byte_size)) {
          throw new Error('Stored image size mismatch');
        }
        return res.set('Content-Length', String(head.ContentLength)).end();
      }
      const body = await storage.read(image.storage_key);
      if (sha256(body) !== image.sha256) throw new Error('Stored image checksum mismatch');
      return res.send(body);
    } catch {
      return res.set('Cache-Control', 'no-store').set('Retry-After', '60').sendStatus(503);
    }
  });
  router.get('/:imageId/:role/:file', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const hash = /^([a-f0-9]{64})\.webp$/.exec(req.params.file)?.[1];
    if (!hash) return res.sendStatus(404);
    try {
      const image = await resolvePublishedImage(db, req.params.imageId, req.params.role, hash);
      if (!image) return res.sendStatus(404);
      const retained = isPreservedPublishedAlias(image, req.params.imageId, req.params.role, hash);
      if (!retained && (image.sha256 !== hash || Number(image.current_image_id) !== Number(req.params.imageId))) {
        // The old managed URL follows its replacement, even across image ids.
        // Never redirect to a caller-supplied URL or an unverified R2 key.
        const target = `/api/product-media/${image.current_image_id}/${req.params.role}/${image.sha256}.webp`;
        return res.set('Cache-Control', 'public, max-age=300').redirect(302, target);
      }
      const etag = `"${retained ? image.sha256 : hash}"`;
      const cacheControl = retained ? 'public, no-cache, must-revalidate' : 'public, max-age=3600';
      if (retained) {
        res.set({ 'Content-Type': 'image/webp', 'Cache-Control': cacheControl,
          'X-Content-Type-Options': 'nosniff', ETag: etag });
        if (matchesIfNoneMatch(req.headers['if-none-match'], etag)) return res.status(304).end();
      }
      // Do not expose a disposable R2 URL as a redirect target: Google would rediscover it.
      // Old version URLs redirect here; the current version returns the actual image bytes.
      const storage = storageFactory();
      if (req.method === 'HEAD') {
        const head = await storage.head(image.storage_key);
        if (image.byte_size !== null && Number(head.ContentLength) !== Number(image.byte_size)) {
          throw new Error('Stored image size mismatch');
        }
        return res.set({ 'Content-Type': 'image/webp', 'Content-Length': String(head.ContentLength),
          'Cache-Control': cacheControl, ETag: etag }).end();
      }
      const body = await storage.read(image.storage_key);
      if (sha256(body) !== image.sha256) throw new Error('Stored image checksum mismatch');
      return res.set({ 'Content-Type': 'image/webp', 'Cache-Control': cacheControl,
        'X-Content-Type-Options': 'nosniff', ETag: etag }).send(body);
    } catch {
      // Transient storage/DB errors must not become a cached missing-image response.
      return res.set({ 'Cache-Control': 'no-store', 'Retry-After': '60' }).sendStatus(503);
    }
  });
  return router;
}

export const productMediaRouter = createProductMediaRouter();
