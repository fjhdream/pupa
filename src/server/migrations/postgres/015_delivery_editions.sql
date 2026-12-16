ALTER TABLE room_artifacts
	ADD COLUMN source_kind text NOT NULL DEFAULT 'file',
	ADD COLUMN source_json text,
	ALTER COLUMN media_type DROP NOT NULL,
	ALTER COLUMN bytes DROP NOT NULL,
	ALTER COLUMN sha256 DROP NOT NULL,
	ALTER COLUMN object_key DROP NOT NULL;

ALTER TABLE room_artifacts
	ADD CONSTRAINT room_artifacts_file_source_check
	CHECK (
		source_kind <> 'file'
		OR (
			media_type IS NOT NULL
			AND bytes IS NOT NULL
			AND sha256 IS NOT NULL
			AND object_key IS NOT NULL
		)
	);

CREATE TABLE delivery_editions (
	id text PRIMARY KEY,
	delivery_id text NOT NULL REFERENCES deliveries (id) ON DELETE CASCADE,
	edition_number integer NOT NULL,
	summary text NOT NULL,
	artifact_ids_json text NOT NULL,
	finalized_by text NOT NULL,
	based_on_edition_id text,
	seq integer NOT NULL,
	finalized_at text NOT NULL,
	UNIQUE (delivery_id, edition_number)
);

CREATE INDEX idx_delivery_editions_delivery
	ON delivery_editions (delivery_id, edition_number DESC);

ALTER TABLE deliveries
	ADD COLUMN review_status text NOT NULL DEFAULT 'working',
	ADD COLUMN latest_edition_number integer NOT NULL DEFAULT 0,
	ADD COLUMN has_edition_lifecycle boolean NOT NULL DEFAULT false;

UPDATE deliveries d
SET review_status = CASE
	WHEN NOT EXISTS (
		SELECT 1 FROM room_artifacts WHERE delivery_id = d.id
	) THEN 'working'
	WHEN EXISTS (
		SELECT 1 FROM room_artifacts a
		WHERE a.delivery_id = d.id
		GROUP BY a.delivery_id, a.lineage_key
		HAVING MAX(a.version) IS DISTINCT FROM (
			SELECT accepted.version
			FROM artifact_acceptances e
			LEFT JOIN room_artifacts accepted
				ON accepted.id = e.artifact_id
				AND accepted.delivery_id = e.delivery_id
				AND accepted.lineage_key = e.lineage_key
			WHERE e.delivery_id = a.delivery_id
				AND e.lineage_key = a.lineage_key
			ORDER BY e.seq DESC
			LIMIT 1
		)
	) THEN 'review'
	ELSE 'final'
END;
