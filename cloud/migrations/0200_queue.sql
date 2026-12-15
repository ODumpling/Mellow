-- #20 Job queue: runs, their attempts and the durable queue that dispatches attempts to workers.

-- One request to run a pinned test version against a target. `target` is the resolved run target
-- snapshot ({ baseUrl, variables?, allowedHosts? }); `environment_id` and `environment_revision`
-- name the environment it came from, when there is one.
CREATE TABLE runs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id uuid NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
  test_id text NOT NULL,
  version integer NOT NULL,
  environment_id text,
  environment_revision integer,
  target jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (id, project_id),
  FOREIGN KEY (project_id, test_id, version) REFERENCES versions (project_id, test_id, number)
    ON DELETE CASCADE
);
CREATE INDEX runs_project ON runs (project_id, created_at DESC);

-- One execution of a run. States and their transitions are defined in cloud/attempts.ts.
-- `dispatch` counts dispatch tries: an attempt retried because execution never began has the
-- previous attempt's dispatch + 1. `step_started_at` is set before the first step executes.
CREATE TABLE attempts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  run_id uuid NOT NULL,
  project_id uuid NOT NULL,
  number integer NOT NULL CHECK (number > 0),
  dispatch integer NOT NULL DEFAULT 1,
  state text NOT NULL DEFAULT 'queued' CHECK (state IN ('queued', 'running', 'passed', 'failed',
    'cancelled', 'infrastructure_error', 'interrupted')),
  test_version integer NOT NULL,
  runner_version text,
  worker_id text,
  created_at timestamptz NOT NULL DEFAULT now(),
  claimed_at timestamptz,
  step_started_at timestamptz,
  finished_at timestamptz,
  error text,
  -- Compact outcome: per-step results, duration and request count. Evidence files live elsewhere.
  result jsonb,
  UNIQUE (run_id, number),
  FOREIGN KEY (run_id, project_id) REFERENCES runs (id, project_id) ON DELETE CASCADE
);

-- The live queue: one row per attempt waiting for or held by a worker, deleted when the attempt
-- ends. A claimed job holds a lease that the worker's heartbeat extends; an expired lease means
-- the worker is gone. `environment_key` groups jobs for the per-environment concurrency limit.
CREATE TABLE jobs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  -- Queue order: first in, first out.
  seq bigserial NOT NULL,
  project_id uuid NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
  attempt_id uuid NOT NULL UNIQUE REFERENCES attempts (id) ON DELETE CASCADE,
  environment_key text NOT NULL,
  max_concurrency integer NOT NULL CHECK (max_concurrency > 0),
  state text NOT NULL DEFAULT 'queued' CHECK (state IN ('queued', 'claimed')),
  worker_id text,
  lease_until timestamptz,
  heartbeat_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX jobs_queued ON jobs (seq) WHERE state = 'queued';
CREATE INDEX jobs_claimed ON jobs (project_id, environment_key) WHERE state = 'claimed';
CREATE INDEX jobs_lease ON jobs (lease_until) WHERE state = 'claimed';
