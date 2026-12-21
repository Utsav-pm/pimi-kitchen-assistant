CREATE TABLE capture_events (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  kind text NOT NULL,
  event_key text,
  recorded_at timestamptz NOT NULL,
  payload jsonb NOT NULL,
  UNIQUE (kind, event_key)
);
CREATE TABLE journal_imports (
  source_name text PRIMARY KEY,
  imported_lines integer NOT NULL CHECK (imported_lines >= 0),
  prefix_sha256 text NOT NULL,
  imported_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE participants (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  channel_identity text NOT NULL UNIQUE,
  role text NOT NULL DEFAULT 'unknown' CHECK (role IN ('owner', 'cook', 'unknown')),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE messages (
  id text PRIMARY KEY,
  direction text NOT NULL CHECK (direction IN ('in', 'out')),
  participant_id bigint NOT NULL REFERENCES participants(id),
  phone_number_id text,
  provider_message_id text,
  reply_to_provider_id text,
  message_type text NOT NULL,
  original_text text,
  template jsonb,
  original_payload jsonb NOT NULL,
  provider_timestamp text,
  recorded_at timestamptz NOT NULL
);
CREATE UNIQUE INDEX message_provider_identity ON messages(phone_number_id, provider_message_id)
  WHERE provider_message_id IS NOT NULL;
CREATE INDEX message_participant_time ON messages(participant_id, recorded_at);
CREATE TABLE outbound_operations (
  operation_key text PRIMARY KEY,
  message_id text NOT NULL UNIQUE REFERENCES messages(id),
  source_message_id text REFERENCES messages(id),
  status text NOT NULL CHECK (status IN ('attempted', 'accepted', 'failed', 'unknown')),
  attempt_count integer NOT NULL CHECK (attempt_count > 0),
  started_at timestamptz NOT NULL,
  completed_at timestamptz,
  http_status integer,
  error_code integer,
  error_subcode integer,
  reason text,
  duration_ms integer
);
CREATE TABLE message_events (
  capture_event_id bigint PRIMARY KEY REFERENCES capture_events(id),
  message_id text REFERENCES messages(id),
  phone_number_id text,
  provider_message_id text NOT NULL,
  event_type text NOT NULL,
  provider_timestamp text,
  recorded_at timestamptz NOT NULL,
  original_payload jsonb NOT NULL
);
CREATE INDEX delivery_provider_identity ON message_events(phone_number_id, provider_message_id);
