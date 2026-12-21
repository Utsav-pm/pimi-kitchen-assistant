import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { Settings } from '../src/config.ts';
import type { RuntimeConfig } from '../src/config.ts';
import { Journal } from '../src/journal.ts';
import { connectionTemplate, sendConnectionTemplate, sendText } from '../src/meta.ts';
import { ConnectionTest } from '../src/connection-test.ts';
import { connectionEvidence } from '../src/evidence.ts';
import { setupHandler } from '../src/setup.ts';
import { Receiver, validSignature } from '../src/webhook.ts';

const config: RuntimeConfig = {
  verifyToken: 'unit-test-only-verification',
  appSecret: 'a'.repeat(32),
  accessToken: 'unit-test-only-access',
  phoneNumberId: '10001', wabaId: '10002', graphVersion: 'v25.0',
  allowedSenders: ['10000000001'],
};

function envelope(id = 'test-message', sender = config.allowedSenders[0], type = 'text') {
  return {
    object: 'whatsapp_business_account', entry: [{ id: config.wabaId, changes: [{ field: 'messages', value: {
      metadata: { phone_number_id: config.phoneNumberId },
      messages: [{ id, from: sender, timestamp: String(Math.floor(Date.now() / 1000)), type, text: { body: 'Hi' } }],
    } }] }],
  };
}
function signature(body: string): string { return `sha256=${createHmac('sha256', config.appSecret).update(body).digest('hex')}`; }

async function fixture(t: TestContext) {
  const directory = mkdtempSync(join(process.env.KITCHEN_TEST_TMPDIR || tmpdir(), 'kitchen-webhook-'));
  const journal = new Journal(join(directory, 'messages.jsonl'));
  let current = { ...config };
  const sent: string[] = [];
  const receiver = new Receiver(journal, () => current, async (_configuration, _to, text) => {
    sent.push(text); return { status: 'accepted', messageId: 'outbound-test-id' };
  });
  const server = createServer((req, res) => { void receiver.handle(req, res); });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  t.after(async () => {
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    journal.close(); rmSync(directory, { recursive: true, force: true });
  });
  return { directory, journal, receiver, sent, base, setConfig: (value: RuntimeConfig) => { current = value; } };
}

test('signature is over exact raw bytes and cannot use verify token instead of app secret', () => {
  const body = '{"message":"hello"}';
  assert.equal(validSignature(Buffer.from(body), signature(body), config.appSecret), true);
  assert.equal(validSignature(Buffer.from(`${body} `), signature(body), config.appSecret), false);
  assert.equal(validSignature(Buffer.from(body), signature(body), config.verifyToken), false);
  assert.equal(validSignature(Buffer.from(body), 'sha256=short', config.appSecret), false);
});

test('challenge verification works and rejects incorrect token', async t => {
  const f = await fixture(t);
  const health = await fetch(`${f.base}/health`);
  assert.equal(health.status, 200); assert.equal((await health.json()).service, 'pimi');
  assert.equal(f.journal.events.length, 0); assert.equal(f.sent.length, 0);
  const response = await fetch(`${f.base}/webhook?hub.mode=subscribe&hub.verify_token=${config.verifyToken}&hub.challenge=12345`);
  assert.equal(response.status, 200); assert.equal(await response.text(), '12345');
  assert.equal((await fetch(`${f.base}/webhook?hub.mode=subscribe&hub.verify_token=wrong&hub.challenge=12345`)).status, 403);
});

test('unsigned input is not captured; missing app secret fails closed', async t => {
  const f = await fixture(t);
  const body = JSON.stringify(envelope());
  assert.equal((await fetch(`${f.base}/webhook`, { method: 'POST', body })).status, 401);
  assert.equal(f.journal.events.filter(event => event.kind === 'message_received').length, 0);
  assert.equal(f.journal.events.at(-1)?.reason, 'invalid_signature');
  f.setConfig({ ...config, appSecret: '' });
  assert.equal((await fetch(`${f.base}/webhook`, { method: 'POST', body, headers: { 'x-hub-signature-256': signature(body) } })).status, 503);
  assert.equal(f.journal.events.filter(event => event.kind === 'message_received').length, 0);
  assert.equal(f.journal.events.at(-1)?.reason, 'setup_incomplete');
});

