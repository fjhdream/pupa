DROP TABLE IF EXISTS workspace_probe_reports;
DROP TABLE IF EXISTS workspace_probes;

ALTER TABLE machines ADD COLUMN mounts_json text;

CREATE TABLE workspaces (
	id text PRIMARY KEY,
	delivery_id text NOT NULL REFERENCES deliveries (id) ON DELETE CASCADE,
	member_id text NOT NULL,
	host_kind text NOT NULL,
	machine_id text REFERENCES machines (id) ON DELETE SET NULL,
	backing_kind text NOT NULL,
	mount_name text,
	sync_mode text NOT NULL DEFAULT 'auto',
	remote_revision integer NOT NULL DEFAULT 0,
	manifest_json text NOT NULL DEFAULT '[]',
	last_synced_at text,
	created_at text NOT NULL,
	updated_at text NOT NULL,
	UNIQUE (delivery_id, member_id)
);

CREATE INDEX idx_workspaces_delivery ON workspaces (delivery_id);
CREATE INDEX idx_workspaces_machine ON workspaces (machine_id);

CREATE TABLE workspace_syncs (
	id text PRIMARY KEY,
	workspace_id text NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
	delivery_id text NOT NULL REFERENCES deliveries (id) ON DELETE CASCADE,
	machine_id text REFERENCES machines (id) ON DELETE CASCADE,
	direction text NOT NULL,
	status text NOT NULL,
	claim_owner text,
	claim_epoch integer NOT NULL DEFAULT 0,
	error_text text,
	requested_by text,
	created_at text NOT NULL,
	updated_at text NOT NULL
);

CREATE INDEX idx_workspace_syncs_machine_status ON workspace_syncs (machine_id, status, created_at);

CREATE TABLE room_artifacts (
	id text PRIMARY KEY,
	delivery_id text NOT NULL REFERENCES deliveries (id) ON DELETE CASCADE,
	lineage_key text NOT NULL,
	name text NOT NULL,
	version integer NOT NULL,
	parent_artifact_id text,
	media_type text NOT NULL,
	bytes integer NOT NULL,
	sha256 text NOT NULL,
	object_key text NOT NULL,
	created_by text NOT NULL,
	run_id text,
	workspace_id text,
	summary text,
	created_at text NOT NULL,
	UNIQUE (delivery_id, lineage_key, version)
);

CREATE INDEX idx_room_artifacts_delivery ON room_artifacts (delivery_id, created_at);

UPDATE durable_runs SET job_json = NULL WHERE job_json IS NOT NULL;

ALTER TABLE deliveries DROP COLUMN workspace_dir;
