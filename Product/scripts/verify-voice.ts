import { loadEnvironment, privateDirectory, Settings } from '../src/config.ts';
import { databaseClient } from '../src/postgres.ts';
import { mediaPath, readMedia } from '../src/media.ts';
import type { MediaFile } from '../src/media.ts';

loadEnvironment();
const settings = new Settings(privateDirectory());
const client = databaseClient(settings.databaseUrl());
try {
  await client.connect(); await client.query('BEGIN READ ONLY');
  const artifacts = await client.query('SELECT storage_key,sha256,size_bytes,mime_type,duration_seconds FROM message_artifacts WHERE storage_key IS NOT NULL');
  for (const row of artifacts.rows) {
    const file: MediaFile = { storageKey: row.storage_key, sha256: row.sha256, sizeBytes: Number(row.size_bytes), mimeType: row.mime_type, durationSeconds: row.duration_seconds };
    mediaPath(file.storageKey); readMedia(file);
  }
  const stages = await client.query('SELECT stage,status,count(*)::int AS count FROM voice_stages GROUP BY stage,status ORDER BY stage,status');
  const messages = await client.query('SELECT direction,message_type,count(*)::int AS count FROM messages GROUP BY direction,message_type ORDER BY direction,message_type');
  const sent = await client.query(`SELECT o.status,count(*)::int AS count,
    count(*) FILTER(WHERE EXISTS(SELECT 1 FROM message_events e WHERE e.message_id=m.id AND e.event_type='delivered'))::int AS delivered,
    count(*) FILTER(WHERE EXISTS(SELECT 1 FROM message_events e WHERE e.message_id=m.id AND e.event_type='read'))::int AS read
    FROM outbound_operations o JOIN messages m ON m.id=o.message_id WHERE m.message_type='audio' GROUP BY o.status`);
  const modes = await client.query(`SELECT e.recorded_at,m.message_type AS input_type,e.payload->>'outputMode' AS requested_mode,
    e.payload->>'reason' AS routing_reason,ready.payload->'reply'->>'outputMode' AS effective_mode,r.prompt_version,
    r.output_text ~ '[ऀ-ॿ]' AS written_devanagari,r.speech_text ~ '[a-zA-Z]{2,}' AS speech_has_english,
    (SELECT count(*)::int FROM outbound_operations o JOIN messages sent ON sent.id=o.message_id
      WHERE o.source_message_id=m.id AND sent.participant_id=m.participant_id AND sent.message_type='text') AS text_attempts,
    (SELECT count(*)::int FROM outbound_operations o JOIN messages sent ON sent.id=o.message_id
      WHERE o.source_message_id=m.id AND sent.participant_id=m.participant_id AND sent.message_type='audio') AS audio_attempts
    FROM capture_events e JOIN messages m ON m.id='in:'||e.event_key
    LEFT JOIN capture_events ready ON ready.kind='reply_ready' AND ready.event_key=e.event_key
    LEFT JOIN model_runs r ON r.run_key=e.event_key
    WHERE e.kind='reply_routing' ORDER BY e.id DESC LIMIT 10`);
  await client.query('COMMIT');
  console.log(JSON.stringify({ voiceEnabled: settings.voice().enabled, profile: settings.voice().voiceName, verifiedMediaReferences: artifacts.rowCount,
    stages: stages.rows, messages: messages.rows, audioOutcomes: sent.rows, latestModes: modes.rows }, null, 2));
} catch { console.error('Voice evidence verification failed. No message text, file contents, or keys printed.'); process.exitCode = 1; }
finally { await client.end().catch(() => {}); }
