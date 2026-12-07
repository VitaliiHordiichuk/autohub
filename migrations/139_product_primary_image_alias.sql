BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- Freeze the first-photo boundary against concurrent product/photo inserts.
-- No photo row, URL, object or catalogue timestamp is rewritten.
LOCK TABLE products, product_images IN SHARE ROW EXCLUSIVE MODE;
ALTER TABLE products ADD COLUMN primary_image_alias BOOLEAN NOT NULL DEFAULT FALSE;
UPDATE products p SET primary_image_alias = TRUE
WHERE NOT EXISTS (SELECT 1 FROM product_images pi WHERE pi.product_id = p.id);
ALTER TABLE products ALTER COLUMN primary_image_alias SET DEFAULT TRUE;

INSERT INTO schema_migrations(version) VALUES ('139_product_primary_image_alias');
COMMIT;
