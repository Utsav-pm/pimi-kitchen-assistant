import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { normalizeAzureEndpoint, Settings } from '../src/config.ts';
import type { AzureConfig, RuntimeConfig } from '../src/config.ts';
import { generateAzure } from '../src/azure.ts';
import type { ModelResult } from '../src/azure.ts';
import { AzureReply, buildModelRequest, promptVersion, unavailableReply } from '../src/ai-reply.ts';
import { Journal } from '../src/journal.ts';
import type { JournalEvent } from '../src/journal.ts';
import { connectionEvidence } from '../src/evidence.ts';
import { Receiver } from '../src/webhook.ts';
import { setupHandler } from '../src/setup.ts';

const azure: AzureConfig = { endpoint: 'https://unit-test.openai.azure.com/openai/v1/', deployment: 'gpt-5.6-luna', apiKey: 'private-unit-test-key', enabled: true };
const meta: RuntimeConfig = { verifyToken: 'test-verify', appSecret: 'a'.repeat(32), accessToken: 'test-access',
  phoneNumberId: '10001', wabaId: '10002', graphVersion: 'v25.0', allowedSenders: ['10000000001'] };
const incoming = (id: string, text = 'Hello', from = meta.allowedSenders[0]) => ({ kind: 'message_received',
  key: `${meta.phoneNumberId}:${id}`, phoneNumberId: meta.phoneNumberId, message: { id, from, type: 'text',
    timestamp: String(Math.floor(Date.now() / 1000)), text: { body: text } } });
function fixture(t: TestContext) {
  const directory = mkdtempSync(join(process.env.KITCHEN_TEST_TMPDIR || tmpdir(), 'kitchen-azure-'));
  const store = new Journal(join(directory, 'events.jsonl'));
  t.after(() => { store.close(); rmSync(directory, { recursive: true, force: true }); });
  return { store, directory };
}
const success = (text = 'A short reply'): ModelResult => ({ status: 'completed', outputText: text, model: 'gpt-5.6-luna-2026-07-09',
  usage: { inputTokens: 30, outputTokens: 4, totalTokens: 34 }, httpStatus: 200, durationMs: 5 });

test('Azure endpoint validation prevents credentials being forwarded to arbitrary hosts or redirects', async () => {
  assert.equal(normalizeAzureEndpoint('https://unit-test.openai.azure.com'), azure.endpoint);
  for (const endpoint of ['http://unit-test.openai.azure.com', 'https://evil.example/openai/v1',
    'https://unit-test.openai.azure.com.evil.example/', 'https://user:password@unit-test.openai.azure.com/',
    'https://unit-test.openai.azure.com/?key=secret', 'https://unit-test.openai.azure.com/other', 'https://unit-test.openai.azure.com:8443']) {
    assert.throws(() => normalizeAzureEndpoint(endpoint));
  }
  let calls = 0;
  const request = buildModelRequest(azure, [], { ...incoming('one'), at: new Date().toISOString() })!;
  const result = await generateAzure({ ...azure, endpoint: 'https://evil.example/' }, request, async () => { calls++; throw new Error(); });
  assert.equal(result.status, 'failed'); assert.equal(calls, 0);
});

test('Azure Responses adapter uses the deployment, store=false and captures text/version/usage', async () => {
  const request = buildModelRequest(azure, [], { ...incoming('one'), at: new Date().toISOString() })!;
  assert.match(request.instructions, /You are Pimi/);assert.match(request.instructions, /female kitchen assistant/);
  const response = await generateAzure(azure, request, async (url, options) => {
    assert.equal(url, `${azure.endpoint}responses`); assert.equal(options?.redirect, 'error');
    assert.equal((options?.headers as Record<string, string>)['api-key'], azure.apiKey);
    const body = JSON.parse(options?.body as string);
    assert.equal(body.model, azure.deployment); assert.equal(body.store, false); assert.equal(body.max_output_tokens, 512);
    assert.equal(body.reasoning.effort, 'none'); assert.ok(!JSON.stringify(body).includes(azure.apiKey));
    return new Response(JSON.stringify({ id: 'response-id', model: 'gpt-5.6-luna-2026-07-09', status: 'completed',
      output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Hello back' }] }],
      usage: { input_tokens: 21, output_tokens: 3, total_tokens: 24, input_tokens_details: { cached_tokens: 10 }, output_tokens_details: { reasoning_tokens: 0 } },
    }), { status: 200 });
  });
  assert.equal(response.status, 'completed'); assert.equal(response.outputText, 'Hello back');
  assert.deepEqual(response.usage, { inputTokens: 21, outputTokens: 3, totalTokens: 24, cachedInputTokens: 10, reasoningTokens: 0 });
  assert.equal(response.responseId, 'response-id'); assert.ok(response.durationMs! >= 0);
});