test('a signed duplicate webhook produces one durable input and one fixed reply', async t => {
  const f = await fixture(t);
  const body = JSON.stringify(envelope());
  for (let i = 0; i < 2; i++) {
    const response = await fetch(`${f.base}/webhook`, { method: 'POST', body, headers: { 'x-hub-signature-256': signature(body) } });
    assert.equal(response.status, 200);
  }
  await f.receiver.drain();
  assert.equal(f.sent.length, 1);
  assert.equal(f.journal.events.filter(e => e.kind === 'message_received').length, 1);
  assert.equal(f.journal.events.filter(e => e.kind === 'reply_attempt').length, 1);
  assert.equal(f.journal.events.filter(e => e.kind === 'reply_result' && e.status === 'accepted').length, 1);
  const file = readFileSync(join(f.directory, 'messages.jsonl'), 'utf8');
  assert.ok(file.includes('Hi'));
  assert.ok(!file.includes(config.accessToken));
});

test('other senders and other WABA/phone identities cannot trigger replies', async t => {
  const f = await fixture(t);
  await f.receiver.ingest(envelope('outsider', '10000000099'));
  const otherPhone = envelope('other-phone');
  otherPhone.entry[0].changes[0].value.metadata.phone_number_id = '999';
  await f.receiver.ingest(otherPhone);
  const otherAccount = envelope('other-account');
  otherAccount.entry[0].id = '999'; await f.receiver.ingest(otherAccount);
  await f.receiver.drain();
  assert.equal(f.sent.length, 0); assert.equal(f.journal.events.length, 0);
});

test('status callbacks do not create a reply and duplicate statuses are deduplicated', async t => {
  const f = await fixture(t);
  const body = { object: 'whatsapp_business_account', entry: [{ id: config.wabaId, changes: [{ field: 'messages', value: {
    metadata: { phone_number_id: config.phoneNumberId }, statuses: [{ id: 'outbound-id', status: 'delivered', timestamp: '123' }],
  } }] }] };
  await f.receiver.ingest(body); await f.receiver.ingest(body); await f.receiver.drain();
  assert.equal(f.sent.length, 0); assert.equal(f.journal.events.length, 1);
});

test('restart recovers persisted unsent input but never resends an uncertain attempted send', async t => {
  const f = await fixture(t);
  await f.receiver.ingest(envelope('pending'));
  await f.receiver.ingest(envelope('uncertain'));
  f.journal.append({ kind: 'reply_attempt', key: `${config.phoneNumberId}:uncertain`, text: 'already attempted' });
  const recovered = new Journal(join(f.directory, 'messages.jsonl'));
  const sent: string[] = [];
  const worker = new Receiver(recovered, () => config, async (_c, to) => { sent.push(to); return { status: 'accepted' }; });
  await worker.drain();
  assert.equal(sent.length, 1);
  assert.equal(recovered.pending().length, 0);
  recovered.close();
});

test('old messages and non-text media are captured but not sent as successful text processing', async t => {
  const f = await fixture(t);
  const old = envelope('old'); old.entry[0].changes[0].value.messages[0].timestamp = '1';
  await f.receiver.ingest(old); await f.receiver.ingest(envelope('voice', config.allowedSenders[0], 'audio'));
  await f.receiver.drain();
  assert.equal(f.sent.length, 0);
  assert.equal(f.journal.events.filter(e => e.kind === 'message_received').length, 2);
  assert.equal(f.journal.events.filter(e => e.kind === 'reply_skipped').length, 2);
});

