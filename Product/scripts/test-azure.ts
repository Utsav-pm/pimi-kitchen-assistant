import { randomUUID } from 'node:crypto';
import { loadEnvironment, privateDirectory, Settings } from '../src/config.ts';
import { generateAzure } from '../src/azure.ts';
import { PostgresStore } from '../src/postgres.ts';

// Explicit paid smoke test, only run with owner approval and receiver stopped.
// Reuses real request/result persistence; no WhatsApp message is sent.
loadEnvironment();
const settings = new Settings(privateDirectory());
let store: PostgresStore | undefined;
try {
  store = await PostgresStore.open(settings.databaseUrl());
  const config = settings.azure();
  const key = `azure-probe:${randomUUID()}`;
  const request = { model: config.deployment, instructions: 'This is a connection check. Follow the requested short output exactly.',
    input: [{ role: 'user' as const, content: 'Reply with exactly: Connection ready' }], max_output_tokens: 128,
    reasoning: { effort: 'none' as const }, text: { verbosity: 'low' as const }, store: false as const };
  await store.append({ kind: 'model_attempt', key, purpose: 'connection_test', endpoint: config.endpoint,
    deployment: config.deployment, promptVersion: 'connection-check-v1', request, attempt: 1 });
  const result = await generateAzure(config, request);
  await store.append({ kind: 'model_result', key, ...result });
  console.log(JSON.stringify({ status: result.status, httpStatus: result.httpStatus, providerCode: result.providerCode, reason: result.reason,
    expectedReply: result.outputText === 'Connection ready', model: result.model, durationMs: result.durationMs, usage: result.usage }));
  if (result.status !== 'completed' || result.outputText !== 'Connection ready') process.exitCode = 1;
} catch { console.error('Azure smoke test could not complete. Inspect stored evidence; no credentials or responses printed.'); process.exitCode = 1; }
finally { await store?.close(); }
