-- Synthetic accounts only. Loaded exclusively by run-security-tests.mjs.
CREATE TABLE schema_migrations(version TEXT PRIMARY KEY);
CREATE TABLE roles(id SERIAL PRIMARY KEY,name TEXT NOT NULL UNIQUE);
INSERT INTO roles(name) VALUES('ADMIN'),('MANAGER'),('CLIENT');
CREATE TABLE users(
  id SERIAL PRIMARY KEY,role_id INTEGER REFERENCES roles(id),
  first_name TEXT,last_name TEXT,phone TEXT,email TEXT UNIQUE,password_hash TEXT,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,auth_version INTEGER NOT NULL DEFAULT 0,
  staff_number TEXT,must_change_password BOOLEAN NOT NULL DEFAULT FALSE,
  last_login_at TIMESTAMP,updated_at TIMESTAMP DEFAULT NOW()
);
CREATE TABLE price_groups(id SERIAL PRIMARY KEY,name TEXT,discount_percent NUMERIC);
CREATE TABLE customers(
  id SERIAL PRIMARY KEY,user_id INTEGER UNIQUE REFERENCES users(id),
  customer_number TEXT DEFAULT 'MAKA-TEST',customer_type TEXT DEFAULT 'REGISTERED',
  price_group_id INTEGER REFERENCES price_groups(id),is_active BOOLEAN DEFAULT TRUE
);
CREATE TABLE manager_permissions(user_id INTEGER REFERENCES users(id),permission_code TEXT);
CREATE TABLE makatron_staff_links(user_id INTEGER PRIMARY KEY REFERENCES users(id),notifications_enabled BOOLEAN);
CREATE TABLE makatron_staff_link_tokens(user_id INTEGER REFERENCES users(id),token_hash TEXT,expires_at TIMESTAMP);
CREATE TABLE audit_logs(id SERIAL PRIMARY KEY,user_id INTEGER,action TEXT,entity_type TEXT,entity_id INTEGER,old_value TEXT,new_value TEXT);
CREATE TABLE customer_history(id SERIAL PRIMARY KEY,customer_id INTEGER,type TEXT,description TEXT,actor_user_id INTEGER,metadata JSONB,ip_hash TEXT);
CREATE TABLE password_reset_tokens(id SERIAL PRIMARY KEY,user_id INTEGER REFERENCES users(id),token_hash TEXT,expires_at TIMESTAMP,used_at TIMESTAMP);
