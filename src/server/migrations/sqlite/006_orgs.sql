-- Orgs: ../postgres/006_orgs.sql to 008 in one file. SQLite cannot make an
-- existing column NOT NULL with a reference, so deliveries is rebuilt. This
-- runs with foreign keys off (store-sqlite.ts) and is rolled back if it
-- leaves any row pointing at nothing.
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

-- Every server has the default org, and it may run server agents. It is
-- dated by the first account, or by this migration on an empty database,
-- whose first account then joins it as owner (store.createInitialAdmin).
-- Only this file and the SQLite 006 make it, SQLite with its own clock
-- (org-migration.test.ts checks). 008 must not: by the time it runs, the
-- platform admin may have revoked server agents.
INSERT INTO orgs (id, name, created_at)
VALUES (
	'org_0000000000000000',
	'默认团队',
	COALESCE((SELECT MIN(created_at) FROM users), strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
)
ON CONFLICT (id) DO NOTHING;

INSERT INTO org_capabilities (org_id, capability, granted_at)
SELECT id, 'server_agents', created_at
FROM orgs
WHERE id = 'org_0000000000000000'
ON CONFLICT (org_id, capability) DO NOTHING;

-- The catch-up: an account in no org joins the default org (the platform
-- admin as owner), and a delivery with no org goes into it. On a database
-- from before orgs that is everything. Later it is only what a node without
-- orgs wrote, because a node with orgs puts each account it makes in an org
-- (deliveryInviteSignupJoinsOrg). So this is safe to run at any time, and
-- running it again changes nothing. 008 and the SQLite 006 repeat this text
-- (org-migration.test.ts checks).
INSERT INTO org_members (org_id, user_id, role, created_at)
SELECT orgs.id, users.id, CASE WHEN users.is_admin THEN 'owner' ELSE 'member' END, users.created_at
FROM orgs CROSS JOIN users
WHERE orgs.id = 'org_0000000000000000'
	AND NOT EXISTS (SELECT 1 FROM org_members WHERE org_members.user_id = users.id)
ON CONFLICT (org_id, user_id) DO NOTHING;

UPDATE deliveries SET org_id = 'org_0000000000000000'
WHERE org_id IS NULL;

CREATE TABLE deliveries_new (
	row_id integer PRIMARY KEY,
	id text NOT NULL UNIQUE,
	title text NOT NULL,
	brief text NOT NULL,
	workspace_dir text NOT NULL,
	owner_id text NOT NULL,
	created_at text NOT NULL,
	org_id text NOT NULL REFERENCES orgs (id)
);

INSERT INTO deliveries_new (row_id, id, title, brief, workspace_dir, owner_id, created_at, org_id)
SELECT row_id, id, title, brief, workspace_dir, owner_id, created_at, org_id FROM deliveries;

DROP TABLE deliveries;

ALTER TABLE deliveries_new RENAME TO deliveries;

CREATE INDEX idx_deliveries_org ON deliveries (org_id);
