-- Separate new authoritative projections; legacy kitchen records and timed snapshots stay historical.
CREATE TABLE coordination_state (
 household_id text PRIMARY KEY REFERENCES households(id), revision integer NOT NULL CHECK (revision >= 0)
);
CREATE TABLE household_instructions (
 household_id text NOT NULL REFERENCES households(id), id text NOT NULL, version integer NOT NULL CHECK(version > 0),
 status text NOT NULL, payload jsonb NOT NULL, capture_event_id bigint NOT NULL REFERENCES capture_events(id), PRIMARY KEY(household_id,id)
);
CREATE TABLE meals (LIKE household_instructions INCLUDING ALL);
ALTER TABLE meals ADD COLUMN name text;
ALTER TABLE meals ADD COLUMN category text;
CREATE TABLE meal_ingredient_sets (LIKE household_instructions INCLUDING ALL);
CREATE TABLE coordination_tasks (LIKE household_instructions INCLUDING ALL);
CREATE TABLE household_needs (LIKE household_instructions INCLUDING ALL);
CREATE TABLE coordination_questions (LIKE household_instructions INCLUDING ALL);
CREATE TABLE coordination_outbox (LIKE household_instructions INCLUDING ALL);
CREATE TABLE coordination_reminders (LIKE household_instructions INCLUDING ALL);
DO $$ DECLARE t text; BEGIN
 FOREACH t IN ARRAY ARRAY['meals','meal_ingredient_sets','coordination_tasks','household_needs','coordination_questions','coordination_outbox','coordination_reminders'] LOOP
  EXECUTE format('ALTER TABLE %I ADD FOREIGN KEY (household_id) REFERENCES households(id)',t);
  EXECUTE format('ALTER TABLE %I ADD FOREIGN KEY (capture_event_id) REFERENCES capture_events(id)',t);
 END LOOP;
END $$;
CREATE TABLE meal_ingredient_versions (
 household_id text NOT NULL REFERENCES households(id), recipe_id text NOT NULL, version integer NOT NULL,
 payload jsonb NOT NULL, capture_event_id bigint NOT NULL REFERENCES capture_events(id), PRIMARY KEY(household_id,recipe_id,version)
);
CREATE TABLE coordination_reviews (
 id text PRIMARY KEY, household_id text NOT NULL REFERENCES households(id), source_message_id text REFERENCES messages(id),
 status text NOT NULL, draft_hash text NOT NULL, state_revision integer NOT NULL, payload jsonb NOT NULL,
 capture_event_id bigint NOT NULL REFERENCES capture_events(id)
);
CREATE INDEX coordination_tasks_status ON coordination_tasks(household_id,status);
CREATE INDEX coordination_outbox_status ON coordination_outbox(household_id,status);
