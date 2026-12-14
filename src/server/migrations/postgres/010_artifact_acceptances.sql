-- Even valid JSON can contain escapes (such as \u0000) that PostgreSQL text
-- cannot decode. An unrelated event must not break index creation or appends.
CREATE FUNCTION artifact_event_field(body text, field_name text) RETURNS text
LANGUAGE plpgsql IMMUTABLE STRICT AS $$
BEGIN
	RETURN body::json ->> field_name;
EXCEPTION WHEN data_exception THEN
	RETURN NULL;
END;
$$;

CREATE INDEX idx_events_artifact_accepted
ON events (delivery_id, artifact_event_field(payload, 'lineageKey'), seq DESC)
WHERE artifact_event_field(payload, 'kind') = 'artifact.accepted';

CREATE VIEW artifact_acceptances AS
SELECT delivery_id, seq,
	artifact_event_field(payload, 'lineageKey') AS lineage_key,
	artifact_event_field(payload, 'artifactId') AS artifact_id
FROM events
WHERE artifact_event_field(payload, 'kind') = 'artifact.accepted';
