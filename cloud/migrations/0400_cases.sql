-- Plain items keep using the published version. Case items freeze unresolved steps.
ALTER TABLE run_items
  ADD COLUMN case_info jsonb,
  ADD COLUMN compiled jsonb,
  ADD CHECK ((case_info IS NULL) = (compiled IS NULL));

ALTER TABLE environment_revisions ADD COLUMN time_zone text;
