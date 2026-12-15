-- #19 Environments: each change writes an immutable revision; the environment points at its
-- current one. Secret references (e.g. env:STAGING_PASSWORD) are stored, never secret values.

CREATE TABLE environments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id uuid NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
  name text NOT NULL,
  revision integer NOT NULL CHECK (revision > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  -- Deleted environments keep their revisions so runs can still name them.
  deleted_at timestamptz,
  UNIQUE (id, project_id)
);
CREATE UNIQUE INDEX environments_name ON environments (project_id, lower(name))
  WHERE deleted_at IS NULL;

CREATE TABLE environment_revisions (
  environment_id uuid NOT NULL,
  project_id uuid NOT NULL,
  number integer NOT NULL CHECK (number > 0),
  name text NOT NULL,
  base_url text NOT NULL,
  allowed_hosts jsonb NOT NULL,
  variables jsonb NOT NULL,
  secret_refs jsonb NOT NULL,
  test_data jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (environment_id, number),
  FOREIGN KEY (environment_id, project_id) REFERENCES environments (id, project_id)
    ON DELETE CASCADE
);

CREATE FUNCTION environment_revisions_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Environment revisions cannot be changed' USING ERRCODE = 'P0001';
END
$$;
CREATE TRIGGER environment_revisions_immutable BEFORE UPDATE ON environment_revisions
  FOR EACH ROW EXECUTE FUNCTION environment_revisions_immutable();
