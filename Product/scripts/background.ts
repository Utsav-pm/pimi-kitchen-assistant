import { spawn } from 'node:child_process';
import { closeSync, existsSync, openSync, readFileSync, statSync, writeFileSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { loadEnvironment, privateDirectory, Settings } from '../src/config.ts';
import { serviceName } from '../src/identity.ts';

process.umask(0o077);
loadEnvironment();
const directory = privateDirectory();
const settings = new Settings(directory);
const mode = process.argv[2];
if (mode !== 'server' && mode !== 'tunnel') throw new Error('Choose server or tunnel');
const record = join(directory, `${mode}.pid.json`);
if (existsSync(record)) {
  const previous = JSON.parse(readFileSync(record, 'utf8')) as { pid: number };
  let alive = false;
  try { process.kill(previous.pid, 0); alive = true; } catch { /* Process ended. */ }
  if (alive) { console.log(`${mode} process is already recorded as running; inspect it before starting another.`); process.exit(0); }
}
const logPath = join(directory, `${mode}.log`);
const logStart = existsSync(logPath) ? statSync(logPath).size : 0;
const log = openSync(logPath, 'a', 0o600);
writeSync(log, `\n[${new Date().toISOString()}] Starting ${mode}\n`);
const port = process.env.PORT || '3180';
const child = mode === 'server'
  ? spawn(process.execPath, ['src/main.ts'], { cwd: process.cwd(), detached: true, stdio: ['ignore', log, log] })
  : spawn('cloudflared', ['tunnel', '--no-autoupdate', '--protocol', 'http2', '--url', `http://127.0.0.1:${port}`],
    { detached: true, stdio: ['ignore', log, log] });
child.on('error', () => { console.error(`Could not launch ${mode}; verify the executable is installed.`); process.exitCode = 1; });
closeSync(log);
if (!child.pid) throw new Error('Could not start process');
writeFileSync(record, JSON.stringify({ pid: child.pid, startedAt: new Date().toISOString() }), { mode: 0o600 });
child.unref();
for (let attempt = 0; attempt < 60; attempt++) {
  await delay(500);
  if (mode === 'server') {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/health`);
      const body = await response.json() as { service?: string };
      if (body.service === serviceName) {
        console.log(`Local server started. Setup: http://127.0.0.1:${process.env.SETUP_PORT || '3181'}`); process.exit(0);
      }
    } catch { /* Wait briefly for startup. */ }
  } else {
    // Earlier logs are retained; only this process's output can supply its callback URL.
    const matches = readFileSync(logPath).subarray(logStart).toString('utf8').match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/g);
    if (matches?.[0]) {
      settings.update({ publicBaseUrl: matches[0] });
      console.log(`Temporary callback URL: ${matches[0]}/webhook`); process.exit(0);
    }
  }
}
console.error(`${mode} startup not confirmed. Inspect the private ${mode}.log.`);
process.exitCode = 1;
