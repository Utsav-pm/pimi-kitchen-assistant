-- Preserve the legacy participant and capture tables; membership is now household-scoped.
CREATE TABLE households (
  id text PRIMARY KEY,
  revision integer NOT NULL DEFAULT 0 CHECK (revision >= 0),
  created_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO households(id) VALUES ('home:initial');
CREATE TABLE household_memberships (
  binding_key text PRIMARY KEY,
  household_id text NOT NULL REFERENCES households(id),
  participant_id bigint NOT NULL REFERENCES participants(id),
  role text NOT NULL CHECK (role IN ('owner','cook')),
  active boolean NOT NULL,
  is_test boolean NOT NULL,
  activated_at timestamptz NOT NULL,
  deactivated_at timestamptz,
  UNIQUE (household_id, binding_key)
);
CREATE UNIQUE INDEX household_active_role ON household_memberships(household_id,role) WHERE active;
CREATE UNIQUE INDEX household_active_member ON household_memberships(household_id,participant_id) WHERE active;
-- Reconstruct all historical binding versions, not just the latest participant projection.
INSERT INTO household_memberships(binding_key,household_id,participant_id,role,active,is_test,activated_at)
SELECT e.event_key,'home:initial',p.id,e.payload->>'role',
  COALESCE(p.active AND p.binding_key=e.event_key,false), COALESCE((e.payload->>'isTest')::boolean,false),
  COALESCE((e.payload->>'activatedAt')::timestamptz,e.recorded_at)
FROM capture_events e JOIN participants p ON p.channel_identity=e.payload->>'identity'
WHERE e.kind='participant_bound';
DROP INDEX one_active_participant_per_role;
ALTER TABLE messages ADD COLUMN household_id text REFERENCES households(id);
-- Only backfill records linked to a known participant; never rewrite original payloads.
UPDATE messages m SET household_id='home:initial'
WHERE EXISTS (SELECT 1 FROM household_memberships h WHERE h.participant_id=m.participant_id);
ALTER TABLE messages ADD CONSTRAINT message_household_binding
  FOREIGN KEY (household_id,participant_binding) REFERENCES household_memberships(household_id,binding_key);
CREATE INDEX messages_household_time ON messages(household_id,recorded_at);
CREATE TABLE household_rule_versions (
  household_id text NOT NULL REFERENCES households(id),
  version integer NOT NULL CHECK (version > 0),
  rules jsonb NOT NULL,
  capture_event_id bigint NOT NULL REFERENCES capture_events(id),
  PRIMARY KEY(household_id,version)
);
-- Domain projections, backed by immutable kitchen_commit events. Not an arbitrary memory API.
CREATE TABLE kitchen_records (
  household_id text NOT NULL REFERENCES households(id),
  id text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('meal','cycle','fact','restock','notice')),
  version integer NOT NULL CHECK (version > 0),
  status text NOT NULL,
  source_message_id text REFERENCES messages(id),
  payload jsonb NOT NULL,
  capture_event_id bigint NOT NULL REFERENCES capture_events(id),
  PRIMARY KEY(household_id,id)
);
CREATE UNIQUE INDEX kitchen_cycle_identity ON
  kitchen_records(household_id,(payload->>'date'),(payload->>'group')) WHERE kind='cycle';
CREATE INDEX kitchen_current_records ON kitchen_records(household_id,kind,status);
