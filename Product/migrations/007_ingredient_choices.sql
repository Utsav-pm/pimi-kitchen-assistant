-- Additive projections only. Historical payloads and delivered snapshots are unchanged.
ALTER TABLE kitchen_records DROP CONSTRAINT kitchen_records_kind_check;
ALTER TABLE kitchen_records ADD CONSTRAINT kitchen_records_kind_check
  CHECK (kind IN ('meal','cycle','fact','restock','notice','check','stock_input','shopping','recipe','choice'));
CREATE UNIQUE INDEX kitchen_recipe_identity ON kitchen_records(household_id,(payload->>'dishKey')) WHERE kind='recipe';
