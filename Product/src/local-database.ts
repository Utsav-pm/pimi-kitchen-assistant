import { execFileSync, spawn } from 'node:child_process';
import { homedir, userInfo } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import { privateDirectory } from './config.ts';

// Existing database/role/backup identifiers are deliberately independent of Pimi's display name.
export const databaseName = 'kitchen_assistant';
export const databaseRole = 'kitchen_app';
export const clusterDirectory = () => join(privateDirectory(), 'postgres');
export const socketDirectory = () => join(privateDirectory(), 'postgres-socket');
export const backupDirectory = () => join(homedir(), '.local', 'share', 'kitchen-assistant-backups');
export function postgresBin(name: string): string {
  if(process.env.PIMI_POSTGRES_BIN)return join(process.env.PIMI_POSTGRES_BIN,name);
  const prefix = execFileSync('brew', ['--prefix', 'postgresql@18'], { encoding: 'utf8', timeout: 10000 }).trim();
  return join(prefix, 'bin', name);
}
export function adminClient(): pg.Client {
  return new pg.Client({ host: socketDirectory(), user: userInfo().username, database: 'postgres', connectionTimeoutMillis: 5000 });
}
export function postgresEnvironment(connectionString: string): NodeJS.ProcessEnv {
  const url = new URL(connectionString);
  if (url.hostname !== '127.0.0.1' || url.pathname !== `/${databaseName}` || url.username !== databaseRole) {
    throw new Error('Expected the dedicated local application database.');
  }
  return { ...process.env, PGHOST: url.hostname, PGPORT: url.port || '5432', PGDATABASE: databaseName,
    PGUSER: decodeURIComponent(url.username), PGPASSWORD: decodeURIComponent(url.password), PGCONNECT_TIMEOUT: '5' };
}
export async function runPostgres(name: string, args: string[], env = process.env): Promise<void> {
  const binary = postgresBin(name);
  await new Promise<void>((resolve, reject) => {
    const child = spawn(binary, args, { env, stdio: ['ignore', 'ignore', 'ignore'] });
    const timeout = setTimeout(() => { child.kill('SIGTERM'); reject(new Error(`${name} exceeded its time limit.`)); }, 60000);
    child.on('error', () => { clearTimeout(timeout); reject(new Error(`${name} could not start.`)); });
    child.on('exit', code => { clearTimeout(timeout); code === 0 ? resolve() : reject(new Error(`${name} failed; existing data was preserved.`)); });
  });
}
