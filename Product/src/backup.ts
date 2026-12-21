import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import type pg from 'pg';
import { databaseClient } from './postgres.ts';
import { adminClient, backupDirectory, databaseRole, postgresEnvironment, runPostgres } from './local-database.ts';
import { mediaDirectory, mediaPath } from './media.ts';

const tables: readonly string[] = ['schema_migrations', 'capture_events', 'journal_imports', 'participants', 'messages', 'outbound_operations', 'message_events', 'model_runs', 'message_artifacts', 'voice_stages', 'checkin_notifications', 'households', 'household_memberships', 'household_rule_versions', 'kitchen_records',
  'coordination_state','household_instructions','meals','meal_ingredient_sets','meal_ingredient_versions','coordination_tasks','household_needs','coordination_questions','coordination_outbox','coordination_reminders','coordination_reviews','coordination_threads',
  'learned_memories','learned_memory_versions','participant_settings','catalog_delegations','memory_jobs','worker_scan_cursors','runtime_settings','runtime_settings_versions','meal_outcome_state'];
export const backupTables=tables;
type MediaEntry = { storageKey: string; sha256: string; sizeBytes: number };
type Manifest = { version: 1; createdAt: string; file: string; sha256: string; tableCounts: Record<string, number>; contentSha256: string; media?: MediaEntry[] };
function copyVerifiedMedia(entry: MediaEntry, from: string, to: string) {
  const bytes = readFileSync(mediaPath(entry.storageKey, from));
  if (bytes.length !== entry.sizeBytes || createHash('sha256').update(bytes).digest('hex') !== entry.sha256) throw new Error('Backup media checksum mismatch.');
  copyFileSync(mediaPath(entry.storageKey, from), mediaPath(entry.storageKey, to)); chmodSync(mediaPath(entry.storageKey, to), 0o600);
  if (createHash('sha256').update(readFileSync(mediaPath(entry.storageKey, to))).digest('hex') !== entry.sha256) throw new Error('Restored media checksum mismatch.');
}
async function snapshot(client: pg.Client, selected = tables, allowMissing = true): Promise<{ tableCounts: Record<string, number>; contentSha256: string }> {
  const tableCounts: Record<string, number> = {};
  const hash = createHash('sha256');
  for (const table of selected) {
    if (!tables.includes(table)) throw new Error('Backup contains an unrecognized table.');
    const exists = (await client.query('SELECT to_regclass($1) AS name', [table])).rows[0].name;
    if (!exists) { if (allowMissing) continue; throw new Error('Backup table missing from restored database.'); }
    // Table identifiers are a fixed source-code allowlist. JSONB text has stable key ordering.
    const result = await client.query(`SELECT to_jsonb(t)::text AS row FROM ${table} t ORDER BY to_jsonb(t)::text`);
    tableCounts[table] = result.rowCount || 0;
    hash.update(table); for (const row of result.rows) hash.update(row.row).update('\n');
  }
  return { tableCounts, contentSha256: hash.digest('hex') };
}

export async function createBackup(connectionString: string): Promise<Manifest> {
  const directory = backupDirectory();
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const createdAt = new Date().toISOString();
  const file = `kitchen-${createdAt.replace(/[:.]/g, '-')}-${randomBytes(3).toString('hex')}.dump`;
  const destination = join(directory, file);
  const client = databaseClient(connectionString);
  try {
    await client.connect();
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const snapshotId = (await client.query('SELECT pg_export_snapshot() AS id')).rows[0].id;
    const contents = await snapshot(client);
    const media: MediaEntry[] = [];
    const mediaRoot = mediaDirectory();
    const destinationMedia = `${destination}.media`;
    mkdirSync(destinationMedia, { mode: 0o700 });
    if (existsSync(mediaRoot)) {
      for (const storageKey of readdirSync(mediaRoot).filter(name => /^[a-f0-9]{64}\.(source|mp3|ogg)$/.test(name))) {
        const bytes = readFileSync(mediaPath(storageKey, mediaRoot));
        const sha256 = createHash('sha256').update(bytes).digest('hex');
        if (!storageKey.startsWith(`${sha256}.`)) throw new Error('Active media hash mismatch.');
        const entry = { storageKey, sha256, sizeBytes: bytes.length }; copyVerifiedMedia(entry, mediaRoot, destinationMedia); media.push(entry);
      }
    }
    if ('message_artifacts' in contents.tableCounts) {
      const references = await client.query('SELECT storage_key,sha256,size_bytes FROM message_artifacts WHERE storage_key IS NOT NULL');
      if (references.rows.some(row => !media.some(file => file.storageKey === row.storage_key && file.sha256 === row.sha256 && file.sizeBytes === Number(row.size_bytes)))) {
        throw new Error('A referenced media file is missing from the backup.');
      }
    }
    await runPostgres('pg_dump', ['--format=custom', '--no-owner', '--no-acl', `--snapshot=${snapshotId}`, '--file', `${destination}.partial`], postgresEnvironment(connectionString));
    await client.query('COMMIT');
    chmodSync(`${destination}.partial`, 0o600);
    renameSync(`${destination}.partial`, destination);
    const manifest: Manifest = { version: 1, createdAt, file, sha256: createHash('sha256').update(readFileSync(destination)).digest('hex'), ...contents, media };
    writeFileSync(`${destination}.json`, JSON.stringify(manifest, null, 2), { flag: 'wx', mode: 0o600 });
    return manifest;
  } catch { throw new Error('Database backup failed; existing exports were preserved.'); }
  finally { await client.end().catch(() => {}); }
}

