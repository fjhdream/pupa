-- A late yes whose computer was away. The row goes when the run it owes is queued.
CREATE TABLE IF NOT EXISTS owed_command_runs (
	command_id text PRIMARY KEY,
	delivery_id text NOT NULL REFERENCES deliveries (id) ON DELETE CASCADE,
	machine_id text NOT NULL REFERENCES machines (id) ON DELETE CASCADE,
	created_at text NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_owed_command_runs_machine
	ON owed_command_runs (machine_id);
