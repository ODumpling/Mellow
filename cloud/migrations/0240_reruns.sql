-- #24 Reruns pinned to their original inputs, with comparison.

-- The attempt an item re-runs (the source item's latest attempt when the rerun was queued) and the
-- runner version that attempt ran with: what the rerun asks for. Workers run their own runner, so
-- a different executing runner is reported as a changed input.
ALTER TABLE run_items
  ADD COLUMN source_attempt_id uuid REFERENCES attempts (id) ON DELETE SET NULL,
  ADD COLUMN requested_runner text;

-- HMAC-SHA256 fingerprint per secret name as resolved by the worker (cloud/secrets.ts). Never a
-- value; lets a rerun tell which secrets changed. Never returned by the API.
ALTER TABLE attempts ADD COLUMN secret_fingerprints jsonb;
