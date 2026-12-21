CREATE TABLE message_artifacts (
  id text PRIMARY KEY,
  source_message_id text REFERENCES messages(id),
  source_key text NOT NULL,
  kind text NOT NULL,
  version integer NOT NULL CHECK(version > 0),
  storage_key text,
  sha256 text,
  size_bytes bigint,
  mime_type text,
  duration_seconds double precision,
  text_content text,
  metadata jsonb,
  created_at timestamptz NOT NULL,
  UNIQUE(source_key,kind,version)
);
CREATE TABLE voice_stages (
  stage_key text PRIMARY KEY,
  source_message_id text REFERENCES messages(id),
  source_key text NOT NULL,
  stage text NOT NULL CHECK(stage IN ('download','stt','tts','encode','upload')),
  status text NOT NULL CHECK(status IN ('attempted','completed','failed','unknown')),
  request_payload jsonb NOT NULL,
  result_payload jsonb,
  attempts integer NOT NULL DEFAULT 1,
  started_at timestamptz NOT NULL,
  completed_at timestamptz,
  duration_ms integer,
  http_status integer,
  provider_code text,
  failure_reason text
);
ALTER TABLE model_runs ADD COLUMN speech_text text;
ALTER TABLE model_runs ADD COLUMN reply_in_voice boolean;
ALTER TABLE messages ADD COLUMN artifact_id text REFERENCES message_artifacts(id);
