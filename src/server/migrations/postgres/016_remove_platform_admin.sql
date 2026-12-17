DROP TABLE IF EXISTS cluster_setup;

DROP INDEX IF EXISTS idx_users_single_admin;

ALTER TABLE users DROP COLUMN IF EXISTS is_admin;