test('transport records provider acceptance, rejection, and ambiguous failures distinctly', async () => {
  const accepted = await sendText(config, '10000000001', 'Hi', async (_url, options) => {
    assert.equal((options?.headers as Record<string, string>).Authorization, `Bearer ${config.accessToken}`);
    assert.equal(JSON.parse(options?.body as string).text.body, 'Hi');
    return new Response(JSON.stringify({ messages: [{ id: 'out' }] }), { status: 200 });
  });
  assert.equal(accepted.status, 'accepted');
  assert.equal((await sendText(config, '10000000001', 'Hi', async () => new Response(JSON.stringify({ error: { code: 190 } }), { status: 401 }))).status, 'failed');
  assert.equal((await sendText(config, '10000000001', 'Hi', async () => { throw new Error('timeout'); })).status, 'unknown');
  assert.equal((await sendText(config, '10000000001', 'Hi', async () => new Response('{}', { status: 200 }))).status, 'unknown');
});

test('local setup rejects rebinding/cross-origin writes and never renders saved API credentials', async t => {
  const f = await fixture(t);
  const settings = new Settings(f.directory, { WHATSAPP_ACCESS_TOKEN: config.accessToken, WHATSAPP_ALLOWED_SENDERS: config.allowedSenders[0] });
  settings.update({ appSecret: config.appSecret });
  const server = createServer();
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  const base = `http://127.0.0.1:${port}`;
  const handler = setupHandler(settings, f.journal, port);
  server.on('request', (req, res) => { void handler(req, res); });
  t.after(() => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())));
  const page = await (await fetch(base)).text();
  assert.ok(!page.includes(config.appSecret)); assert.ok(!page.includes(config.accessToken));
  const csrf = page.match(/name="csrf" value="([^"]+)"/)![1];
  const body = new URLSearchParams({ csrf, phone: config.allowedSenders[0], appSecret: 'b'.repeat(32) });
  // fetch normalizes Host; a raw HTTP request is required to exercise rebinding protection.
  const wrongHostStatus = await new Promise<number | undefined>((resolve, reject) => {
    const request = httpRequest(base, { headers: { Host: 'evil.example' } }, response => {
      response.resume(); resolve(response.statusCode);
    });
    request.on('error', reject); request.end();
  });
  assert.equal(wrongHostStatus, 403);
  assert.equal((await fetch(base, { method: 'POST', headers: { Origin: 'http://evil.example' }, body })).status, 403);
  assert.equal((await fetch(base, { method: 'POST', headers: { Origin: 'null' }, body })).status, 403);
  assert.equal((await fetch(base, { method: 'POST', body })).status, 403);
  assert.equal((await fetch(base, { method: 'POST', headers: { Origin: base }, body: new URLSearchParams({ phone: config.allowedSenders[0] }) })).status, 403);
  const response = await fetch(base, { method: 'POST', headers: { Origin: base }, body, redirect: 'manual' });
  assert.equal(response.status, 303); assert.equal(settings.config().appSecret, 'b'.repeat(32));
  assert.equal(response.headers.get('location'), '/?saved=1');
  const confirmation = await (await fetch(`${base}/?saved=1`)).text();
  assert.ok(confirmation.includes('WhatsApp settings saved.'));
  assert.ok(confirmation.includes('does not register the webhook automatically'));
  assert.ok(!confirmation.includes('b'.repeat(32)));
});

test('an incomplete journal fails explicitly rather than silently losing captured evidence', async t => {
  const f = await fixture(t);
  const damaged = join(f.directory, 'damaged.jsonl');
  writeFileSync(damaged, '{"kind":"message_received"');
  assert.throws(() => new Journal(damaged), /Incomplete journal/);
});

test('service initiation uses a template without assuming an open text service window', async () => {
  const result = await sendConnectionTemplate(config, config.allowedSenders[0], async (_url, options) => {
    const body = JSON.parse(options?.body as string);
    assert.deepEqual(body, { messaging_product: 'whatsapp', to: config.allowedSenders[0], type: 'template', template: connectionTemplate });
    return new Response(JSON.stringify({ messages: [{ id: 'sample-outbound-id' }] }), { status: 200 });
  });
  assert.equal(result.status, 'accepted');
});

