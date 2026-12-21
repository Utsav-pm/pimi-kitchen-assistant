import { isDeepStrictEqual } from 'node:util';
import { join } from 'node:path';
import { loadEnvironment, privateDirectory, Settings } from '../src/config.ts';
import { readJournal } from '../src/journal.ts';
import { databaseClient } from '../src/postgres.ts';

loadEnvironment();
const settings = new Settings(privateDirectory());
const client = databaseClient(settings.databaseUrl());
try {
  await client.connect();
  const journal = readJournal(join(privateDirectory(), 'messages.jsonl'));
  const records = (await client.query('SELECT payload FROM capture_events ORDER BY id')).rows.map(row => row.payload);
  if (journal.some((event, index) => !isDeepStrictEqual(event, records[index]))) throw new Error('Imported journal prefix does not match saved originals.');
  const imported = (await client.query('SELECT imported_lines FROM journal_imports WHERE source_name=$1', ['transport-journal-v1'])).rows[0];
  if (imported?.imported_lines !== journal.length) throw new Error('Journal import receipt is missing or incomplete.');
  const messages = await client.query(`SELECT direction,count(*)::int AS count FROM messages GROUP BY direction ORDER BY direction`);
  const operations = await client.query(`SELECT status,count(*)::int AS count FROM outbound_operations GROUP BY status ORDER BY status`);
  const unlinked = (await client.query('SELECT count(*)::int AS count FROM message_events WHERE message_id IS NULL')).rows[0].count;
  const role = (await client.query('SELECT rolsuper,rolcreatedb,rolcreaterole FROM pg_roles WHERE rolname=current_user')).rows[0];
  if (role.rolsuper || role.rolcreatedb || role.rolcreaterole) throw new Error('Application database role is overprivileged.');
  console.log(JSON.stringify({ backend: settings.storageBackend(), originalJournalEvents: journal.length, databaseEvents: records.length,
    journalPreservedExactly: true, importedLines: imported.imported_lines, messages: messages.rows, operations: operations.rows,
    unlinkedDeliveryEvents: unlinked, restrictedApplicationRole: true }));
} catch {
  console.error('Storage verification failed. No private messages or connection credentials were printed.');
  process.exitCode = 1;
} finally { await client.end().catch(() => {}); }
