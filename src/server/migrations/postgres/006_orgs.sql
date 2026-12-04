-- Orgs, in three files that ship together: this one adds the tables and an
-- empty deliveries.org_id, 007 files existing data into the default org, and
-- 008 fills anything written in between and makes org_id required. Each file
-- locks invites before deliveries, the order an invite insert takes them;
-- the other order deadlocked with one.
LOCK TABLE invites, deliveries IN ACCESS EXCLUSIVE MODE;

CREATE TABLE orgs (
	id text PRIMARY KEY,
	name text NOT NULL,
	created_at text NOT NULL
);

CREATE TABLE org_members (
	org_id text NOT NULL REFERENCES orgs (id),
	user_id text NOT NULL REFERENCES users (id),
	role text NOT NULL CHECK (role IN ('owner', 'admin', 'member')),
	created_at text NOT NULL,
	PRIMARY KEY (org_id, user_id)
);

CREATE INDEX idx_org_members_user ON org_members (user_id);

-- A row means the platform admin granted the org that capability.
CREATE TABLE org_capabilities (
	org_id text NOT NULL REFERENCES orgs (id),
	capability text NOT NULL,
	granted_at text NOT NULL,
	PRIMARY KEY (org_id, capability)
);

CREATE TABLE org_invites (
	token_hash text PRIMARY KEY,
	org_id text NOT NULL REFERENCES orgs (id),
	email text NOT NULL,
	role text NOT NULL CHECK (role IN ('owner', 'admin', 'member')),
	created_by text NOT NULL REFERENCES users (id),
	created_at text NOT NULL,
	expires_at text NOT NULL,
	accepted_at text
);

ALTER TABLE deliveries ADD COLUMN org_id text;
