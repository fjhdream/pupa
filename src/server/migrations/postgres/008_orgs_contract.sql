LOCK TABLE invites, deliveries IN ACCESS EXCLUSIVE MODE;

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

-- The catch-up above ran again under the lock, so a delivery a node without
-- orgs wrote after 007 has its org before the column becomes required. An
-- account such a node wrote joins the default org too.
ALTER TABLE deliveries ALTER COLUMN org_id SET NOT NULL;

ALTER TABLE deliveries ADD CONSTRAINT deliveries_org_id_fkey FOREIGN KEY (org_id) REFERENCES orgs (id);

CREATE INDEX idx_deliveries_org ON deliveries (org_id);
