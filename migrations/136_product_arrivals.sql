BEGIN;
SET LOCAL lock_timeout = '5s';

-- Observe final committed physical stock, never reservation availability.
LOCK TABLE products, product_offers, product_images, warehouses, suppliers IN SHARE ROW EXCLUSIVE MODE;
CREATE TABLE IF NOT EXISTS product_arrival_state (
  product_id INTEGER PRIMARY KEY REFERENCES products(id) ON DELETE CASCADE,
  in_stock BOOLEAN NOT NULL DEFAULT FALSE,
  received_at TIMESTAMPTZ,
  published_at TIMESTAMPTZ,
  CHECK (published_at IS NULL OR received_at IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS product_arrival_publication ON product_arrival_state(published_at DESC, product_id DESC)
  WHERE published_at IS NOT NULL;

-- Transaction-local work is removed before commit; rollback removes it too.
CREATE TABLE IF NOT EXISTS product_arrival_changes (
  transaction_id BIGINT NOT NULL,
  product_id INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  eligible BOOLEAN NOT NULL DEFAULT FALSE,
  PRIMARY KEY(transaction_id, product_id)
);

CREATE OR REPLACE FUNCTION maka_arrival_stock_quantity(target_id INTEGER) RETURNS NUMERIC
LANGUAGE sql STABLE SET search_path = pg_catalog, public AS $$
    SELECT COALESCE(SUM(po.quantity),0) FROM public.product_offers po
    JOIN public.products p ON p.id=po.product_id
    LEFT JOIN public.warehouses w ON w.id=po.warehouse_id
    LEFT JOIN public.suppliers s ON s.id=COALESCE(po.supplier_id,w.supplier_id)
    WHERE po.product_id=target_id AND p.is_active=TRUE
      AND po.quantity>0 AND po.is_available=TRUE AND po.is_hidden=FALSE
      AND (w.id IS NULL OR w.is_active=TRUE) AND (s.id IS NULL OR s.is_active=TRUE)
      AND CASE
        WHEN UPPER(BTRIM(COALESCE(s.type,'')))='OWN' THEN TRUE
        WHEN UPPER(BTRIM(COALESCE(s.type,'')))='PARTNER' THEN FALSE
        WHEN UPPER(BTRIM(COALESCE(w.type,'')))='OWN' THEN TRUE
        WHEN UPPER(BTRIM(COALESCE(w.type,'')))='SUPPLIER' THEN FALSE
        ELSE UPPER(BTRIM(COALESCE(po.source_type,''))) NOT IN ('SUPPLIER','SUPPLIER_ORDER')
      END
  ;
$$;
CREATE OR REPLACE FUNCTION maka_arrival_has_stock(target_id INTEGER) RETURNS BOOLEAN
LANGUAGE sql STABLE SET search_path = pg_catalog, public AS $$
  SELECT public.maka_arrival_stock_quantity(target_id)>0;
$$;
CREATE OR REPLACE FUNCTION maka_arrival_has_photo(target_id INTEGER) RETURNS BOOLEAN
LANGUAGE sql STABLE SET search_path = pg_catalog, public AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.product_images pi WHERE pi.product_id=target_id
      AND NULLIF(BTRIM(pi.url),'') IS NOT NULL
      AND pi.url !~* '/api/products/[^/?#]+/placeholder([?#]|$)'
  );
$$;

-- Existing inventory is the baseline, not a fabricated first delivery.
INSERT INTO product_arrival_state(product_id,in_stock)
SELECT p.id, maka_arrival_has_stock(p.id) FROM products p
ON CONFLICT(product_id) DO NOTHING;

CREATE OR REPLACE FUNCTION maka_queue_arrival(target_id INTEGER, allow_arrival BOOLEAN) RETURNS VOID
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
BEGIN
  IF target_id IS NULL OR NOT EXISTS(SELECT 1 FROM public.products WHERE id=target_id) THEN RETURN; END IF;
  INSERT INTO public.product_arrival_changes(transaction_id,product_id,eligible)
  VALUES(txid_current(),target_id,allow_arrival)
  ON CONFLICT(transaction_id,product_id) DO UPDATE
    SET eligible=product_arrival_changes.eligible OR EXCLUDED.eligible;
END;
$$;

CREATE OR REPLACE FUNCTION maka_queue_offer_arrival() RETURNS TRIGGER
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE eligible BOOLEAN := COALESCE(current_setting('maka.arrivals_source',TRUE),'') IN ('IMPORT','MANUAL');
BEGIN
  -- Existing EMAIL/import workers already maintain last_import_at. They do not
  -- need a restart or a new code path to participate in arrival tracking.
  IF TG_OP='INSERT' THEN eligible := eligible OR NEW.last_import_at IS NOT NULL;
  ELSIF TG_OP='UPDATE' THEN eligible := eligible OR NEW.last_import_at IS DISTINCT FROM OLD.last_import_at;
  END IF;
  IF TG_OP<>'INSERT' THEN PERFORM public.maka_queue_arrival(OLD.product_id,eligible); END IF;
  IF TG_OP<>'DELETE' THEN PERFORM public.maka_queue_arrival(NEW.product_id,eligible); END IF;
  RETURN NULL;
END;
$$;
CREATE OR REPLACE FUNCTION maka_queue_photo_arrival() RETURNS TRIGGER
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
BEGIN
  IF TG_OP<>'INSERT' THEN PERFORM public.maka_queue_arrival(OLD.product_id,FALSE); END IF;
  IF TG_OP<>'DELETE' THEN PERFORM public.maka_queue_arrival(NEW.product_id,FALSE); END IF;
  RETURN NULL;
END;
$$;
CREATE OR REPLACE FUNCTION maka_queue_arrival_visibility() RETURNS TRIGGER
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE product RECORD;
BEGIN
  IF TG_TABLE_NAME='products' THEN
    PERFORM public.maka_queue_arrival(NEW.id,FALSE);
  ELSIF TG_TABLE_NAME='warehouses' THEN
    FOR product IN SELECT DISTINCT product_id FROM public.product_offers WHERE warehouse_id=NEW.id LOOP
      PERFORM public.maka_queue_arrival(product.product_id,FALSE);
    END LOOP;
  ELSE
    FOR product IN SELECT DISTINCT po.product_id FROM public.product_offers po
      LEFT JOIN public.warehouses w ON w.id=po.warehouse_id
      WHERE COALESCE(po.supplier_id,w.supplier_id)=NEW.id LOOP
      PERFORM public.maka_queue_arrival(product.product_id,FALSE);
    END LOOP;
  END IF;
  RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION maka_flush_arrival() RETURNS TRIGGER
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE change RECORD; previous RECORD; has_stock BOOLEAN; observed_at TIMESTAMPTZ := clock_timestamp();
BEGIN
  -- Flush the transaction in a common product order. Two warehouse imports may
  -- contain the same products in opposite file order; per-row flushes deadlock.
  FOR change IN SELECT * FROM public.product_arrival_changes
    WHERE transaction_id=NEW.transaction_id ORDER BY product_id LOOP
    IF NOT EXISTS(SELECT 1 FROM public.products WHERE id=change.product_id) THEN CONTINUE; END IF;
    INSERT INTO public.product_arrival_state(product_id,in_stock) VALUES(change.product_id,FALSE)
      ON CONFLICT(product_id) DO NOTHING;
    SELECT * INTO previous FROM public.product_arrival_state WHERE product_id=change.product_id FOR UPDATE;
    has_stock := public.maka_arrival_has_stock(change.product_id);
    IF has_stock AND NOT previous.in_stock AND change.eligible THEN
      UPDATE public.product_arrival_state SET in_stock=TRUE,received_at=observed_at,
        published_at=CASE WHEN public.maka_arrival_has_photo(change.product_id) THEN observed_at ELSE NULL END
        WHERE product_id=change.product_id;
    ELSE
      UPDATE public.product_arrival_state SET in_stock=has_stock,
        published_at=CASE WHEN has_stock AND received_at IS NOT NULL AND published_at IS NULL
          AND public.maka_arrival_has_photo(change.product_id) THEN observed_at ELSE published_at END
        WHERE product_id=change.product_id;
    END IF;
    DELETE FROM public.product_arrival_changes WHERE transaction_id=NEW.transaction_id AND product_id=change.product_id;
  END LOOP;
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS maka_offer_arrivals ON product_offers;
CREATE TRIGGER maka_offer_arrivals AFTER INSERT OR UPDATE OF product_id,quantity,is_available,is_hidden,
  warehouse_id,supplier_id,source_type,last_import_at OR DELETE ON product_offers
  FOR EACH ROW EXECUTE FUNCTION maka_queue_offer_arrival();
DROP TRIGGER IF EXISTS maka_photo_arrivals ON product_images;
CREATE TRIGGER maka_photo_arrivals AFTER INSERT OR UPDATE OR DELETE ON product_images
  FOR EACH ROW EXECUTE FUNCTION maka_queue_photo_arrival();
DROP TRIGGER IF EXISTS maka_product_arrivals_visibility ON products;
CREATE TRIGGER maka_product_arrivals_visibility AFTER UPDATE OF is_active ON products
  FOR EACH ROW EXECUTE FUNCTION maka_queue_arrival_visibility();
DROP TRIGGER IF EXISTS maka_warehouse_arrivals_visibility ON warehouses;
CREATE TRIGGER maka_warehouse_arrivals_visibility AFTER UPDATE OF is_active,type,supplier_id ON warehouses
  FOR EACH ROW EXECUTE FUNCTION maka_queue_arrival_visibility();
DROP TRIGGER IF EXISTS maka_supplier_arrivals_visibility ON suppliers;
CREATE TRIGGER maka_supplier_arrivals_visibility AFTER UPDATE OF is_active,type ON suppliers
  FOR EACH ROW EXECUTE FUNCTION maka_queue_arrival_visibility();
DROP TRIGGER IF EXISTS maka_commit_arrivals ON product_arrival_changes;
CREATE CONSTRAINT TRIGGER maka_commit_arrivals AFTER INSERT ON product_arrival_changes
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION maka_flush_arrival();

GRANT SELECT ON product_arrival_state TO autohub_app;
REVOKE ALL ON product_arrival_changes FROM PUBLIC, autohub_app;
REVOKE ALL ON FUNCTION maka_queue_arrival(INTEGER,BOOLEAN), maka_queue_offer_arrival(),
  maka_queue_photo_arrival(),maka_queue_arrival_visibility(),maka_flush_arrival() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION maka_arrival_has_stock(INTEGER), maka_arrival_stock_quantity(INTEGER), maka_arrival_has_photo(INTEGER) TO autohub_app;

INSERT INTO schema_migrations(version) VALUES('136_product_arrivals') ON CONFLICT(version) DO NOTHING;
COMMIT;