test('Azure incomplete, rejected, malformed, empty, and timed-out responses never masquerade as complete replies', async () => {
  const request = buildModelRequest(azure, [], { ...incoming('one'), at: new Date().toISOString() })!;
  for (const [status, body, expected] of [
    [429, { error: { code: 'rate_limit_exceeded' } }, 'failed'],
    [401, { error: { code: 'Unauthorized' } }, 'failed'],
    [500, { error: { code: 'server_error' } }, 'unknown'],
    [200, { status: 'incomplete', output: [] }, 'incomplete'],
    [200, { status: 'completed', output: [] }, 'failed'],
    [200, { status: 'completed', output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'x'.repeat(3001) }] }] }, 'failed'],
  ] as const) {
    let calls = 0;
    const result = await generateAzure(azure, request, async () => { calls++; return new Response(JSON.stringify(body), { status }); });
    assert.equal(result.status, expected); assert.equal(calls, 1); assert.equal(result.outputText, undefined);
  }
  const timeout = await generateAzure(azure, request, async () => { throw new DOMException('Timed out', 'TimeoutError'); });
  assert.equal(timeout.status, 'unknown'); assert.equal(timeout.reason, 'azure_timeout');
  const malformed = await generateAzure(azure, request, async () => new Response('not-json'));
  assert.equal(malformed.status, 'unknown'); assert.equal(malformed.reason, 'azure_invalid_response');
});

test('conversation context is participant/account scoped, bounded, and excludes failed/fixed replies', t => {
  const { store } = fixture(t);
  for (let i = 0; i < 12; i++) {
    const row = store.append(incoming(`old-${i}`, `question-${i}`));
    store.append({ kind: 'reply_attempt', key: row.key, text: `answer-${i}`, origin: 'azure' });
    store.append({ kind: 'reply_result', key: row.key, status: 'accepted' });
  }
  const outsider = store.append(incoming('other-owner', 'secret-other-chat', '10000000099'));
  store.append({ kind: 'reply_attempt', key: outsider.key, text: 'secret-other-answer', origin: 'azure' });
  store.append({ kind: 'reply_result', key: outsider.key, status: 'accepted' });
  const failed = store.append(incoming('failed', 'failed-question'));
  store.append({ kind: 'reply_attempt', key: failed.key, text: 'failed-answer', origin: 'azure' });
  store.append({ kind: 'reply_result', key: failed.key, status: 'failed' });
  const current = store.append(incoming('current', 'Current question'));
  const request = buildModelRequest(azure, store.events, current)!;
  assert.equal(request.input.length, 17); assert.equal(request.input[0].content, 'question-4');
  assert.equal(request.input.at(-1)?.content, 'Current question');
  assert.ok(!JSON.stringify(request).includes('secret-other')); assert.ok(!JSON.stringify(request).includes('failed-question'));
  assert.ok(request.input.reduce((n, item) => n + item.content.length, 0) <= 12000);
  const tooLong = store.append(incoming('long', 'x'.repeat(6001)));
  assert.equal(buildModelRequest(azure, store.events, tooLong), undefined);
});

test('model attempt/result are captured before send; duplicate drain calls generate and send once', async t => {
  const { store } = fixture(t);
  const current = store.append(incoming('one'));
  let modelCalls = 0, sends = 0;
  const ai = new AzureReply(store, () => azure, async (_config, request) => {
    modelCalls++; assert.ok(store.has('model_attempt', current.key!));
    assert.equal(request.input.at(-1)?.content, 'Hello'); return success();
  });
  const receiver = new Receiver(store, () => meta, async (_config, _to, text) => {
    sends++; assert.ok(store.has('model_result', current.key!)); assert.equal(text, 'A short reply'); return { status: 'accepted' };
  }, event => ai.reply(event));
  await Promise.all([receiver.drain(), receiver.drain()]); await receiver.drain();
  assert.equal(modelCalls, 1); assert.equal(sends, 1);
  const attempt = store.events.find(event => event.kind === 'reply_attempt'); assert.equal(attempt?.modelRunKey, current.key);
  const diagnostics = JSON.stringify(connectionEvidence(store.events));
  assert.ok(!diagnostics.includes('A short reply')); assert.ok(!diagnostics.includes(azure.apiKey));
  assert.ok(!JSON.stringify(store.events).includes(azure.apiKey));
});

