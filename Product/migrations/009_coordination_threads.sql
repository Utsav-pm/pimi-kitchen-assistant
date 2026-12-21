-- New threads only; never infer or replay historical delegated messages during migration.
CREATE TABLE coordination_threads (LIKE household_instructions INCLUDING ALL);
ALTER TABLE coordination_threads ADD FOREIGN KEY (household_id) REFERENCES households(id);
ALTER TABLE coordination_threads ADD FOREIGN KEY (capture_event_id) REFERENCES capture_events(id);
ALTER TABLE coordination_threads ADD COLUMN phase text NOT NULL DEFAULT 'pending';
ALTER TABLE coordination_threads ADD COLUMN next_actor text;
ALTER TABLE coordination_threads ADD COLUMN progress_event_id bigint REFERENCES capture_events(id);
CREATE INDEX coordination_threads_open ON coordination_threads(household_id,phase);
CREATE INDEX coordination_threads_responder ON coordination_threads(household_id,(payload->>'responderBinding'),phase);
