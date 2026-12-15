-- Integrations (GitHub & Azure DevOps), delivery logs, and SCM run metadata.

CREATE TABLE integrations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id uuid NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
  provider text NOT NULL CHECK (provider IN ('github', 'azure_devops')),
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
  enabled boolean NOT NULL DEFAULT true,
  config jsonb NOT NULL,
  token_enc text,
  token_hint text,
  webhook_secret_enc text NOT NULL,
  webhook_secret_prefix text NOT NULL,
  last_event_at timestamptz,
  last_status text CHECK (last_status IN ('ok', 'ignored', 'failed')),
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX integrations_project ON integrations (project_id, created_at DESC);

CREATE TABLE integration_deliveries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id uuid NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
  integration_id uuid NOT NULL REFERENCES integrations (id) ON DELETE CASCADE,
  direction text NOT NULL CHECK (direction IN ('inbound', 'outbound')),
  event_type text NOT NULL,
  delivery_id text,
  status text NOT NULL CHECK (status IN ('ok', 'ignored', 'failed')),
  run_id uuid REFERENCES runs (id) ON DELETE SET NULL,
  summary text NOT NULL,
  payload jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX integration_deliveries_lookup ON integration_deliveries (project_id, integration_id, created_at DESC);

CREATE TABLE run_sources (
  run_id uuid PRIMARY KEY REFERENCES runs (id) ON DELETE CASCADE,
  project_id uuid NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
  integration_id uuid REFERENCES integrations (id) ON DELETE SET NULL,
  provider text NOT NULL CHECK (provider IN ('github', 'azure_devops')),
  repo text NOT NULL,
  branch text,
  commit_sha text,
  pr_number integer,
  actor text,
  commit_message text,
  commit_url text,
  notified_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX run_sources_project ON run_sources (project_id, created_at DESC);
