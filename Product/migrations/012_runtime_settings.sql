-- Hosted settings contain metadata and exact Secret Manager version references,
-- never plaintext provider credentials. Keep prior configurations for recovery.
CREATE TABLE runtime_settings (
  id text PRIMARY KEY CHECK (id = 'primary'),
  revision bigint NOT NULL CHECK (revision > 0),
  payload jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE runtime_settings_versions (
  revision bigint PRIMARY KEY CHECK (revision > 0),
  payload jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
