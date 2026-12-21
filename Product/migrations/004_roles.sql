ALTER TABLE participants ADD COLUMN active boolean NOT NULL DEFAULT false;
ALTER TABLE participants ADD COLUMN is_test boolean NOT NULL DEFAULT false;
ALTER TABLE participants ADD COLUMN binding_key text UNIQUE;
ALTER TABLE participants ADD COLUMN activated_at timestamptz;
ALTER TABLE participants ADD COLUMN last_inbound_at timestamptz;
CREATE UNIQUE INDEX one_active_participant_per_role ON participants(role) WHERE active AND role IN ('owner','cook');
ALTER TABLE messages ADD COLUMN participant_role text;
ALTER TABLE messages ADD COLUMN participant_binding text;
ALTER TABLE messages ADD COLUMN participant_is_test boolean NOT NULL DEFAULT false;
UPDATE messages m SET participant_role=p.role FROM participants p WHERE p.id=m.participant_id;

CREATE TABLE checkin_notifications (
  notification_key text PRIMARY KEY,
  source_message_id text NOT NULL REFERENCES messages(id),
  cook_participant_id bigint NOT NULL REFERENCES participants(id),
  owner_participant_id bigint NOT NULL REFERENCES participants(id),
  cook_binding text NOT NULL,
  owner_binding text NOT NULL,
  phone_number_id text NOT NULL,
  status text NOT NULL CHECK(status IN ('queued','attempted','accepted','failed','unknown','blocked','cancelled')),
  reason text,
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  outbound_message_id text REFERENCES messages(id)
);
