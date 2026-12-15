-- #25 Users, project members with roles, and API tokens that belong to a member.

-- A person who signs in with email and password. A user without either (email and password_hash
-- null) authenticates with API tokens only, e.g. the owner created with a project's first token.
CREATE TABLE users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email text UNIQUE CHECK (email = lower(email)),
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 150),
  password_hash text,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- Viewers inspect reports, testers author and run tests, admins manage environments, access and
-- retention. Each role includes the ones before it (cloud/auth.ts).
CREATE TABLE project_members (
  project_id uuid NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  role text NOT NULL CHECK (role IN ('viewer', 'tester', 'admin')),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (project_id, user_id)
);
CREATE INDEX project_members_user ON project_members (user_id);

-- Every API token belongs to a member; removing the member deletes their tokens.
ALTER TABLE api_tokens ADD COLUMN user_id uuid;
DO $$
DECLARE
  p record;
  u uuid;
BEGIN
  -- Tokens created before users existed act for one admin owner per project.
  FOR p IN SELECT DISTINCT project_id FROM api_tokens LOOP
    INSERT INTO users (name) VALUES ('Project owner') RETURNING id INTO u;
    INSERT INTO project_members (project_id, user_id, role) VALUES (p.project_id, u, 'admin');
    UPDATE api_tokens SET user_id = u WHERE project_id = p.project_id;
  END LOOP;
END
$$;
ALTER TABLE api_tokens ALTER COLUMN user_id SET NOT NULL;
ALTER TABLE api_tokens ADD FOREIGN KEY (project_id, user_id)
  REFERENCES project_members (project_id, user_id) ON DELETE CASCADE;
