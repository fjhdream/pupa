-- The same schema as ../postgres/001_initial.sql. SQLite has no identity
-- columns, so row_id is the table's own rowid and id is unique instead of
-- the primary key. store-schema.test.ts keeps the two in step.
CREATE TABLE users (
	row_id integer PRIMARY KEY,
	id text NOT NULL UNIQUE,
	email text NOT NULL UNIQUE,
	display_name text NOT NULL,
	password_hash text NOT NULL,
	is_admin boolean NOT NULL,
	created_at text NOT NULL
);
CREATE TABLE sessions (
	token_hash text PRIMARY KEY,
	user_id text NOT NULL REFERENCES users (id),
	created_at text NOT NULL,
	expires_at text NOT NULL
);
CREATE TABLE deliveries (
	row_id integer PRIMARY KEY,
	id text NOT NULL UNIQUE,
	title text NOT NULL,
	brief text NOT NULL,
	workspace_dir text NOT NULL,
	owner_id text NOT NULL,
	created_at text NOT NULL
);
CREATE TABLE events (
	delivery_id text NOT NULL REFERENCES deliveries (id),
	seq integer NOT NULL,
	at text NOT NULL,
	payload text NOT NULL,
	PRIMARY KEY (delivery_id, seq)
);
CREATE TABLE invites (
	token_hash text PRIMARY KEY,
	delivery_id text NOT NULL REFERENCES deliveries (id),
	email text NOT NULL,
	created_by text NOT NULL REFERENCES users (id),
	created_at text NOT NULL,
	expires_at text NOT NULL,
	accepted_at text
);
CREATE TABLE machines (
	row_id integer PRIMARY KEY,
	id text NOT NULL UNIQUE,
	owner_id text NOT NULL REFERENCES users (id),
	name text NOT NULL,
	token_hash text NOT NULL UNIQUE,
	created_at text NOT NULL,
	revoked_at text
);
