ALTER TABLE kitchen_records DROP CONSTRAINT kitchen_records_kind_check;
ALTER TABLE kitchen_records ADD CONSTRAINT kitchen_records_kind_check
  CHECK (kind IN ('meal','cycle','fact','restock','notice','check','stock_input','shopping'));
CREATE UNIQUE INDEX kitchen_check_version ON kitchen_records(household_id,(payload->>'cycleId'),(payload->>'baselineVersion')) WHERE kind='check';
CREATE UNIQUE INDEX kitchen_check_summary ON kitchen_records(household_id,(payload->>'checkId')) WHERE kind='shopping';
CREATE UNIQUE INDEX kitchen_stock_source ON kitchen_records(household_id,(payload->>'checkId'),source_message_id) WHERE kind='stock_input';
CREATE INDEX kitchen_due_checks ON kitchen_records(household_id,status,(payload->>'deadline')) WHERE kind='check';
