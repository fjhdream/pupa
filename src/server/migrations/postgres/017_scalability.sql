CREATE TABLE IF NOT EXISTS maintenance_leases (
	name text PRIMARY KEY,
	holder_id text NOT NULL,
	expires_at text NOT NULL
);

CREATE TABLE IF NOT EXISTS rate_limits (
	bucket_key text PRIMARY KEY,
	window_start text NOT NULL,
	count integer NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_rate_limits_window_start
	ON rate_limits (window_start);

CREATE INDEX IF NOT EXISTS idx_outbox_processed_at
	ON outbox (processed_at)
	WHERE processed_at IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_sessions_expires_at
	ON sessions (expires_at);

CREATE INDEX IF NOT EXISTS idx_image_claims_unpromoted
	ON image_claims (created_at)
	WHERE status = 'committed'
	  AND (object_key LIKE 'staging/%' OR object_key LIKE 'committed/%');

CREATE INDEX IF NOT EXISTS idx_events_edition_lifecycle
	ON events (delivery_id)
	WHERE artifact_event_field(payload, 'kind') IN (
		'delivery.review_requested',
		'edition.finalized',
		'delivery.reopened'
	);

CREATE INDEX IF NOT EXISTS idx_durable_runs_unfinished
	ON durable_runs (queued_seq ASC, row_id ASC)
	WHERE status != 'finished';

CREATE INDEX IF NOT EXISTS idx_durable_runs_lease_expires
	ON durable_runs (lease_expires_at ASC)
	WHERE status = 'leased' AND lease_expires_at IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_durable_runs_grace_deadline
	ON durable_runs (grace_deadline ASC)
	WHERE status IN ('waiting', 'queued') AND grace_deadline IS NOT NULL;
