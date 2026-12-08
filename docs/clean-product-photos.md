# Clean product photos

New uploads, previews, queued legacy operations and reprocessing produce CLEAN
images. Former FULL_BRANDED/STAMP_ONLY inputs remain accepted for compatibility,
but cannot publish new MAKA stamps. Historical overlay synthesis is restricted
to composition analysis. Factory labels and original source bytes are retained.

The explicit maintenance command is:

```sh
node scripts/clean-product-photos.mjs plan --directory=/absolute/private/backup
node scripts/clean-product-photos.mjs apply --directory=/absolute/private/backup
node scripts/clean-product-photos.mjs verify --directory=/absolute/private/backup
node scripts/clean-product-photos.mjs cleanup --directory=/absolute/private/backup
```

It has no startup hook. Plan reads existing rows and all six objects into a
private, checksum-verified manifest. The CLEAN merchant canvas must align with
the historical site composition. Originals, merchant objects, crop settings,
display mode, image IDs, product associations, priority and URL columns remain
unchanged. Site variants are derived from that exact CLEAN canvas.

Managed aliases retain their published URLs while new immutable objects are
staged and transactionally published. Direct legacy R2 URLs retain their exact
object keys and use conditional IfMatch replacements. Durable backups precede
writes; row snapshots, generation counters, source checksums and advisory locks
reject concurrent changes. Failed direct replacements restore only bytes still
owned by the attempted publication. A lost COMMIT response is checked before
rollback. Rerunning resumes incomplete work.

Verification checks every retained public site URL against its planned bytes,
plus unchanged original and merchant checksums. Cleanup requires successful
receipts and verification for the complete baseline. It deletes only explicitly
scoped, unreferenced managed site derivatives through the existing lifecycle
collector. Original objects, current sources, legacy public objects and alias
metadata are retained. Physical photo blobs are in object storage, not the DB.

Keep the private maintenance directory until verified rollback evidence is
exported. Never commit it. A previous immutable browser cache may show old
bytes until it revalidates; retaining the URL cannot force an already-cached
client to download it again. Google refreshes its own copy on a later crawl.
