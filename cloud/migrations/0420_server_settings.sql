-- Instance-level settings managed by administrators (e.g. public self-registration toggle).

CREATE TABLE server_settings (
  key text PRIMARY KEY,
  value jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);
