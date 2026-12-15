-- #18 Cloud API core: projects, API tokens, tests, immutable published versions and suites.

CREATE TABLE projects (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 150),
  created_at timestamptz NOT NULL DEFAULT now()
);

-- Project-scoped bearer tokens. Only a SHA-256 hash is stored; `prefix` identifies a token in lists.
CREATE TABLE api_tokens (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id uuid NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
  name text NOT NULL,
  token_hash text NOT NULL UNIQUE,
  prefix text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  last_used_at timestamptz,
  revoked_at timestamptz
);

-- A test keeps the stable ID it was created with in the desktop app.
CREATE TABLE tests (
  project_id uuid NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
  id text NOT NULL,
  name text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (project_id, id)
);

-- Published versions never change. `definition` is the versioned JSON test definition
-- (schema, name, steps) exactly as the shared engine runs it.
CREATE TABLE versions (
  project_id uuid NOT NULL,
  test_id text NOT NULL,
  number integer NOT NULL CHECK (number > 0),
  summary text NOT NULL,
  revision integer NOT NULL,
  base integer,
  published_at timestamptz NOT NULL,
  uploaded_at timestamptz NOT NULL DEFAULT now(),
  definition jsonb NOT NULL,
  PRIMARY KEY (project_id, test_id, number),
  FOREIGN KEY (project_id, test_id) REFERENCES tests (project_id, id) ON DELETE CASCADE
);

CREATE FUNCTION versions_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Published versions cannot be changed' USING ERRCODE = 'P0001';
END
$$;
CREATE TRIGGER versions_immutable BEFORE UPDATE ON versions
  FOR EACH ROW EXECUTE FUNCTION versions_immutable();

CREATE TABLE suites (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id uuid NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
  name text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (project_id, name),
  UNIQUE (id, project_id)
);

-- Ordered suite members. `version` pins a published version; null follows the latest.
CREATE TABLE suite_tests (
  suite_id uuid NOT NULL,
  project_id uuid NOT NULL,
  test_id text NOT NULL,
  position integer NOT NULL,
  version integer,
  PRIMARY KEY (suite_id, test_id),
  FOREIGN KEY (suite_id, project_id) REFERENCES suites (id, project_id) ON DELETE CASCADE,
  FOREIGN KEY (project_id, test_id) REFERENCES tests (project_id, id) ON DELETE CASCADE,
  FOREIGN KEY (project_id, test_id, version) REFERENCES versions (project_id, test_id, number)
);
