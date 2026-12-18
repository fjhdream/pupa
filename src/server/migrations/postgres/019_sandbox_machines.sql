ALTER TABLE machines ADD COLUMN IF NOT EXISTS sandbox boolean NOT NULL DEFAULT FALSE;

CREATE TABLE IF NOT EXISTS machine_sandboxes (
	machine_id text PRIMARY KEY REFERENCES machines (id) ON DELETE CASCADE,
	sandbox_id text,
	started_at text,
	attempts integer NOT NULL DEFAULT 0,
	retry_at text NOT NULL,
	lease_holder text,
	lease_until text,
	last_error text,
	last_error_step text,
	created_at text NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_durable_runs_machine_unfinished
	ON durable_runs (machine_id)
	WHERE host_kind = 'machine' AND status != 'finished';
