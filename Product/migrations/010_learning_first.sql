-- Additive projections. Historical capture and prior business rows are preserved.
CREATE TABLE learned_memories (LIKE household_instructions INCLUDING ALL);
CREATE TABLE participant_settings (LIKE household_instructions INCLUDING ALL);
CREATE TABLE catalog_delegations (LIKE household_instructions INCLUDING ALL);
DO $$ DECLARE t text; BEGIN
 FOREACH t IN ARRAY ARRAY['learned_memories','participant_settings','catalog_delegations'] LOOP
  EXECUTE format('ALTER TABLE %I ADD FOREIGN KEY (household_id) REFERENCES households(id)',t);
  EXECUTE format('ALTER TABLE %I ADD FOREIGN KEY (capture_event_id) REFERENCES capture_events(id)',t);
 END LOOP;
END $$;
ALTER TABLE learned_memories ADD CONSTRAINT memory_home_matches CHECK(payload->>'householdId'=household_id);
CREATE INDEX memory_scope ON learned_memories(household_id,status,(payload->>'subjectBinding'),(payload->>'topic'));
CREATE TABLE learned_memory_versions (
 household_id text NOT NULL REFERENCES households(id), memory_id text NOT NULL, version integer NOT NULL,
 payload jsonb NOT NULL, capture_event_id bigint NOT NULL REFERENCES capture_events(id), PRIMARY KEY(household_id,memory_id,version)
);
CREATE TABLE memory_jobs (
 id text PRIMARY KEY, household_id text NOT NULL REFERENCES households(id), source_key text NOT NULL,
 status text NOT NULL, payload jsonb NOT NULL, capture_event_id bigint NOT NULL REFERENCES capture_events(id), UNIQUE(household_id,source_key)
);
-- NULL identities preserve legacy outbox rows; new identities reserve the logical communication in the reviewed transaction.
CREATE UNIQUE INDEX coordination_intent_unique ON coordination_outbox(household_id,(payload->>'intentKey')) WHERE payload->>'intentKey' IS NOT NULL;