test('restart reuses a saved model response and converts an interrupted model attempt to an explicit fallback without retry', async t => {
  const { store } = fixture(t);
  const completed = store.append(incoming('completed'));
  const request = buildModelRequest(azure, store.events, completed)!;
  store.append({ kind: 'model_attempt', key: completed.key, request, endpoint: azure.endpoint, deployment: azure.deployment, promptVersion });
  store.append({ kind: 'model_result', key: completed.key, ...success('Saved answer') });
  const interrupted = store.append(incoming('interrupted'));
  store.append({ kind: 'model_attempt', key: interrupted.key, request, endpoint: azure.endpoint, deployment: azure.deployment, promptVersion });
  let modelCalls = 0;
  const ai = new AzureReply(store, () => azure, async () => { modelCalls++; return success(); });
  assert.equal((await ai.reply(completed)).text, 'Saved answer');
  assert.equal((await ai.reply(interrupted)).text, unavailableReply);
  assert.equal(modelCalls, 0);
  assert.equal(store.events.find(event => event.kind === 'model_result' && event.key === interrupted.key)?.reason, 'azure_interrupted');
});

test('failed model response produces one honest fallback and does not bypass a changed sender permission', async t => {
  const { store } = fixture(t);
  store.append(incoming('failure'));
  let current = { ...meta };
  let sends = 0;
  const ai = new AzureReply(store, () => azure, async () => ({ status: 'unknown', reason: 'azure_timeout' }));
  const receiver = new Receiver(store, () => current, async (_config, _to, text) => {
    sends++; assert.equal(text, unavailableReply); return { status: 'accepted' };
  }, event => ai.reply(event));
  await receiver.drain(); assert.equal(sends, 1);
  store.append(incoming('permission-change'));
  const changed = new Receiver(store, () => current, async () => { sends++; return { status: 'accepted' }; }, async () => {
    current = { ...meta, allowedSenders: [] }; return { text: 'Do not send', origin: 'azure' };
  });
  await changed.drain(); assert.equal(sends, 1);
  assert.ok(store.events.some(event => event.kind === 'reply_skipped' && event.reason === 'sender_not_allowed'));
});

test('Azure settings require same-origin CSRF, reject foreign endpoints, and never render saved keys', async t => {
  const { store, directory } = fixture(t);
  const settings = new Settings(directory, {});
  settings.update({ azureApiKey: azure.apiKey, azureEndpoint: azure.endpoint, azureDeployment: azure.deployment });
  const server = createServer();
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port, base = `http://127.0.0.1:${port}`;
  const handler = setupHandler(settings, store, port);
  server.on('request', (req, res) => { void handler(req, res); });
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const page = await (await fetch(base)).text(); assert.ok(!page.includes(azure.apiKey));
  const csrf = page.match(/name="csrf" value="([^"]+)"/)![1];
  const body = new URLSearchParams({ action: 'save_azure', csrf, azureEndpoint: azure.endpoint, azureDeployment: azure.deployment });
  assert.equal((await fetch(base, { method: 'POST', body })).status, 403);
  const foreign = new URLSearchParams(body); foreign.set('azureEndpoint', 'https://evil.example');
  assert.equal((await fetch(base, { method: 'POST', body: foreign, headers: { Origin: base } })).status, 400);
  assert.equal((await fetch(base, { method: 'POST', body, headers: { Origin: base }, redirect: 'manual' })).status, 303);
  assert.equal(settings.azure().apiKey, azure.apiKey); assert.equal(settings.azure().enabled, false);
  const enabled = new URLSearchParams(body); enabled.set('azureEnabled', 'on');
  assert.equal((await fetch(base, { method: 'POST', body: enabled, headers: { Origin: base } })).status, 409);
});
