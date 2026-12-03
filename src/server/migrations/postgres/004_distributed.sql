ALTER TABLE machines ADD COLUMN connection_id text;
ALTER TABLE machines ADD COLUMN contract_version text;
ALTER TABLE machines ADD COLUMN programs_json text;
ALTER TABLE machines ADD COLUMN grace_until text;
ALTER TABLE machines ADD COLUMN intentional_stop boolean NOT NULL DEFAULT false;
ALTER TABLE machines ADD COLUMN hurry boolean NOT NULL DEFAULT false;

CREATE UNIQUE INDEX idx_users_single_admin ON users (is_admin) WHERE is_admin = true;

CREATE TABLE cluster_setup (
	id text PRIMARY KEY,
	code text NOT NULL,
	created_at text NOT NULL
);

CREATE TABLE room_leases (
	delivery_id text PRIMARY KEY REFERENCES deliveries (id),
	holder_id text NOT NULL,
	epoch integer NOT NULL,
	expires_at text NOT NULL
);

CREATE TABLE room_snapshots (
	delivery_id text PRIMARY KEY REFERENCES deliveries (id),
	seq integer NOT NULL,
	state_json text NOT NULL,
	updated_at text NOT NULL
);

CREATE TABLE room_members (
	delivery_id text NOT NULL REFERENCES deliveries (id),
	member_id text NOT NULL,
	kind text NOT NULL,
	user_id text,
	handle text NOT NULL,
	display_name text NOT NULL,
	role text,
	agent_json text,
	joined_seq integer NOT NULL,
	PRIMARY KEY (delivery_id, member_id)
);

CREATE INDEX idx_room_members_user ON room_members (user_id);

CREATE TABLE room_image_refs (
	delivery_id text NOT NULL REFERENCES deliveries (id),
	image_id text NOT NULL,
	message_id text NOT NULL,
	bound_seq integer NOT NULL,
	PRIMARY KEY (delivery_id, image_id)
);

CREATE TABLE image_claims (
	id text PRIMARY KEY,
	delivery_id text NOT NULL REFERENCES deliveries (id),
	uploader_id text NOT NULL,
	name text NOT NULL,
	media_type text NOT NULL,
	bytes integer NOT NULL,
	object_key text NOT NULL,
	status text NOT NULL,
	created_at text NOT NULL,
	expires_at text,
	message_id text
);

CREATE INDEX idx_image_claims_status ON image_claims (status, expires_at);

CREATE TABLE outbox (
	id text PRIMARY KEY,
	topic text NOT NULL,
	delivery_id text NOT NULL REFERENCES deliveries (id),
	payload text NOT NULL,
	created_at text NOT NULL,
	run_id text,
	agent_id text,
	event_seq integer,
	claimed_by text,
	claimed_until text,
	processed_at text,
	row_id bigint GENERATED ALWAYS AS IDENTITY
);

CREATE INDEX idx_outbox_pending ON outbox (processed_at, claimed_until);
CREATE INDEX idx_outbox_agent_seq ON outbox (agent_id, processed_at, event_seq);

CREATE TABLE durable_runs (
	id text PRIMARY KEY,
	delivery_id text NOT NULL REFERENCES deliveries (id),
	agent_id text NOT NULL,
	trigger_message_id text NOT NULL,
	queued_seq integer NOT NULL DEFAULT 0,
	host_kind text NOT NULL,
	machine_id text,
	machine_name text,
	runner text NOT NULL,
	thinking_json text,
	status text NOT NULL,
	lease_holder text,
	lease_epoch integer NOT NULL,
	lease_expires_at text,
	grace_since text,
	grace_deadline text,
	cancel_requested boolean NOT NULL,
	started_at text,
	dispatched_at text,
	reran_pending boolean NOT NULL,
	seen_context_json text,
	job_json text,
	next_batch integer NOT NULL,
	step_count integer NOT NULL,
	created_at text NOT NULL,
	updated_at text NOT NULL,
	row_id bigint GENERATED ALWAYS AS IDENTITY
);

CREATE INDEX idx_durable_runs_status ON durable_runs (status, host_kind, machine_id);
CREATE INDEX idx_durable_runs_agent ON durable_runs (agent_id, status);