test('initiated message, incoming reply, acknowledgement, and delivery survive together without resending', async t => {
  const f = await fixture(t);
  let sends = 0;
  const connection = new ConnectionTest(f.journal, () => config, async (_config, recipient) => {
    assert.equal(recipient, config.allowedSenders[0]);
    assert.equal(f.journal.events.filter(event => event.kind === 'outbound_test_attempt').length, 1);
    sends++; return { status: 'accepted', messageId: 'sample-outbound-id' };
  });
  const id = randomUUID();
  assert.equal((await connection.send(id)).status, 'accepted');
  assert.equal((await connection.send(id)).repeated, true);
  assert.equal((await connection.send(randomUUID())).repeated, true);
  await f.receiver.ingest(envelope('reply-to-sample'));
  await f.receiver.ingest(envelope('reply-to-sample'));
  await f.receiver.drain();
  await f.receiver.ingest({ object: 'whatsapp_business_account', entry: [{ id: config.wabaId, changes: [{ field: 'messages', value: {
    metadata: { phone_number_id: config.phoneNumberId }, statuses: [{ id: 'sample-outbound-id', status: 'delivered', timestamp: '123' }],
  } }] }] });
  const recovered = new Journal(join(f.directory, 'messages.jsonl'));
  try {
    const restarted = new ConnectionTest(recovered, () => config, async () => { sends++; return { status: 'accepted' }; });
    assert.equal((await restarted.send(randomUUID())).repeated, true);
    assert.equal(sends, 1);
    assert.equal(f.sent.length, 1);
    for (const kind of ['outbound_test_attempt', 'outbound_test_result', 'message_received', 'reply_attempt', 'reply_result', 'message_status']) {
      assert.equal(recovered.events.filter(event => event.kind === kind).length, 1);
    }
    assert.deepEqual(recovered.events.find(event => event.kind === 'outbound_test_attempt')?.template, connectionTemplate);
    assert.ok(!readFileSync(join(f.directory, 'messages.jsonl'), 'utf8').includes(config.accessToken));
  } finally { recovered.close(); }
});

test('definite test-send failures require a new explicit form; stale forms and uncertain sends never resend', async t => {
  const f = await fixture(t);
  let sends = 0;
  const connection = new ConnectionTest(f.journal, () => config, async () => {
    sends++; return { status: sends <= 2 ? 'failed' : 'unknown' };
  });
  const first = randomUUID();
  assert.equal((await connection.send(first)).status, 'failed');
  assert.equal((await connection.send(first)).repeated, true);
  assert.equal((await connection.send(randomUUID())).status, 'failed');
  assert.equal((await connection.send(first)).repeated, true);
  assert.equal(sends, 2);
  assert.equal((await connection.send(randomUUID())).status, 'unknown');
  assert.equal((await connection.send(randomUUID())).repeated, true);
  assert.equal(sends, 3);
});

test('a concurrent or interrupted initiation cannot be sent twice', async t => {
  const f = await fixture(t);
  let finish!: () => void;
  const ready = new Promise<void>(resolve => { finish = resolve; });
  let sends = 0;
  const connection = new ConnectionTest(f.journal, () => config, async () => {
    sends++; await ready; throw new Error('provider timeout');
  });
  const sending = connection.send(randomUUID());
  assert.equal((await connection.send(randomUUID())).status, 'pending');
  const restarted = new ConnectionTest(f.journal, () => config, async () => { sends++; return { status: 'accepted' }; });
  assert.equal((await restarted.send(randomUUID())).status, 'pending');
  finish();
  assert.equal((await sending).status, 'unknown');
  assert.equal(sends, 1);
});

