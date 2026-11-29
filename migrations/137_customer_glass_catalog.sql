BEGIN;

-- Additive to detector v10: existing rules and recorded memberships remain
-- intact. No products, offers, images, prices or existing URLs are rewritten.
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM customer_categories WHERE slug='body-glass' AND status='ACTIVE' AND is_active=TRUE)
    THEN RAISE EXCEPTION 'Active body-glass category required'; END IF;
END $$;

WITH definitions(slug,sort_order,uk,ru,en) AS (VALUES
  ('body-rear-windows',106,'Заднє скло','Задние стёкла','Rear glass'),
  ('body-roof-glass',107,'Скло даху','Стёкла крыши','Roof glass')
), added AS (
  INSERT INTO customer_categories(slug,parent_id,status,is_active,is_navigation_visible,sort_order)
  SELECT definitions.slug,parent.id,'ACTIVE',TRUE,FALSE,definitions.sort_order
  FROM definitions CROSS JOIN customer_categories parent WHERE parent.slug='body-glass'
  ON CONFLICT(slug) DO NOTHING RETURNING id
)
SELECT count(*) FROM added;

WITH definitions(slug,language_code,name) AS (VALUES
  ('body-rear-windows','uk','Заднє скло'),('body-rear-windows','ru','Задние стёкла'),('body-rear-windows','en','Rear glass'),
  ('body-roof-glass','uk','Скло даху'),('body-roof-glass','ru','Стёкла крыши'),('body-roof-glass','en','Roof glass')
)
INSERT INTO customer_category_translations(category_id,language_code,name)
SELECT category.id,definition.language_code,definition.name FROM definitions definition
JOIN customer_categories category ON category.slug=definition.slug
ON CONFLICT(category_id,language_code) DO NOTHING;

WITH definitions(type_code,epc,slug) AS (VALUES
  ('GLASS_SIDE_WINDOW','67','body-side-windows'),
  ('GLASS_SIDE_WINDOW','69','body-side-windows'),
  ('GLASS_SIDE_WINDOW','72','body-side-windows'),
  ('GLASS_SIDE_WINDOW','73','body-side-windows'),
  ('GLASS_REAR_WINDOW','67','body-rear-windows'),
  ('GLASS_REAR_WINDOW','74','body-rear-windows'),
  ('GLASS_ROOF_PANEL','78','body-roof-glass')
)
INSERT INTO customer_classification_rules(code,version,detector_version,source_kind,assignment_role,
  number_family,epc_group,match_type,match_value,target_category_id,priority,confidence,auto_approval_allowed,is_active)
SELECT 'GLASS_CATALOG_'||definition.type_code||'_A_EPC'||definition.epc,1,10,'RULE','PRIMARY',
  'A',definition.epc,'TYPE_CODE',definition.type_code,category.id,90,'HIGH',TRUE,TRUE
FROM definitions definition JOIN customer_categories category ON category.slug=definition.slug
WHERE category.status='ACTIVE' AND category.is_active=TRUE
ON CONFLICT(code,version) DO NOTHING;

DO $$ BEGIN
  IF (SELECT count(*) FROM customer_classification_rules WHERE code LIKE 'GLASS_CATALOG_%' AND version=1
      AND detector_version=10 AND is_active=TRUE) <> 7
    THEN RAISE EXCEPTION 'Seven active glass rules required'; END IF;
END $$;

INSERT INTO schema_migrations(version) VALUES('137_customer_glass_catalog') ON CONFLICT(version) DO NOTHING;
COMMIT;
