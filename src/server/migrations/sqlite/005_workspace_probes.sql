CREATE TABLE workspace_probes (
	id text PRIMARY KEY,
	owner_id text NOT NULL REFERENCES users (id),
	requested text NOT NULL,
	real_path text,
	created_at text NOT NULL
);

CREATE INDEX idx_workspace_probes_owner ON workspace_probes (owner_id);

CREATE TABLE workspace_probe_reports (
	probe_id text NOT NULL REFERENCES workspace_probes (id) ON DELETE CASCADE,
	machine_id text NOT NULL REFERENCES machines (id),
	found boolean NOT NULL,
	real_path text,
	PRIMARY KEY (probe_id, machine_id)
);
