LOCK TABLE invites, deliveries IN ACCESS EXCLUSIVE MODE;

-- Every server has the default org. Everything that existed before orgs goes
-- into it: every account joins it (the platform admin as owner), it may run
-- server agents, and every delivery is in it. It is dated by the first
-- account, or by this migration on an empty database, whose first account
-- then joins it as owner (store.createInitialAdmin).
-- Running this again changes nothing while it runs inside this migration:
-- the org id is fixed, each insert skips rows that exist, and the update only
-- fills an empty org_id. Never run it after real orgs exist: it would add
-- every account to the default org. 008 and the SQLite 006 repeat this text,
-- SQLite with its own clock (org-migration.test.ts checks).
INSERT INTO orgs (id, name, created_at)
VALUES (
	'org_0000000000000000',
	'默认团队',
	COALESCE((SELECT MIN(created_at) FROM users), to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
)
ON CONFLICT (id) DO NOTHING;

INSERT INTO org_members (org_id, user_id, role, created_at)
SELECT orgs.id, users.id, CASE WHEN users.is_admin THEN 'owner' ELSE 'member' END, users.created_at
FROM orgs CROSS JOIN users
WHERE orgs.id = 'org_0000000000000000'
ON CONFLICT (org_id, user_id) DO NOTHING;

INSERT INTO org_capabilities (org_id, capability, granted_at)
SELECT id, 'server_agents', created_at
FROM orgs
WHERE id = 'org_0000000000000000'
ON CONFLICT (org_id, capability) DO NOTHING;

UPDATE deliveries SET org_id = 'org_0000000000000000'
WHERE org_id IS NULL;

-- The backfill above ran again under the lock, so a delivery a node without
-- orgs wrote after 007 has its org before the column becomes required.
ALTER TABLE deliveries ALTER COLUMN org_id SET NOT NULL;

ALTER TABLE deliveries ADD CONSTRAINT deliveries_org_id_fkey FOREIGN KEY (org_id) REFERENCES orgs (id);

CREATE INDEX idx_deliveries_org ON deliveries (org_id);
