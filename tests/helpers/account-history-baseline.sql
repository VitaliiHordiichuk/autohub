CREATE ROLE autohub_app;
CREATE TABLE schema_migrations(version TEXT PRIMARY KEY);
CREATE TABLE users(id INTEGER PRIMARY KEY);
CREATE TABLE products(id INTEGER PRIMARY KEY,article TEXT,name TEXT);
CREATE TABLE search_events(id BIGSERIAL PRIMARY KEY,user_id INTEGER REFERENCES users(id),event_type TEXT,
 raw_query TEXT,normalized_query TEXT,searched_article TEXT,found BOOLEAN,exact_product_id INTEGER REFERENCES products(id),created_at TIMESTAMPTZ);
INSERT INTO users VALUES(1),(2),(3),(4);
INSERT INTO products VALUES(1,'A123','Fixture product');
INSERT INTO search_events(user_id,event_type,raw_query,normalized_query,searched_article,found,exact_product_id,created_at) VALUES
 (1,'SEARCH','A123','A123','A123',TRUE,1,NOW()-INTERVAL '2 days'),
 (1,'SEARCH','a123','A123','A123',TRUE,1,NOW()-INTERVAL '1 day'),
 (1,'SEARCH','EXPIRED','EXPIRED',NULL,FALSE,NULL,NOW()-INTERVAL '31 days'),
 (NULL,'SEARCH','GUEST','GUEST',NULL,FALSE,NULL,NOW());
GRANT SELECT,UPDATE ON users TO autohub_app;
GRANT SELECT ON products TO autohub_app;
