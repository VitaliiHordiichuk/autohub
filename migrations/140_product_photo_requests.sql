BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

CREATE TABLE product_photo_requests (
  id BIGSERIAL PRIMARY KEY,
  product_id INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  article VARCHAR(120) NOT NULL,
  product_name TEXT NOT NULL,
  contact_phone VARCHAR(32) NOT NULL,
  messenger VARCHAR(12) NOT NULL CHECK (messenger IN ('VIBER','TELEGRAM','WHATSAPP','PHONE')),
  locale VARCHAR(2) NOT NULL DEFAULT 'uk' CHECK (locale IN ('uk','ru','en')),
  ip_key CHAR(64) NOT NULL,
  status VARCHAR(12) NOT NULL DEFAULT 'NEW' CHECK (status IN ('NEW','IN_PROGRESS','CLOSED')),
  handled_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  consent_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX product_photo_requests_phone_created ON product_photo_requests(contact_phone,created_at DESC);
CREATE INDEX product_photo_requests_ip_created ON product_photo_requests(ip_key,created_at DESC);
CREATE INDEX product_photo_requests_status_created ON product_photo_requests(status,created_at DESC,id DESC);
CREATE INDEX product_photo_requests_created ON product_photo_requests(created_at);
CREATE INDEX product_photo_telegram_pending ON user_notifications(id)
  WHERE type='PRODUCT_PHOTO_REQUEST' AND payload #>> '{telegramPhoto,status}' IN ('PENDING','IN_FLIGHT');
GRANT SELECT,INSERT,UPDATE,DELETE ON product_photo_requests TO autohub_app;
GRANT USAGE,SELECT ON SEQUENCE product_photo_requests_id_seq TO autohub_app;
INSERT INTO schema_migrations(version) VALUES ('140_product_photo_requests');
COMMIT;