test('local initiation requires same-origin CSRF and cannot override the configured owner', async t => {
  const f = await fixture(t);
  const settings = new Settings(f.directory, {});
  const recipients: string[] = [];
  const connection = new ConnectionTest(f.journal, () => config, async (_config, recipient) => {
    recipients.push(recipient); return { status: 'accepted', messageId: 'sample-outbound-id' };
  });
  const server = createServer();
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  const base = `http://127.0.0.1:${port}`;
  const handler = setupHandler(settings, f.journal, port, connection);
  server.on('request', (req, res) => { void handler(req, res); });
  t.after(() => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())));
  const page = await (await fetch(base)).text();
  const csrf = page.match(/name="csrf" value="([^"]+)"/)![1];
  const operationId = page.match(/name="operationId" value="([^"]+)"/)![1];
  const body = new URLSearchParams({ csrf, operationId, action: 'send_test', phone: '10000000099' });
  assert.equal((await fetch(base, { method: 'POST', body })).status, 403);
  assert.equal((await fetch(base, { method: 'POST', body, headers: { Origin: 'http://evil.example' } })).status, 403);
  const missingCsrf = new URLSearchParams({ operationId, action: 'send_test' });
  assert.equal((await fetch(base, { method: 'POST', body: missingCsrf, headers: { Origin: base } })).status, 403);
  assert.equal(recipients.length, 0);
  const response = await fetch(base, { method: 'POST', body, headers: { Origin: base }, redirect: 'manual' });
  assert.equal(response.status, 303);
  assert.equal(response.headers.get('location'), '/?test=accepted');
  assert.deepEqual(recipients, config.allowedSenders);
  await fetch(base, { method: 'POST', body, headers: { Origin: base }, redirect: 'manual' });
  assert.equal(recipients.length, 1);
  const confirmation = await (await fetch(`${base}/?test=accepted`)).text();
  assert.ok(confirmation.includes('Acceptance alone is not delivery'));
});

test('callback diagnostics distinguish rejection, ignored scope, and duplicate input without copying rejected content', async t => {
  const f = await fixture(t);
  const rejectedText = 'private-rejected-message';
  await fetch(`${f.base}/webhook`, { method: 'POST', body: rejectedText });
  const outsider = JSON.stringify(envelope('outsider', '10000000099'));
  await fetch(`${f.base}/webhook`, { method: 'POST', body: outsider, headers: { 'x-hub-signature-256': signature(outsider) } });
  const body = JSON.stringify(envelope());
  for (let i = 0; i < 2; i++) await fetch(`${f.base}/webhook`, { method: 'POST', body, headers: { 'x-hub-signature-256': signature(body) } });
  await f.receiver.drain();
  const events = connectionEvidence(f.journal.events).events;
  assert.ok(events.some(row => row.outcome === 'rejected' && row.reason === 'invalid_signature' && row.httpStatus === 401));
  assert.ok(events.some(row => row.outcome === 'ignored' && row.counts?.ignored === 1));
  assert.ok(events.some(row => row.counts?.messagesSaved === 1));
  assert.ok(events.some(row => row.counts?.duplicates === 1 && row.counts.messagesSaved === 0));
  const saved = readFileSync(join(f.directory, 'messages.jsonl'), 'utf8');
  assert.ok(!saved.includes(rejectedText));
  assert.ok(!saved.includes('10000000099'));
});

