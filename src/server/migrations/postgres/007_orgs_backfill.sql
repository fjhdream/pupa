LOCK TABLE invites, deliveries IN ACCESS EXCLUSIVE MODE;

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
	COALESCE((SELECT MIN(created_at) FROM users), to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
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
