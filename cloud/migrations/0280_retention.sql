-- #28 Retention and purge.

-- Days a project keeps detailed evidence (bundle objects) and summaries (runs, their attempts with
-- step results, and evidence manifests). Null follows the deployment default (CLOUD_EVIDENCE_DAYS
-- and CLOUD_SUMMARY_DAYS, 14 and 90 unless set). cloud/retention.ts applies them hourly.
ALTER TABLE projects
  ADD COLUMN evidence_days integer CHECK (evidence_days BETWEEN 1 AND 3650),
  ADD COLUMN summary_days integer CHECK (summary_days BETWEEN 1 AND 3650);

-- A deleted test leaves suites and future runs at once. Its runs and reports stay until retention
-- (or a purge) removes them; then the test and its versions are removed too. Publishing a version
-- of a deleted test restores it.
ALTER TABLE tests ADD COLUMN deleted_at timestamptz;

-- Every purge of sensitive records: who purged which runs and when. Never their contents.
CREATE TABLE purges (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id uuid NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
  user_id uuid REFERENCES users (id) ON DELETE SET NULL,
  run_ids uuid[] NOT NULL,
  attempts integer NOT NULL,
  objects integer NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX purges_project ON purges (project_id, created_at DESC);
