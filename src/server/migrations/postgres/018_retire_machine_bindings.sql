-- Keep an older server from binding another token between revocation and the schema change.
LOCK TABLE machines IN ACCESS EXCLUSIVE MODE;

UPDATE machines
SET revoked_at = to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    connection_id = NULL, grace_until = NULL, programs_json = NULL
WHERE revoked_at IS NULL
  AND (tailscale_binding_mode <> 'off'
       OR tailscale_stable_id IS NOT NULL
       OR tailscale_node_key IS NOT NULL
       OR tailscale_bound_at IS NOT NULL);

ALTER TABLE machines
    DROP COLUMN tailscale_binding_mode,
    DROP COLUMN tailscale_stable_id,
    DROP COLUMN tailscale_node_key,
    DROP COLUMN tailscale_bound_at;
