-- #39 Worker pools and worker tokens. An environment revision names the worker pool its runs go
-- to; null means the hosted workers. Runs, attempts and jobs record the pool when queued, so a
-- rerun pinned to the original revision keeps its pool and later edits never move queued work.

ALTER TABLE environment_revisions ADD COLUMN worker_pool text;
ALTER TABLE runs ADD COLUMN worker_pool text;
ALTER TABLE attempts ADD COLUMN worker_pool text;
ALTER TABLE jobs ADD COLUMN worker_pool text;
CREATE INDEX jobs_pool_queued ON jobs (project_id, worker_pool, seq)
  WHERE state = 'queued' AND worker_pool IS NOT NULL;

-- Customer-hosted workers authenticate with these, never with project API tokens: each is scoped
-- to one project and one pool. Only a SHA-256 hash is stored; `prefix` identifies it in lists.
CREATE TABLE worker_tokens (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id uuid NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
  pool text NOT NULL,
  name text NOT NULL,
  token_hash text NOT NULL UNIQUE,
  prefix text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  last_used_at timestamptz,
  revoked_at timestamptz
);
CREATE INDEX worker_tokens_project ON worker_tokens (project_id, created_at DESC);
