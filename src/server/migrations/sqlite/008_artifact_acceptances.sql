-- Match room_artifacts.lineage_key's text affinity so SQLite can seek both keys.
CREATE INDEX idx_events_artifact_accepted
ON events (delivery_id, CAST(json_extract(payload, '$.lineageKey') AS TEXT), seq DESC)
WHERE CASE WHEN json_valid(payload) THEN json_extract(payload, '$.kind') END = 'artifact.accepted';

CREATE VIEW artifact_acceptances AS
SELECT delivery_id, seq,
	CAST(json_extract(payload, '$.lineageKey') AS TEXT) AS lineage_key,
	json_extract(payload, '$.artifactId') AS artifact_id
FROM events
WHERE CASE WHEN json_valid(payload) THEN json_extract(payload, '$.kind') END = 'artifact.accepted';
