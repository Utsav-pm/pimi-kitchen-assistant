import { loadEnvironment, privateDirectory, Settings } from '../src/config.ts';
import { databaseClient } from '../src/postgres.ts';

loadEnvironment();
const client = databaseClient(new Settings(privateDirectory()).databaseUrl());
try {
  await client.connect(); await client.query('BEGIN READ ONLY');
  const participants = await client.query(`SELECT role,active,is_test,activated_at,last_inbound_at,
    active AND last_inbound_at IS NOT NULL AND now()<last_inbound_at+interval '24 hours' AS window_open
    FROM participants ORDER BY active DESC,role,id`);
  const notices = await client.query(`SELECT n.created_at,n.status,n.reason,source.participant_role AS source_role,
    source.participant_is_test AS source_is_test,
    sent.participant_role AS recipient_role,
    EXISTS(SELECT 1 FROM message_events e WHERE e.message_id=n.outbound_message_id AND e.event_type='delivered') AS delivered,
    EXISTS(SELECT 1 FROM message_events e WHERE e.message_id=n.outbound_message_id AND e.event_type='read') AS read
    FROM checkin_notifications n JOIN messages source ON source.id=n.source_message_id
    LEFT JOIN messages sent ON sent.id=n.outbound_message_id ORDER BY n.created_at DESC LIMIT 20`);
  await client.query('COMMIT');
  console.log(JSON.stringify({ participants: participants.rows, notifications: notices.rows }, null, 2));
} catch { console.error('Could not inspect participant/window records. No contact numbers or messages printed.'); process.exitCode = 1; }
finally { await client.end().catch(() => {}); }
