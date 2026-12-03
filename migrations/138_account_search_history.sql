BEGIN;
SET LOCAL lock_timeout='5s';
CREATE TABLE account_search_history (
  id BIGSERIAL PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  raw_query VARCHAR(255) NOT NULL,
  normalized_query VARCHAR(255) NOT NULL,
  searched_article VARCHAR(255),
  found BOOLEAN,
  exact_product_id INTEGER REFERENCES products(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL,
  UNIQUE(user_id,normalized_query)
);
CREATE INDEX account_search_history_recent ON account_search_history(user_id,created_at DESC,id DESC);
-- Preserve existing personal searches without adding staff activity to analytics.
WITH latest AS (
  SELECT DISTINCT ON (user_id,LOWER(BTRIM(raw_query)))
    user_id,BTRIM(raw_query) AS raw_query,LOWER(BTRIM(raw_query)) AS normalized_query,
    searched_article,found,exact_product_id,created_at,id
  FROM search_events
  WHERE user_id IS NOT NULL AND event_type='SEARCH'
    AND created_at>CURRENT_TIMESTAMP-INTERVAL '30 days'
    AND LENGTH(BTRIM(raw_query)) BETWEEN 1 AND 255
  ORDER BY user_id,LOWER(BTRIM(raw_query)),created_at DESC,id DESC
), ranked AS (
  SELECT *,ROW_NUMBER() OVER(PARTITION BY user_id ORDER BY created_at DESC,id DESC) AS position FROM latest
)
INSERT INTO account_search_history(user_id,raw_query,normalized_query,searched_article,found,exact_product_id,created_at)
SELECT user_id,raw_query,normalized_query,searched_article,found,exact_product_id,created_at FROM ranked WHERE position<=50;
GRANT SELECT,INSERT,UPDATE,DELETE ON account_search_history TO autohub_app;
GRANT USAGE,SELECT ON SEQUENCE account_search_history_id_seq TO autohub_app;
INSERT INTO schema_migrations(version) VALUES('138_account_search_history') ON CONFLICT(version) DO NOTHING;
COMMIT;
