-- Operational progress is deliberately outside capture_events. A cursor event
-- in that stream can otherwise wake every other household's idle scanner.
CREATE TABLE worker_scan_cursors (
  scan_key text PRIMARY KEY,
  cursor_position bigint NOT NULL CHECK (cursor_position BETWEEN 0 AND 9007199254740991),
  updated_at timestamptz NOT NULL DEFAULT now()
);
