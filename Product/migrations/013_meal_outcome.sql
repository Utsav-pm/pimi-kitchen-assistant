-- Additive meal-domain projection. Legacy tasks/outboxes and their history stay intact.
CREATE TABLE meal_outcome_state (
  household_id text PRIMARY KEY REFERENCES households(id),
  revision integer NOT NULL CHECK (revision > 0),
  records jsonb NOT NULL DEFAULT '{}'::jsonb,
  capture_event_id bigint NOT NULL REFERENCES capture_events(id)
);
-- One primary owner remains the legacy default. Explicit additional-owner setup
-- is supported for the new policy; cooks still have one active binding per home.
DROP INDEX household_active_role;
CREATE UNIQUE INDEX household_active_cook ON household_memberships(household_id,role) WHERE active AND role='cook';
