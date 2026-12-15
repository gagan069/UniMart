-- Non-destructive maintenance script for M3 -> M3.1 upgrade.
-- Invalidates any legacy pre-M3.1 unkeyed OTP challenges that lack the $hmac-sha256$v1$ prefix.
-- Preserves all schema tables, users, sessions, and historical consumed challenge records.

UPDATE auth_challenges
SET invalidated_at = COALESCE(invalidated_at, CURRENT_TIMESTAMP)
WHERE consumed_at IS NULL
  AND invalidated_at IS NULL
  AND code_hash NOT LIKE '$hmac-sha256$v1$%';
