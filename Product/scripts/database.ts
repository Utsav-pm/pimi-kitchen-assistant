import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createConnection } from 'node:net';
import { execFileSync } from 'node:child_process';
import { loadEnvironment, privateDirectory, Settings } from '../src/config.ts';
import { readJournal } from '../src/journal.ts';
import { migrateDatabase, PostgresStore } from '../src/postgres.ts';
import { adminClient, backupDirectory, clusterDirectory, databaseName, databaseRole, postgresBin, postgresEnvironment, runPostgres, socketDirectory } from '../src/local-database.ts';

process.umask(0o077);
loadEnvironment();
const settings = new Settings(privateDirectory());
const action = process.argv[2];
async function portOpen(port: number): Promise<boolean> {
  return new Promise(resolve => {
    const socket = createConnection({ host: '127.0.0.1', port });
    socket.on('connect', () => { socket.destroy(); resolve(true); });
    socket.on('error', () => resolve(false));
    socket.setTimeout(1000, () => { socket.destroy(); resolve(false); });
  });
}
async function start() {
  if (!existsSync(join(clusterDirectory(), 'PG_VERSION'))) throw new Error('Run database setup first.');
  if (readFileSync(join(clusterDirectory(), 'PG_VERSION'), 'utf8').trim() !== '18') throw new Error('Existing cluster version differs; refusing to modify it.');
  try { execFileSync(postgresBin('pg_ctl'), ['-D', clusterDirectory(), 'status'], { stdio: 'ignore' }); return; } catch { /* Check port before starting. */ }
  if (await portOpen(5432)) throw new Error('Port 5432 is occupied; refusing to use another database.');
  await runPostgres('pg_ctl', ['-D', clusterDirectory(), '-l', join(privateDirectory(), 'postgres.log'), '-w', '-t', '30', 'start']);
}
async function main() {
  if (action === 'setup') {
    if (!existsSync(clusterDirectory())) {
      mkdirSync(socketDirectory(), { recursive: true, mode: 0o700 });
      await runPostgres('initdb', ['-D', clusterDirectory(), '--encoding=UTF8', '--locale=C', '--auth-local=peer', '--auth-host=scram-sha-256']);
      writeFileSync(join(clusterDirectory(), 'postgresql.auto.conf'), `listen_addresses = '127.0.0.1'\nport = 5432\nunix_socket_directories = '${socketDirectory().replace(/'/g, "''")}'\nunix_socket_permissions = 0700\n`, { mode: 0o600 });
    }
    await start();
    const admin = adminClient();
    try {
      await admin.connect();
      let url = settings.databaseUrl();
      if (!url) {
        const existing = await admin.query('SELECT 1 FROM pg_roles WHERE rolname=$1 UNION ALL SELECT 1 FROM pg_database WHERE datname=$2', [databaseRole, databaseName]);
        if (existing.rowCount) throw new Error('Existing role/database lacks saved credentials; refusing to replace it.');
        url = `postgresql://${databaseRole}:${randomBytes(32).toString('hex')}@127.0.0.1:5432/${databaseName}`;
        settings.update({ databaseUrl: url }); // Backend remains journal until verified activation.
      }
      postgresEnvironment(url); // Refuse unexpected destination/role before admin changes.
      const role = await admin.query('SELECT 1 FROM pg_roles WHERE rolname=$1', [databaseRole]);
      if (!role.rowCount) {
        const password = decodeURIComponent(new URL(url).password).replace(/'/g, "''");
        await admin.query(`CREATE ROLE ${databaseRole} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION PASSWORD '${password}'`);
      }
      const database = await admin.query('SELECT 1 FROM pg_database WHERE datname=$1', [databaseName]);
      if (!database.rowCount) await admin.query(`CREATE DATABASE ${databaseName} OWNER ${databaseRole}`);
      await migrateDatabase(url);
      const owners = settings.config().allowedSenders;
      if (owners.length !== 1) throw new Error('Expected one configured owner for initial migration.');
      // Migrations/normal application writes use the restricted application role.
      const { databaseClient } = await import('../src/postgres.ts');
      const app = databaseClient(url);
      try {
        await app.connect();
        await app.query(`INSERT INTO participants(channel_identity,role) VALUES($1,'owner')
          ON CONFLICT(channel_identity) DO UPDATE SET role='owner'`, [owners[0]]);
      } finally { await app.end(); }
      console.log('Local PostgreSQL is running; schema and restricted application role are ready. Capture has not switched yet.');
    } finally { await admin.end(); }
  } else if (action === 'migrate') {
    if (await portOpen(3180)) throw new Error('Stop the receiver before applying migrations.');
    await migrateDatabase(settings.databaseUrl()); console.log('Database migrations applied. Existing event history retained.');
  } else if (action === 'start') { await start(); console.log('Local PostgreSQL is running.'); }
  else if (action === 'stop') {
    if (await portOpen(3180)) throw new Error('Stop the application before stopping its database.');
    await runPostgres('pg_ctl', ['-D', clusterDirectory(), '-w', '-t', '30', '-m', 'fast', 'stop']);
    console.log('Local PostgreSQL stopped.');
  } else if (action === 'import' || action === 'activate') {
    if (await portOpen(3180)) throw new Error('Stop the receiver before importing or activating storage.');
    const store = await PostgresStore.open(settings.databaseUrl());
    try {
      const source = join(privateDirectory(), 'messages.jsonl');
      if (!existsSync(source)) throw new Error('Original journal is missing.');
      mkdirSync(backupDirectory(), { recursive: true, mode: 0o700 });
      const snapshot = join(backupDirectory(), 'pre-postgres-journal.jsonl');
      if (!existsSync(snapshot)) writeFileSync(snapshot, readFileSync(source), { flag: 'wx', mode: 0o600 });
      const result = await store.importJournal(readJournal(source));
      if (action === 'activate') settings.update({ storageBackend: 'postgres' });
      console.log(JSON.stringify({ action, ...result, backend: settings.storageBackend() }));
    } finally { await store.close(); }
  } else throw new Error('Choose setup, start, stop, migrate, import, or activate.');
}
main().catch(error => {
  // Database/library errors can contain private values. Only our operational errors are printed.
  console.error(error instanceof Error && !('code' in error) ? error.message : 'Local database command failed. No credentials or database contents printed.');
  process.exitCode = 1;
});
