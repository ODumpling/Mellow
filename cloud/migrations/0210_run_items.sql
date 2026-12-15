-- #21 Run scope: a run groups one or more items, one per test execution (a single test, each test
-- of a suite, or failures selected from an earlier run). Attempts belong to an item. Existing runs
-- become runs with one item.

ALTER TABLE runs
  -- { kind: 'test' } | { kind: 'suite', suiteId, name } | { kind: 'failures', runId }
  ADD COLUMN scope jsonb NOT NULL DEFAULT '{"kind":"test"}',
  -- The run this one re-runs items of (selected failures, later reruns).
  ADD COLUMN source_run_id uuid REFERENCES runs (id) ON DELETE SET NULL;

-- One test execution in a run: a pinned published version. `source_item_id` links the item of an
-- earlier run it re-runs, so attempts of the same test can be followed across runs.
CREATE TABLE run_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  run_id uuid NOT NULL,
  project_id uuid NOT NULL,
  position integer NOT NULL CHECK (position >= 0),
  test_id text NOT NULL,
  version integer NOT NULL,
  source_item_id uuid REFERENCES run_items (id) ON DELETE SET NULL,
  UNIQUE (run_id, position),
  UNIQUE (id, project_id),
  FOREIGN KEY (run_id, project_id) REFERENCES runs (id, project_id) ON DELETE CASCADE,
  FOREIGN KEY (project_id, test_id, version) REFERENCES versions (project_id, test_id, number)
    ON DELETE CASCADE
);
CREATE INDEX run_items_source ON run_items (source_item_id) WHERE source_item_id IS NOT NULL;

INSERT INTO run_items (run_id, project_id, position, test_id, version)
  SELECT id, project_id, 0, test_id, version FROM runs;

-- Attempts are numbered per item. `progress` holds live step progress while running.
ALTER TABLE attempts ADD COLUMN item_id uuid, ADD COLUMN progress jsonb;
UPDATE attempts a SET item_id = i.id FROM run_items i WHERE i.run_id = a.run_id;
ALTER TABLE attempts
  ALTER COLUMN item_id SET NOT NULL,
  ADD FOREIGN KEY (item_id, project_id) REFERENCES run_items (id, project_id) ON DELETE CASCADE,
  DROP CONSTRAINT attempts_run_id_number_key,
  ADD UNIQUE (item_id, number);
CREATE INDEX attempts_run ON attempts (run_id);

ALTER TABLE runs DROP COLUMN test_id, DROP COLUMN version;

-- Live progress: every attempt insert or change notifies `mellow_runs` with the run ID, from any
-- process (API, in-process or standalone workers). Delivered on commit. The SSE endpoint reloads
-- the run from the database on each notification, so the payload carries no data.
CREATE FUNCTION attempts_notify() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_notify('mellow_runs', NEW.run_id::text);
  RETURN NULL;
END $$;
CREATE TRIGGER attempts_notify AFTER INSERT OR UPDATE ON attempts
  FOR EACH ROW EXECUTE FUNCTION attempts_notify();
