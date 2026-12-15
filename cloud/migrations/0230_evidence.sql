-- #23 Evidence in private object storage: a manifest per uploaded bundle and its objects.

-- A diagnostic run uploads its detailed evidence even when it passes.
ALTER TABLE runs ADD COLUMN diagnostic boolean NOT NULL DEFAULT false;

-- One detailed evidence bundle per attempt. Only failed, cancelled, infrastructure_error,
-- interrupted and diagnostic attempts have one; passing attempts keep attempts.result only.
-- `report_index` maps steps to their objects (see cloud/evidence.ts, BundleIndex); it outlives the
-- objects, which retention deletes after a number of days (then `expired_at` is set).
CREATE TABLE evidence_bundles (
  attempt_id uuid PRIMARY KEY REFERENCES attempts (id) ON DELETE CASCADE,
  project_id uuid NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
  run_id uuid NOT NULL,
  reason text NOT NULL CHECK (reason IN ('failed', 'cancelled', 'infrastructure_error',
    'interrupted', 'diagnostic')),
  driver text NOT NULL,
  -- Object key prefix: projects/<project>/runs/<run>/attempts/<attempt>/
  prefix text NOT NULL,
  report_index jsonb NOT NULL,
  object_count integer NOT NULL,
  -- Stored (compressed) bytes, and the uncompressed size of what was kept.
  bytes bigint NOT NULL,
  raw_bytes bigint NOT NULL,
  -- Evidence left out to stay under the size cap: { images, requestChunks, requests }.
  omitted jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  expired_at timestamptz,
  FOREIGN KEY (run_id, project_id) REFERENCES runs (id, project_id) ON DELETE CASCADE
);
CREATE INDEX evidence_bundles_project ON evidence_bundles (project_id, created_at);
CREATE INDEX evidence_bundles_live ON evidence_bundles (created_at) WHERE expired_at IS NULL;

-- The objects of a bundle. `name` is relative to the bundle prefix; images are named by content
-- hash, so an image shared by several steps is stored once and lists every step in `steps`.
CREATE TABLE evidence_objects (
  attempt_id uuid NOT NULL REFERENCES evidence_bundles (attempt_id) ON DELETE CASCADE,
  project_id uuid NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
  name text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('requests', 'image')),
  -- Step IDs (or 'setup' / 'teardown') this object belongs to.
  steps text[] NOT NULL,
  content_type text NOT NULL,
  content_encoding text,
  size integer NOT NULL,
  sha256 text NOT NULL,
  PRIMARY KEY (attempt_id, name)
);