export function latestBackup(): string | undefined {
  const directory = backupDirectory();
  if (!existsSync(directory)) return undefined;
  return readdirSync(directory).filter(name => name.endsWith('.dump') && existsSync(join(directory, `${name}.json`))).sort().at(-1);
}

export async function backupIfDue(connectionString: string): Promise<Manifest | undefined> {
  const latest = latestBackup();
  if (latest) {
    const metadata = JSON.parse(readFileSync(join(backupDirectory(), `${latest}.json`), 'utf8')) as Manifest;
    const age = Date.now() - Date.parse(metadata.createdAt);
    if (Number.isFinite(age) && age >= 0 && age < 24 * 60 * 60 * 1000) return;
  }
  return createBackup(connectionString);
}

export async function verifyBackup(connectionString: string, requested = latestBackup()): Promise<{ verified: true; tableCounts: Record<string, number>; mediaFiles: number }> {
  if (!requested) throw new Error('No backup is available.');
  const file = basename(requested);
  const path = resolve(backupDirectory(), file);
  if (!file.endsWith('.dump')) throw new Error('Select a database export.');
  const manifest = JSON.parse(readFileSync(`${path}.json`, 'utf8')) as Manifest;
  if (manifest.file !== file || manifest.version !== 1 || createHash('sha256').update(readFileSync(path)).digest('hex') !== manifest.sha256) {
    throw new Error('Backup checksum mismatch; refusing restore.');
  }
  const scratch = `kitchen_restore_${Date.now()}_${randomBytes(4).toString('hex')}`;
  const admin = adminClient();
  let created = false;
  const scratchMedia = join(backupDirectory(), `${scratch}.media`);
  let mediaCreated = false;
  try {
    mkdirSync(scratchMedia, { mode: 0o700 }); mediaCreated = true;
    for (const entry of manifest.media || []) copyVerifiedMedia(entry, `${path}.media`, scratchMedia);
    await admin.connect();
    await admin.query(`CREATE DATABASE ${scratch} OWNER ${databaseRole}`);
    created = true;
    const env = { ...postgresEnvironment(connectionString), PGDATABASE: scratch };
    await runPostgres('pg_restore', ['--no-owner', '--no-acl', '--exit-on-error', '--single-transaction', '--dbname', scratch, path], env);
    const url = new URL(connectionString); url.pathname = `/${scratch}`;
    const restored = databaseClient(url.toString());
    try {
      await restored.connect();
      const actual = await snapshot(restored, Object.keys(manifest.tableCounts), false);
      if (JSON.stringify(actual.tableCounts) !== JSON.stringify(manifest.tableCounts) || actual.contentSha256 !== manifest.contentSha256) {
        throw new Error('Restored content does not match the original snapshot.');
      }
      if ('message_artifacts' in actual.tableCounts) {
        const references = await restored.query('SELECT storage_key,sha256 FROM message_artifacts WHERE storage_key IS NOT NULL');
        if (references.rows.some(row => !(manifest.media || []).some(file => file.storageKey === row.storage_key && file.sha256 === row.sha256))) {
          throw new Error('Restored media references are incomplete.');
        }
      }
    } finally { await restored.end(); }
    return { verified: true, tableCounts: manifest.tableCounts, mediaFiles: manifest.media?.length || 0 };
  } finally {
    // Only the newly created, random scratch database is removed. Never the live database.
    if (created) await admin.query(`DROP DATABASE ${scratch} WITH (FORCE)`);
    await admin.end();
    if (mediaCreated) rmSync(scratchMedia, { recursive: true, force: true });
  }
}
