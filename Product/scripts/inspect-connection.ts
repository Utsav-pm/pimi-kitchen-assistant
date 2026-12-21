import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { loadEnvironment, privateDirectory, Settings } from '../src/config.ts';
import { connectionEvidence } from '../src/evidence.ts';
import { readJournal } from '../src/journal.ts';
import { readDatabaseEvents } from '../src/postgres.ts';

// Read-only inspection of persisted evidence, even while the app is offline.
// Do not open another Journal writer or print originals/configuration to the terminal.
loadEnvironment();
const path = join(privateDirectory(), 'messages.jsonl');
const settings = new Settings(privateDirectory());
if (settings.storageBackend() !== 'postgres' && !existsSync(path)) {
  console.error('No saved connection journal exists.');
  process.exitCode = 1;
} else {
  let events;
  try { events = settings.storageBackend() === 'postgres' ? await readDatabaseEvents(settings.databaseUrl()) : readJournal(path); }
  catch {
    console.error('Saved storage is unavailable or unreadable; preserve it for private inspection.');
    process.exitCode = 1;
  }
  if (events) {
    const incoming = events.filter(event => event.kind === 'message_received');
    const replies = events.filter(event => event.kind === 'reply_attempt');
    console.log(JSON.stringify({
      source: settings.storageBackend() === 'postgres' ? 'postgres' : 'saved_journal',
      captured: {
        incomingMessages: incoming.length,
        incomingWithOriginalText: incoming.filter(event => typeof (event.message as { text?: { body?: unknown } })?.text?.body === 'string').length,
        sampleAttempts: events.filter(event => event.kind === 'outbound_test_attempt').length,
        sampleAttemptsWithTemplate: events.filter(event => event.kind === 'outbound_test_attempt' && event.template).length,
        acknowledgementAttempts: replies.length,
        acknowledgementsWithOriginalText: replies.filter(event => typeof event.text === 'string').length,
      },
      ...connectionEvidence(events),
    }, null, 2));
  }
}