test('safe evidence links late-arriving send results to delivery and retains references after restart', async t => {
  const f = await fixture(t);
  const privateKey = 'operation-containing-private-provider-id';
  f.journal.append({ kind: 'outbound_test_attempt', key: privateKey, attempt: 1, recipient: config.allowedSenders[0], template: connectionTemplate });
  f.journal.append({ kind: 'message_status', key: 'private-status-id', status: {
    id: 'private-outbound-provider-id', status: 'failed', timestamp: '1750000000', errors: [{ code: 131047, message: 'private provider error content' }],
  } });
  f.journal.append({ kind: 'outbound_test_result', key: privateKey, status: 'accepted', messageId: 'private-outbound-provider-id', httpStatus: 200, durationMs: 20 });
  f.journal.append({ kind: 'message_received', key: 'private-inbound-id', message: {
    from: config.allowedSenders[0], text: { body: 'private original conversation' }, context: { id: 'private-outbound-provider-id' },
  } });
  f.journal.append({ kind: 'reply_result', key: 'private-inbound-id', status: 'unknown', reason: 'timeout', durationMs: 15000 });
  const projected = connectionEvidence(f.journal.events);
  assert.equal(projected.events[0].reference, projected.events[1].reference);
  assert.equal(projected.events[0].reference, projected.events[2].reference);
  assert.equal(projected.events[3].relatedReference, projected.events[0].reference);
  assert.equal(projected.events[3].reference, projected.events[4].reference);
  assert.equal(projected.events[1].outcome, 'failed');
  assert.equal(projected.events[1].errorCode, 131047);
  assert.equal(projected.events[2].outcome, 'accepted');
  assert.ok(projected.events[1].providerAt);
  for (const sensitive of [privateKey, 'private-outbound-provider-id', 'private-inbound-id', 'private provider error content',
    'private original conversation', config.allowedSenders[0], config.accessToken, config.appSecret]) {
    assert.ok(!JSON.stringify(projected).includes(sensitive));
  }
  const recovered = new Journal(join(f.directory, 'messages.jsonl'));
  try { assert.deepEqual(connectionEvidence(recovered.events), projected); } finally { recovered.close(); }
});

test('evidence endpoint is read-only and local, and never exposes conversation or config', async t => {
  const f = await fixture(t);
  await f.receiver.ingest(envelope());
  const settings = new Settings(f.directory, { WHATSAPP_ACCESS_TOKEN: config.accessToken });
  settings.update({ appSecret: config.appSecret });
  const server = createServer();
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  const base = `http://127.0.0.1:${port}`;
  const handler = setupHandler(settings, f.journal, port);
  server.on('request', (req, res) => { void handler(req, res); });
  t.after(() => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())));
  const response = await fetch(`${base}/evidence`);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const text = await response.text();
  assert.equal(JSON.parse(text).events[0].step, 'incoming_message');
  for (const sensitive of [config.accessToken, config.appSecret, config.allowedSenders[0], 'test-message']) assert.ok(!text.includes(sensitive));
  assert.equal((await fetch(`${base}/evidence`, { method: 'POST' })).status, 405);
  assert.equal((await fetch(`${f.base}/evidence`)).status, 404);
  const wrongHostStatus = await new Promise<number | undefined>((resolve, reject) => {
    const request = httpRequest(`${base}/evidence`, { headers: { Host: 'evil.example' } }, response => { response.resume(); resolve(response.statusCode); });
    request.on('error', reject); request.end();
  });
  assert.equal(wrongHostStatus, 403);
});

test('send diagnostics preserve provider subcodes, timing, and uncertainty without copying error messages', async () => {
  const result = await sendText(config, config.allowedSenders[0], 'Hi', async () => new Response(JSON.stringify({
    error: { code: 190, error_subcode: 463, message: 'private error details' },
  }), { status: 401 }));
  assert.equal(result.status, 'failed'); assert.equal(result.httpStatus, 401);
  assert.equal(result.errorCode, 190); assert.equal(result.errorSubcode, 463);
  assert.equal(result.reason, 'provider_error'); assert.ok(result.durationMs! >= 0);
  assert.ok(!JSON.stringify(result).includes('private error details'));
  const timeout = await sendText(config, config.allowedSenders[0], 'Hi', async () => { throw new DOMException('timed out', 'TimeoutError'); });
  assert.equal(timeout.status, 'unknown'); assert.equal(timeout.reason, 'timeout');
  const malformed = await sendText(config, config.allowedSenders[0], 'Hi', async () => new Response('not-json', { status: 200 }));
  assert.equal(malformed.status, 'unknown'); assert.equal(malformed.httpStatus, 200); assert.equal(malformed.reason, 'invalid_response');
});
