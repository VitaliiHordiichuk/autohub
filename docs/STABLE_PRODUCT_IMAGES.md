# Primary photo URLs

Migration 139 pins the existing `/api/products/<normalized-article>/placeholder`
address for products that have no image rows at cutover. New products opt in by
default. The choice persists through upload, replacement and image removal.
Existing products with photos keep their current image URLs and Google images.
The migration changes only the new policy column, without touching photo rows,
object storage, product timestamps, prices, orders or classifications.

Every old placeholder address now resolves the product's selected photo. It
returns actual bytes, without redirect, and uses ETag revalidation. No-photo
products retain their generated placeholder. An unavailable/corrupt stored photo
returns an uncacheable 503 rather than publishing a false placeholder.

The pinned storefront alias serves the selected display object and retains its
responsive candidates and framing. Google Product/Merchant data and sitemaps
use a separate fixed `?view=merchant` alias for pinned products once a real SEO
image exists. That view selects the existing CLEAN object, falling back only to
the original; it never substitutes the branded display branch. The aliases do
not create images, copies, upload jobs or database image rows.

Legacy R2 images without object-ledger records require current original/processed
pointers, the product-owned storage prefix and an exact controlled R2 public
URL. Registered objects must be CURRENT. Paths, byte limits, magic bytes and any
known checksums are validated. Request-supplied storage keys/URLs are never read.

Apply migration 139 before the new API. Frontend compatibility keeps confirmed
real photos usable even though their stable path still ends in `/placeholder`.
Old Frontend/API releases remain usable with the added column. Roll back code
only when necessary; do not automatically remove the policy column or rewrite
stored URLs. Existing browser/search caches can retain prior bytes until their
next revalidation or crawl.

Checks: focused unit/SEO tests, the synthetic photo PostgreSQL runner and the
Frontend release/HTTP checks. The photo runner accepts `--primary-alias-only`
for the migration/first-upload/replacement scenario in its own local cluster.
