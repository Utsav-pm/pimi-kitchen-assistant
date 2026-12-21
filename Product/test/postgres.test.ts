import assert from 'node:assert/strict';
import { randomUUID, createHmac } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { loadEnvironment, privateDirectory, Settings } from '../src/config.ts';
import type { RuntimeConfig } from '../src/config.ts';
import { adminClient, databaseRole } from '../src/local-database.ts';
import { databaseClient, migrateDatabase, PostgresStore, readDatabaseEvents } from '../src/postgres.ts';
import type { JournalEvent } from '../src/journal.ts';
import { Receiver } from '../src/webhook.ts';
import { ConnectionTest } from '../src/connection-test.ts';
import { connectionEvidence } from '../src/evidence.ts';
import { AzureReply, buildModelRequest, promptVersion, unavailableReply } from '../src/ai-reply.ts';
import type { AzureConfig } from '../src/config.ts';
import { conversationText } from '../src/ai-reply.ts';
import { VoiceReply } from '../src/voice-reply.ts';
import { ParticipantRoles } from '../src/participants.ts';
import { CookCheckins } from '../src/checkins.ts';
import { Kitchen } from '../src/kitchen.ts';
import { KitchenDelivery } from '../src/kitchen-delivery.ts';
import { defaultRules, household, initialHousehold, commitHouse } from '../src/households.ts';
import type { Meal, Cycle, Fact, StockCheck, Shopping, Recipe, Choice } from '../src/households.ts';
import { Inventory } from '../src/inventory.ts';
import type { Intent } from '../src/kitchen-intent.ts';
import { VoiceError } from '../src/media.ts';
import { loadReviewData } from '../src/review-data.ts';
import { projectReview,reviewFilters } from '../src/review.ts';

const options = { skip: process.env.KITCHEN_PG_TEST !== '1' };

test('paged event loading retains complete cold traces, sequence gaps and immutable persisted requests',options,async t=>{
  const f=await fixture(t),store=await f.open();
  const request={model:'fixture',instructions:'Synthetic bounded instructions. '.repeat(3000),input:[{role:'user',content:'पिमी — preserve source text'}]};
  const original=structuredClone(request);
  await store.append({kind:'model_attempt',key:'cache-run',purpose:'fixture',endpoint:'https://fixture.openai.azure.com/openai/v1/',deployment:'fixture',promptVersion:'fixture',request,attempt:1});
  request.instructions='caller changed its request after persistence';
  assert.deepEqual(store.events[0].request,original);
  const output=[{type:'message',text:'Synthetic response. '.repeat(1000)}];
  await store.append({kind:'model_result',key:'cache-run',status:'completed',response:{output},output,agentOutput:output,outputText:'Fixture response'});
  for(let i=0;i<450;i++)await store.append({kind:'fixture_diagnostic',key:`diagnostic-${i}`,sequence:i});
  await store.append({kind:'fixture_diagnostic',key:'diagnostic-0',sequence:0});
  assert.equal(store.events.length,452);const keys=store.events.map(e=>e.key);
  const footprint=store.cacheFootprint();assert.ok(footprint.fields>=3);assert.ok(footprint.bufferBytes<footprint.jsonBytes);
  assert.deepEqual((await f.reader.query("SELECT payload->'request' AS request FROM capture_events WHERE event_key='cache-run' AND kind='model_attempt'")).rows[0].request,original);
  await store.close();const reopened=await f.open();
  assert.deepEqual(reopened.events.map(e=>e.key),keys);assert.deepEqual(reopened.events[0].request,original);
  assert.deepEqual(reopened.events[1].agentOutput,output);assert.equal(reopened.events[1].outputText,'Fixture response');
  assert.deepEqual(structuredClone(reopened.events),await readDatabaseEvents(f.connection));
});

test('recipe and choice projections preserve sources through restart and interactive sends retain their type',options,async t=>{
  const f=await fixture(t);const store=await f.open();const cook='10000000002';
  const roles=new ParticipantRoles(store,()=>config,()=>Math.floor(Date.now()/1000)*1000);await roles.initialize();await roles.bindCook(cook,true);
  const azure:AzureConfig={apiKey:'fixture',endpoint:'https://fixture.openai.azure.com/openai/v1/',deployment:'fixture',enabled:true};
  let interpretation:Intent={scope:'allowed',intent:'request',cycleId:'',categories:['dinner'],date:'',dateEvidence:'',evidence:'dinner',selections:[],skips:[],ingredientsMode:'none',complete:false,items:[],facts:[],restocks:[]};
  const kitchen=new Kitchen(store,roles,()=>azure,async()=>({status:'completed',outputText:JSON.stringify(interpretation)}));
  const meals:Meal[]=[{id:'D01',kind:'meal',version:1,status:'enabled',name:'Paneer roti',category:'dinner',evidence:'fixture'}];
  await kitchen.initialize(initialHousehold,defaultRules,meals);
  const receive=async(from:string,id:string,text:string)=>{const message={from,id,text:{body:text},type:'text',timestamp:String(Math.floor(Date.now()/1000))};
    return store.append({kind:'message_received',key:`10001:${id}`,phoneNumberId:config.phoneNumberId,...roles.stamp(message),message});};
  await receive(config.allowedSenders[0],'open','open');const request=await receive(cook,'ask','dinner');await kitchen.handle(request,'dinner');
  const delivery=new KitchenDelivery(store,roles,{prepareNotice:async()=>({mediaId:'fixture',artifactId:'fixture'})},async()=>({status:'accepted',messageId:'fixture-menu'}));await delivery.drain();
  const choices=household(store.events)!.records.filter((r):r is Choice=>r.kind==='choice');assert.equal(choices.length,1);
  const cycle=household(store.events)!.records.find(r=>r.kind==='cycle') as Cycle;
  interpretation={...interpretation,intent:'update',cycleId:cycle.id,evidence:'D01 paneer',selections:[{category:'dinner',mealId:'D01',evidence:'D01'}],
    ingredientsMode:'replace',complete:true,items:[{label:'paneer',speech:'पनीर',quantity:'',evidence:'paneer'}]};
  const update=await receive(config.allowedSenders[0],'ingredients','D01 paneer');await kitchen.handle(update,'D01 paneer');
  const recipe=household(store.events)!.records.find(r=>r.kind==='recipe') as Recipe;assert.ok(recipe);assert.equal(recipe.items[0].sourceKey,update.key);
  assert.equal((await f.reader.query("SELECT count(*)::int n FROM kitchen_records WHERE kind IN ('recipe','choice')")).rows[0].n,2);
  assert.equal((await f.reader.query("SELECT message_type FROM messages WHERE direction='out'")).rows[0].message_type,'interactive');
  const baseline=structuredClone(household(store.events));await store.close();const reopened=await f.open();assert.deepEqual(household(reopened.events),baseline);
  const view=projectReview(await loadReviewData(f.connection,initialHousehold),reviewFilters(new URLSearchParams('limit=200')));
  assert.ok(view.records.some(r=>r.kind==='recipe' && r.items.length===1));assert.ok(view.records.some(r=>r.kind==='choice'));
});
const config: RuntimeConfig = { verifyToken: 'test-verify', appSecret: 'a'.repeat(32), accessToken: 'test-access',
  phoneNumberId: '10001', wabaId: '10002', graphVersion: 'v25.0', allowedSenders: ['10000000001'] };
function envelope(id: string) {
  return { object: 'whatsapp_business_account', entry: [{ id: config.wabaId, changes: [{ field: 'messages', value: {
    metadata: { phone_number_id: config.phoneNumberId }, messages: [{ id, from: config.allowedSenders[0],
      timestamp: String(Math.floor(Date.now() / 1000)), type: 'text', text: { body: 'Fixture message' } }],
  } }] }] };
}
async function fixture(t: TestContext) {
  loadEnvironment();
  const settings = new Settings(privateDirectory());
  const admin = adminClient();
  await admin.connect();
  const name = `kitchen_test_${randomUUID().replaceAll('-', '')}`;
  await admin.query(`CREATE DATABASE ${name} OWNER ${databaseRole}`);
  const url = new URL(settings.databaseUrl()); url.pathname = `/${name}`;
  const connection = url.toString();
  const stores: PostgresStore[] = [];
  const reader = databaseClient(connection);
  await reader.connect();
  t.after(async () => {
    for (const store of stores) await store.close().catch(() => {});
    await reader.end();
    await admin.query(`DROP DATABASE ${name} WITH (FORCE)`); await admin.end();
  });
  await migrateDatabase(connection);
  async function open() { const store = await PostgresStore.open(connection); stores.push(store); return store; }
  return { connection, reader, admin, name, open };
}

test('PostgreSQL import is exact, repeatable, prefix-checked, and resolves delivery before send results', options, async t => {
  const f = await fixture(t);
  const store = await f.open();
  const at = new Date().toISOString();
  const rows: JournalEvent[] = [
    { kind: 'service_started', at },
    { kind: 'outbound_test_attempt', key: 'sample', at, recipient: config.allowedSenders[0], phoneNumberId: config.phoneNumberId,
      template: { name: 'hello_world', language: { code: 'en_US' } }, attempt: 1 },
    { kind: 'message_status', key: `${config.phoneNumberId}:sample-out:delivered:1`, at,
      status: { id: 'sample-out', status: 'delivered', timestamp: '1' } },
    { kind: 'outbound_test_result', key: 'sample', at, status: 'accepted', messageId: 'sample-out', httpStatus: 200 },
    { kind: 'message_received', key: `${config.phoneNumberId}:reply`, at, phoneNumberId: config.phoneNumberId,
      message: { id: 'reply', from: config.allowedSenders[0], type: 'text', timestamp: '1', text: { body: 'Saved original' } } },
    { kind: 'reply_attempt', key: `${config.phoneNumberId}:reply`, at, recipient: config.allowedSenders[0], text: 'Saved acknowledgement' },
    { kind: 'reply_result', key: `${config.phoneNumberId}:reply`, at, status: 'unknown', reason: 'timeout' },
  ];
  assert.deepEqual(await store.importJournal(rows), { imported: 7, total: 7 });
  assert.deepEqual(store.events, rows);
  assert.deepEqual(await store.importJournal(rows), { imported: 0, total: 7 });
  assert.deepEqual(await readDatabaseEvents(f.connection), rows);
  const messages = await f.reader.query('SELECT original_text FROM messages WHERE original_text IS NOT NULL ORDER BY original_text');
  assert.deepEqual(messages.rows.map(row => row.original_text), ['Saved acknowledgement', 'Saved original']);
  const statuses = await f.reader.query('SELECT message_id,event_type FROM message_events');
  assert.deepEqual(statuses.rows, [{ message_id: 'out:sample', event_type: 'delivered' }]);
  await assert.rejects(store.importJournal([{ ...rows[0], kind: 'changed' }, ...rows.slice(1)]));
  assert.equal((await f.reader.query('SELECT count(*)::int AS n FROM capture_events')).rows[0].n, 7);
  const extra = { kind: 'service_stopped', at };
  assert.deepEqual(await store.importJournal([...rows, extra]), { imported: 1, total: 8 });
});

test('failed projections roll back raw capture too, and later valid writes still work', options, async t => {
  const f = await fixture(t);
  const store = await f.open();
  await assert.rejects(store.append({ kind: 'reply_result', key: 'no-attempt', status: 'accepted' }));
  assert.equal((await f.reader.query('SELECT count(*)::int AS n FROM capture_events')).rows[0].n, 0);
  assert.equal(store.events.length, 0);
  await store.append({ kind: 'service_started' });
  assert.equal((await f.reader.query('SELECT count(*)::int AS n FROM capture_events')).rows[0].n, 1);
});

test('concurrent PostgreSQL callbacks commit once and record an attempt before the mocked provider send', options, async t => {
  const f = await fixture(t);
  const store = await f.open();
  let sends = 0;
  const receiver = new Receiver(store, () => config, async () => {
    const operations = await f.reader.query('SELECT status FROM outbound_operations');
    assert.deepEqual(operations.rows, [{ status: 'attempted' }]);
    sends++; return { status: 'accepted', messageId: 'ack-id' };
  });
  await Promise.all([receiver.ingest(envelope('same')), receiver.ingest(envelope('same'))]);
  await Promise.all([receiver.drain(), receiver.drain()]);
  assert.equal(sends, 1);
  assert.equal((await f.reader.query('SELECT count(*)::int AS n FROM messages')).rows[0].n, 2);
  assert.equal((await f.reader.query('SELECT status FROM outbound_operations')).rows[0].status, 'accepted');
  const before = connectionEvidence(store.events);
  await store.close();
  const reopened = await f.open();
  assert.deepEqual(connectionEvidence(reopened.events), before);
  const restarted = new Receiver(reopened, () => config, async () => { sends++; return { status: 'accepted' }; });
  await restarted.drain(); assert.equal(sends, 1);
});

test('database owns one writer; recovery processes unsent input and never replays uncertain attempts', options, async t => {
  const f = await fixture(t);
  const store = await f.open();
  await assert.rejects(PostgresStore.open(f.connection));
  const receiver = new Receiver(store, () => config);
  await receiver.ingest(envelope('pending'));
  await receiver.ingest(envelope('uncertain'));
  await store.append({ kind: 'reply_attempt', key: `${config.phoneNumberId}:uncertain`, recipient: config.allowedSenders[0], text: 'Already attempted' });
  await store.close();
  const restarted = await f.open();
  let sends = 0;
  const worker = new Receiver(restarted, () => config, async () => { sends++; return { status: 'accepted', messageId: 'recovered-ack' }; });
  await worker.drain(); assert.equal(sends, 1); assert.equal(restarted.pending().length, 0);
  assert.equal((await f.reader.query("SELECT count(*)::int AS n FROM outbound_operations WHERE status='attempted'")).rows[0].n, 1);
});

test('database-backed sample send suppresses concurrent and restarted attempts', options, async t => {
  const f = await fixture(t);
  const store = await f.open();
  let sends = 0;
  const sender = async () => { sends++; return { status: 'accepted' as const, messageId: 'sample-id' }; };
  const connection = new ConnectionTest(store, () => config, sender);
  await Promise.all([connection.send(randomUUID()), connection.send(randomUUID())]);
  assert.equal(sends, 1);
  await store.close(); const restarted = await f.open();
  await new ConnectionTest(restarted, () => config, sender).send(randomUUID());
  assert.equal(sends, 1);
});

test('unpersistable webhook returns failure without a provider send', options, async t => {
  const f = await fixture(t);
  const store = await f.open();
  let sends = 0;
  const receiver = new Receiver(store, () => config, async () => { sends++; return { status: 'accepted' }; });
  const server = createServer((req, res) => { void receiver.handle(req, res); });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const payload = envelope('invalid');
  // Missing required type passes the envelope/auth checks but must fail database persistence.
  delete (payload.entry[0].changes[0].value.messages[0] as { type?: string }).type;
  const body = JSON.stringify(payload);
  const signature = createHmac('sha256', config.appSecret).update(body).digest('hex');
  const response = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/webhook`,
    { method: 'POST', body, headers: { 'x-hub-signature-256': `sha256=${signature}` } });
  assert.equal(response.status, 500); assert.equal(sends, 0);
  assert.equal((await f.reader.query('SELECT count(*)::int AS n FROM messages')).rows[0].n, 0);
  assert.ok(store.events.some(event => event.reason === 'persistence_failed'));
});

test('application credentials are restricted and a lost connection fails closed', options, async t => {
  const f = await fixture(t);
  const store = await f.open();
  const roles = await f.reader.query('SELECT rolsuper,rolcreatedb,rolcreaterole FROM pg_roles WHERE rolname=current_user');
  assert.deepEqual(roles.rows[0], { rolsuper: false, rolcreatedb: false, rolcreaterole: false });
  const peers = await f.admin.query(`SELECT pid FROM pg_stat_activity WHERE datname=$1 AND application_name='kitchen-assistant' AND pid<>$2`,
    [f.name, (await f.reader.query('SELECT pg_backend_pid() AS pid')).rows[0].pid]);
  assert.equal(peers.rowCount, 1);
  await f.admin.query('SELECT pg_terminate_backend($1)', [peers.rows[0].pid]);
  assert.equal(await store.healthy(), false);
  await assert.rejects(store.append({ kind: 'service_started' }));
});

test('model request/result/usage and outgoing association commit in PostgreSQL without storing the API key', options, async t => {
  const f = await fixture(t);
  const store = await f.open();
  const azure: AzureConfig = { endpoint: 'https://unit-test.openai.azure.com/openai/v1/', deployment: 'gpt-5.6-luna', apiKey: 'private-azure-test-key', enabled: true };
  let modelCalls = 0, sends = 0;
  const ai = new AzureReply(store, () => azure, async () => {
    modelCalls++;
    const before = await f.reader.query('SELECT status,request_payload FROM model_runs');
    assert.equal(before.rows[0].status, 'attempted'); assert.equal(before.rows[0].request_payload.store, false);
    return { status: 'completed', outputText: 'Saved model answer', model: 'gpt-5.6-luna-2026-07-09', responseId: 'response-fixture',
      usage: { inputTokens: 40, outputTokens: 8, totalTokens: 48, cachedInputTokens: 0, reasoningTokens: 0 }, durationMs: 7, httpStatus: 200,
      response: { status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: 'Saved model answer' }] }] } };
  });
  const receiver = new Receiver(store, () => config, async (_config, _to, text) => {
    sends++; assert.equal(text, 'Saved model answer');
    const completed = await f.reader.query('SELECT status FROM model_runs'); assert.equal(completed.rows[0].status, 'completed');
    return { status: 'accepted', messageId: 'ai-ack' };
  }, event => ai.reply(event));
  await receiver.ingest(envelope('ai-input')); await receiver.drain();
  const result = (await f.reader.query('SELECT * FROM model_runs')).rows[0];
  assert.equal(result.prompt_version, promptVersion); assert.equal(result.output_text, 'Saved model answer');
  assert.equal(Number(result.total_tokens), 48); assert.equal(result.estimated_cost_usd, null);
  assert.equal((await f.reader.query('SELECT model_run_key FROM outbound_operations')).rows[0].model_run_key, result.run_key);
  assert.ok(!JSON.stringify(await readDatabaseEvents(f.connection)).includes(azure.apiKey));
  assert.ok(!JSON.stringify(connectionEvidence(store.events)).includes('Saved model answer'));
  await store.close(); const restarted = await f.open();
  const after = new AzureReply(restarted, () => azure, async () => { modelCalls++; return { status: 'failed' }; });
  await new Receiver(restarted, () => config, async () => { sends++; return { status: 'accepted' }; }, event => after.reply(event)).drain();
  assert.equal(modelCalls, 1); assert.equal(sends, 1);
});

test('PostgreSQL recovery delivers a saved model answer and falls back on an interrupted generation without calling Azure', options, async t => {
  const f = await fixture(t);
  const store = await f.open();
  const azure: AzureConfig = { endpoint: 'https://unit-test.openai.azure.com/openai/v1/', deployment: 'gpt-5.6-luna', apiKey: 'private-key', enabled: true };
  const ingest = new Receiver(store, () => config);
  await ingest.ingest(envelope('complete-before-send')); await ingest.ingest(envelope('interrupted-model'));
  for (const received of store.events.filter(event => event.kind === 'message_received')) {
    await store.append({ kind: 'model_attempt', key: received.key, sourceMessageId: `in:${received.key}`, purpose: 'owner_reply',
      endpoint: azure.endpoint, deployment: azure.deployment, promptVersion, request: buildModelRequest(azure, store.events, received), attempt: 1 });
  }
  await store.append({ kind: 'model_result', key: `${config.phoneNumberId}:complete-before-send`, status: 'completed', outputText: 'Preserved reply' });
  await store.close(); const recovered = await f.open();
  let calls = 0; const sent: string[] = [];
  const ai = new AzureReply(recovered, () => azure, async () => { calls++; return { status: 'failed' }; });
  await new Receiver(recovered, () => config, async (_config, _to, text) => { sent.push(text); return { status: 'accepted', messageId: `out-${sent.length}` }; }, event => ai.reply(event)).drain();
  assert.equal(calls, 0); assert.deepEqual(sent, ['Preserved reply', unavailableReply]);
  const unknown = await f.reader.query("SELECT failure_reason FROM model_runs WHERE status='unknown'");
  assert.equal(unknown.rows[0].failure_reason, 'azure_interrupted');
});

test('voice artifacts and partial text/audio sends retain their original source and recover independently', options, async t => {
  const f = await fixture(t); const store = await f.open();
  const payload = envelope('voice-input');
  const message = payload.entry[0].changes[0].value.messages[0]; message.type = 'audio';
  delete (message as { text?: unknown }).text; Object.assign(message, { audio: { id: 'incoming-media' } });
  await new Receiver(store, () => config).ingest(payload);
  const key = `${config.phoneNumberId}:voice-input`;
  const file = { storageKey: `${'a'.repeat(64)}.ogg`, sha256: 'a'.repeat(64), sizeBytes: 20, mimeType: 'audio/ogg', durationSeconds: 2 };
  await store.append({ kind: 'artifact_saved', key: `${key}:transcript`, sourceKey: key, sourceMessageId: `in:${key}`, artifactKind: 'transcript', version: 1, text: 'प्याज़ हैं' });
  await store.append({ kind: 'artifact_saved', key: `${key}:outgoing_audio`, sourceKey: key, sourceMessageId: `in:${key}`, artifactKind: 'outgoing_audio', version: 1, file });
  await store.append({ kind: 'reply_plan', key, voiceId: 'test-voice' });
  const reply = { text: 'Onions are present.', origin: 'fixed' as const, audioMediaId: 'uploaded-media', audioArtifactId: `${key}:outgoing_audio` };
  await store.append({ kind: 'reply_ready', key, reply });
  await store.append({ kind: 'reply_attempt', key, recipient: config.allowedSenders[0], phoneNumberId: config.phoneNumberId, ...reply });
  await store.append({ kind: 'reply_result', key, status: 'accepted', messageId: 'text-delivered' });
  assert.equal(store.pending().length, 1);
  await store.close(); const restarted = await f.open();
  let textSends = 0, audioSends = 0;
  const receiver = new Receiver(restarted, () => config, async () => { textSends++; return { status: 'accepted' }; },
    async () => reply, { enabled: () => true, sender: async () => { audioSends++; return { status: 'accepted', messageId: 'audio-delivered' }; } });
  await receiver.drain(); await receiver.drain();
  assert.equal(textSends, 0); assert.equal(audioSends, 1); assert.equal(restarted.pending().length, 0);
  const received = restarted.events.find(event => event.kind === 'message_received')!;
  assert.equal(conversationText(restarted.events, received), 'प्याज़ हैं');
  const stored = (await f.reader.query("SELECT message_type,original_text FROM messages WHERE direction='in'")).rows[0];
  assert.deepEqual(stored, { message_type: 'audio', original_text: null });
  const operations = await f.reader.query('SELECT source_message_id,status FROM outbound_operations');
  assert.equal(operations.rows.length, 2); assert.ok(operations.rows.every(row => row.source_message_id === `in:${key}` && row.status === 'accepted'));
});

test('interrupted STT survives database restart without a repeated paid operation', options, async t => {
  const f = await fixture(t); const store = await f.open();
  await new Receiver(store, () => config).ingest(envelope('stt-interrupted'));
  const key = `${config.phoneNumberId}:stt-interrupted`;
  await store.append({ kind: 'voice_stage_attempt', key: `${key}:stt`, sourceKey: key, sourceMessageId: `in:${key}`, stage: 'stt', request: { model: 'scribe_v2' } });
  await store.close(); const restarted = await f.open();
  const engine = new VoiceReply(restarted, () => ({ apiKey: 'test', voiceId: 'voice', voiceName: 'Test', enabled: true, sttModel: 'scribe_v2', ttsModel: 'eleven_multilingual_v2' }),
    () => config, new AzureReply(restarted, () => ({ endpoint: '', deployment: '', apiKey: '', enabled: false })));
  let calls = 0;
  await assert.rejects(engine.stage(key, `in:${key}`, 'stt', {}, async () => { calls++; return {}; }), /voice_stage_interrupted/);
  assert.equal(calls, 0);
  assert.deepEqual((await f.reader.query('SELECT status,failure_reason FROM voice_stages')).rows[0], { status: 'unknown', failure_reason: 'voice_stage_interrupted' });
});

test('voice-only PostgreSQL sends create no text message and recover without duplicate audio', options, async t => {
  const f = await fixture(t); const store = await f.open();
  await new Receiver(store, () => config).ingest(envelope('only-voice'));
  const key = `${config.phoneNumberId}:only-voice`;
  await store.append({ kind: 'artifact_saved', key: `${key}:audio`, sourceKey: key, sourceMessageId: `in:${key}`,
    artifactKind: 'outgoing_audio', version: 1, file: { storageKey: `${'b'.repeat(64)}.ogg`, sha256: 'b'.repeat(64), sizeBytes: 10, mimeType: 'audio/ogg', durationSeconds: 1 } });
  const reply = { text: 'Haan, main help kar sakti hoon.', origin: 'azure' as const, outputMode: 'voice_only' as const,
    audioMediaId: 'prepared-voice', audioArtifactId: `${key}:audio` };
  await store.append({ kind: 'reply_plan', key, voiceId: 'fixture-voice' });
  await store.append({ kind: 'reply_ready', key, reply });
  let textSends = 0, audioSends = 0;
  const receiver = new Receiver(store, () => config, async () => { textSends++; return { status: 'accepted' }; },
    async () => reply, { enabled: () => true, sender: async () => { audioSends++; return { status: 'accepted', messageId: 'only-audio-result' }; } });
  await receiver.drain();
  assert.equal(textSends, 0); assert.equal(audioSends, 1);
  assert.deepEqual((await f.reader.query("SELECT message_type FROM messages WHERE direction='out'")).rows, [{ message_type: 'audio' }]);
  assert.equal((await f.reader.query('SELECT source_message_id FROM outbound_operations')).rows[0].source_message_id, `in:${key}`);
  await store.close(); const restored = await f.open();
  await new Receiver(restored, () => config, async () => { textSends++; return { status: 'accepted' }; },
    async () => reply, { enabled: () => true, sender: async () => { audioSends++; return { status: 'accepted' }; } }).drain();
  assert.equal(textSends, 0); assert.equal(audioSends, 1); assert.equal(restored.pending().length, 0);
  const received = restored.events.find(event => event.kind === 'message_received')!;
  assert.equal((restored.events.find(event => event.kind === 'reply_ready')?.reply as typeof reply).text, reply.text);
  assert.ok(!restored.has('reply_attempt', received.key!));
});

test('role migration records immutable message binding snapshots while retiring a test contact', options, async t => {
  const f = await fixture(t); const store = await f.open();
  let now = Math.floor(Date.now() / 1000) * 1000;
  const roles = new ParticipantRoles(store, () => config, () => now);
  await roles.initialize(); await roles.bindCook('10000000002', true);
  const receiver = new Receiver(store, () => roles.configuration(), async () => ({ status: 'accepted' }), undefined, { enabled: () => false }, roles);
  const payload = envelope('role-source'); payload.entry[0].changes[0].value.messages[0].from = '10000000002';
  Object.assign(payload.entry[0].changes[0].value.messages[0], { participantRole: 'owner' });
  await receiver.ingest(payload);
  const source = store.events.find(event => event.kind === 'message_received')!;
  assert.equal(source.participantRole, 'cook');
  const binding = roles.active('cook')!.bindingKey;
  now += 1000; await roles.bindCook('10000000003', false);
  assert.equal(roles.isCurrent(source), false);
  const historical = (await f.reader.query("SELECT participant_role,participant_binding,participant_is_test FROM messages WHERE direction='in'")).rows[0];
  assert.deepEqual(historical, { participant_role: 'cook', participant_binding: binding, participant_is_test: true });
  const contacts = await f.reader.query("SELECT active,is_test FROM participants WHERE role='cook' ORDER BY id");
  assert.deepEqual(contacts.rows, [{ active: false, is_test: true }, { active: true, is_test: false }]);
  await assert.rejects(roles.bindCook(config.allowedSenders[0], true));
  await store.close(); const reopened = await f.open();
  const restarted = new ParticipantRoles(reopened, () => config, () => now); await restarted.initialize();
  assert.equal(restarted.active('cook')!.identity, '10000000003');
  assert.equal(restarted.isCurrent(source), false);
});

test('check-in notification attempts/results and delivery are durably linked without leaking cook text', options, async t => {
  const f = await fixture(t); const store = await f.open();
  const now = Math.floor(Date.now() / 1000) * 1000;
  const roles = new ParticipantRoles(store, () => config, () => now); await roles.initialize(); await roles.bindCook('10000000002', true);
  const receiver = new Receiver(store, () => roles.configuration(), async () => ({ status: 'accepted' }), undefined, { enabled: () => false }, roles);
  await receiver.ingest(envelope('owner-open'));
  const message = envelope('cook-notice'); message.entry[0].changes[0].value.messages[0].from = '10000000002';
  message.entry[0].changes[0].value.messages[0].text.body = '/checkin private-cook-detail';
  await receiver.ingest(message);
  const source = store.events.find(event => event.kind === 'message_received' && (event.message as { id: string }).id === 'cook-notice')!;
  let sends = 0;
  const coordinator = new CookCheckins(store, roles, async (_config, to, text) => {
    assert.equal(to, config.allowedSenders[0]); assert.ok(!text.includes('private-cook-detail'));
    assert.equal((await f.reader.query('SELECT status FROM checkin_notifications')).rows[0].status, 'attempted');
    sends++; return { status: 'accepted', messageId: 'owner-notice-id' };
  });
  await coordinator.handle(source, '/checkin private-cook-detail'); await coordinator.drain();
  assert.equal(sends, 1);
  const result = (await f.reader.query('SELECT status,outbound_message_id FROM checkin_notifications')).rows[0];
  assert.equal(result.status, 'accepted');
  await receiver.ingest({ object: 'whatsapp_business_account', entry: [{ id: config.wabaId, changes: [{ field: 'messages', value: {
    metadata: { phone_number_id: config.phoneNumberId }, statuses: [{ id: 'owner-notice-id', status: 'delivered', timestamp: String(now / 1000) }],
  } }] }] });
  assert.equal((await f.reader.query('SELECT message_id FROM message_events')).rows[0].message_id, result.outbound_message_id);
  assert.equal((await f.reader.query("SELECT participant_role FROM messages WHERE direction='out'")).rows[0].participant_role, 'owner');
  await store.close(); const reopened = await f.open();
  await new CookCheckins(reopened, new ParticipantRoles(reopened, () => config, () => now), async () => { sends++; return { status: 'accepted' }; }).drain();
  assert.equal(sends, 1);
});

test('household commits project source-backed meals and handoff atomically, retain versions through restart and refuse cross-house sources', options, async t=>{
  const f=await fixture(t),store=await f.open(),now=Math.floor(Date.now()/1000)*1000;
  const roles=new ParticipantRoles(store,()=>config,()=>now);await roles.initialize();await roles.bindCook('10000000002',true);
  const base:Intent={scope:'allowed',intent:'request',cycleId:'',categories:['dinner'],date:'',dateEvidence:'',evidence:'dinner',selections:[],skips:[],ingredientsMode:'none',complete:false,items:[],restocks:[],facts:[]};
  let intent=base,calls=0;
  const azure:AzureConfig={apiKey:'private-fixture-key',endpoint:'https://fixture.openai.azure.com/openai/v1/',deployment:'gpt-5.6-luna',enabled:true};
  const kitchen=new Kitchen(store,roles,()=>azure,async()=>{calls++;return {status:'completed',outputText:JSON.stringify(intent)};});
  const meals:Meal[]=[{id:'D01',kind:'meal',name:'Paneer roti',category:'dinner',evidence:'fixture',version:1,status:'enabled'}];
  await kitchen.initialize(initialHousehold,defaultRules,meals);
  const receiver=new Receiver(store,()=>roles.configuration(),undefined,undefined,{enabled:()=>false},roles);
  const receive=async(id:string,from:string,text:string)=>{
    const p=envelope(id),message=p.entry[0].changes[0].value.messages[0];message.from=from;message.text.body=text;message.timestamp=String(now/1000);
    await receiver.ingest(p);return store.events.find(e=>e.kind==='message_received' && e.key===`${config.phoneNumberId}:${id}`)!;
  };
  await receive('owner-window',config.allowedSenders[0],'open');
  const incoming=await receive('request','10000000002','dinner');await kitchen.handle(incoming,'dinner');
  const cycle=household(store.events)!.records.find(r=>r.kind==='cycle') as Cycle;
  let sentCount=0;
  const dispatcher=new KitchenDelivery(store,roles,{prepareNotice:async()=>{throw new VoiceError('voice_disabled');}},async()=>({status:'accepted',messageId:`notice-${++sentCount}`}));
  await dispatcher.drain();
  intent={...base,intent:'update',cycleId:cycle.id,categories:[],evidence:'D01 salt',selections:[{category:'dinner',mealId:'D01',evidence:'D01'}],ingredientsMode:'replace',complete:true,items:[{label:'salt',speech:'नमक',evidence:'salt',quantity:''}]};
  const ownerInput=await receive('baseline',config.allowedSenders[0],'D01 salt');await kitchen.handle(ownerInput,'D01 salt');
  await dispatcher.drain();
  const records=(await f.reader.query('SELECT kind,status FROM kitchen_records ORDER BY kind')).rows;
  assert.equal(records.filter(r=>r.kind==='cycle' && r.status==='handoff').length,1);assert.equal(records.filter(r=>r.kind==='notice').length,2);
  const sends=(await f.reader.query("SELECT m.household_id,m.participant_role,o.status FROM messages m JOIN outbound_operations o ON o.message_id=m.id WHERE m.direction='out' ORDER BY m.recorded_at")).rows;
  assert.deepEqual(sends.map(r=>[r.household_id,r.participant_role,r.status]),[[initialHousehold,'owner','accepted'],[initialHousehold,'cook','accepted']]);
  await kitchen.initialize('home:other',defaultRules,meals);
  const other=household(store.events,'home:other')!,before=store.events.length;
  const foreign:Fact={id:'foreign',kind:'fact',version:1,status:'confirmed',factKind:'preference',label:'x',value:'x',evidence:'salt',audience:'owner',binding:'other-owner',validUntil:null,source:ownerInput.key!};
  await assert.rejects(commitHouse(store,other,other.id,'bad-cross-home',[foreign],{sourceKey:ownerInput.key}));
  assert.equal(store.events.length,before);assert.equal((await f.reader.query("SELECT count(*)::int n FROM kitchen_records WHERE id='foreign'")).rows[0].n,0);
  const snapshot=household(store.events);await store.close();const restarted=await f.open();assert.deepEqual(household(restarted.events),snapshot);
  const recoveredKitchen=new Kitchen(restarted,new ParticipantRoles(restarted,()=>config,()=>now),()=>azure,async()=>{throw new Error('No repeated model call');});
  await recoveredKitchen.handle(ownerInput,'D01 salt');assert.equal(calls,2);
  assert.ok(!JSON.stringify(connectionEvidence(restarted.events)).includes('Paneer roti'));assert.ok(!JSON.stringify(restarted.events).includes(azure.apiKey));
});

test('inventory deadline, accepted sources and one final snapshot survive real PostgreSQL restart',options,async t=>{
  const f=await fixture(t),store=await f.open();let now=Date.now();
  const roles=new ParticipantRoles(store,()=>config,()=>now);await roles.initialize();await roles.bindCook('10000000002',true);
  const base:Intent={scope:'allowed',intent:'request',cycleId:'',categories:['dinner'],date:'',dateEvidence:'',evidence:'dinner',selections:[],skips:[],ingredientsMode:'none',complete:false,items:[],restocks:[],facts:[]};
  let intent=base;
  const azure:AzureConfig={apiKey:'fixture',endpoint:'https://fixture.openai.azure.com/openai/v1/',deployment:'gpt-5.6-luna',enabled:true};
  const kitchen=new Kitchen(store,roles,()=>azure,async()=>({status:'completed',outputText:JSON.stringify(intent)}));
  await kitchen.initialize(initialHousehold,defaultRules,[{id:'D01',kind:'meal',version:1,status:'enabled',name:'Paneer roti',category:'dinner',evidence:'fixture'}]);
  const receive=async(key:string,from:string,text:string)=>{const message={id:key,from,type:'text',timestamp:String(Math.ceil(now/1000)),text:{body:text}};return store.append({kind:'message_received',key,phoneNumberId:config.phoneNumberId,message,...roles.stamp(message)});};
  const request=await receive('timed-cook','10000000002','dinner');await kitchen.handle(request,'dinner');
  const cycle=household(store.events)!.records.find(r=>r.kind==='cycle') as Cycle;
  intent={...base,intent:'update',cycleId:cycle.id,categories:[],evidence:'D01 salt',selections:[{category:'dinner',mealId:'D01',evidence:'D01'}],ingredientsMode:'replace',complete:true,items:[{label:'salt',speech:'नमक',evidence:'salt',quantity:''}]};
  const input=await receive('timed-owner',config.allowedSenders[0],'D01 salt');await kitchen.handle(input,'D01 salt');
  const check=household(store.events)!.records.find(r=>r.kind==='check') as StockCheck;
  // Persist a synthetic accepted primary audio and its delivery, without a provider call.
  await store.append({kind:'kitchen_send_attempt',key:`${check.noticeId}:audio`,sourceKey:input.key,householdId:initialHousehold,noticeId:check.noticeId,part:'audio',recipient:'10000000002',participantRole:'cook',participantBinding:roles.active('cook')!.bindingKey,phoneNumberId:config.phoneNumberId});
  await store.append({kind:'kitchen_send_result',key:`${check.noticeId}:audio`,status:'accepted',messageId:'timed-primary'});
  await store.append({kind:'message_status',key:'timed-delivered',phoneNumberId:config.phoneNumberId,status:{id:'timed-primary',status:'delivered',timestamp:String(now/1000)}});
  await store.append({kind:'kitchen_notice_complete',key:check.noticeId,status:'accepted'});
  const inventory=new Inventory(store,roles);await inventory.tick();const anchored=household(store.events)!.records.find(r=>r.id===check.id) as StockCheck;
  assert.equal(Date.parse(anchored.deadline!)-Date.parse(anchored.startedAt!),600000);
  now=Date.parse(anchored.deadline!);await inventory.tick();await inventory.tick();
  const snapshot=household(store.events)!.records.find(r=>r.kind==='shopping') as Shopping;assert.ok(snapshot);assert.equal(snapshot.items[0].state,'unconfirmed');
  await store.close();const reopened=await f.open();const restoredRoles=new ParticipantRoles(reopened,()=>config,()=>now);
  let sends=0;const delivery=new KitchenDelivery(reopened,restoredRoles,{prepareNotice:async()=>{throw new Error('Final is text');}},async()=>{sends++;return {status:'accepted',messageId:'final-once'};});
  await delivery.drain();await new Inventory(reopened,restoredRoles).tick();await delivery.drain();
  assert.equal(sends,1);assert.equal((await f.reader.query("SELECT count(*)::int n FROM kitchen_records WHERE kind='shopping'")).rows[0].n,1);
  assert.equal((household(reopened.events)!.records.find(r=>r.id===check.id) as StockCheck).status,'summary_sent');
  assert.deepEqual(household(reopened.events)!.records.find(r=>r.id===snapshot.id),snapshot);
});

test('private review uses relational household ownership and is read-only over real PostgreSQL evidence',options,async t=>{
  const f=await fixture(t),store=await f.open(),now=Date.now();
  const roles=new ParticipantRoles(store,()=>config,()=>now);await roles.initialize();await roles.bindCook('10000000002',true);
  const message={id:'review-voice',from:'10000000002',type:'audio',timestamp:String(Math.ceil(now/1000)),audio:{id:'fixture-media'}};
  const current=await store.append({kind:'message_received',key:'review-voice',phoneNumberId:config.phoneNumberId,message,...roles.stamp(message)});
  await store.append({kind:'artifact_saved',key:'review-transcript',sourceKey:current.key,sourceMessageId:`in:${current.key}`,artifactKind:'transcript',version:1,text:'Review fixture transcript'});
  await store.append({kind:'voice_stage_attempt',key:'review-stt',sourceKey:current.key,sourceMessageId:`in:${current.key}`,stage:'stt',request:{file:{durationSeconds:2.5},apiKey:'SECRET_STT_CANARY'}});
  await store.append({kind:'voice_stage_result',key:'review-stt',sourceKey:current.key,stage:'stt',status:'completed',result:{},durationMs:10});
  await store.append({kind:'model_attempt',key:'review-model',sourceMessageId:`in:${current.key}`,purpose:'kitchen_interpret',endpoint:'https://private-fixture.invalid/',deployment:'fixture',promptVersion:'fixture-v1',request:{apiKey:'SECRET_MODEL_CANARY'}});
  await store.append({kind:'model_result',key:'review-model',status:'completed',outputText:JSON.stringify({scope:'allowed',intent:'status'}),usage:{inputTokens:10,outputTokens:2,totalTokens:12},response:{headers:{Authorization:'SECRET_RESPONSE_CANARY'}}});
  await store.append({kind:'reply_attempt',key:current.key,householdId:initialHousehold,recipient:'10000000002',participantRole:'cook',participantBinding:roles.active('cook')!.bindingKey,phoneNumberId:config.phoneNumberId,text:'Saved review reply'});
  await store.append({kind:'reply_result',key:current.key,status:'accepted',messageId:'review-out'});
  await store.append({kind:'message_status',key:'review-played',phoneNumberId:config.phoneNumberId,status:{id:'review-out',status:'played',timestamp:String(now/1000)}});
  await store.append({kind:'participant_bound',key:'other-review-owner',householdId:'home:other',role:'owner',identity:'10000000003',activatedAt:new Date(now).toISOString()});
  await store.append({kind:'message_received',key:'foreign-review',householdId:'home:other',participantRole:'owner',participantBinding:'other-review-owner',phoneNumberId:config.phoneNumberId,
    message:{id:'foreign-review',from:'10000000003',type:'text',timestamp:String(now/1000),text:{body:'FOREIGN_HOUSE_CANARY'}}});
  const before=(await f.reader.query('SELECT count(*)::int n FROM capture_events')).rows[0].n;
  const data=await loadReviewData(f.connection,initialHousehold),view=projectReview(data,reviewFilters(new URLSearchParams({limit:'200'}),new Date(now+60000).toISOString()));
  assert.equal(view.messages.length,2);assert.equal(view.usage.reportedInputTokens,10);assert.equal(view.usage.submittedAudioSeconds,2.5);
  assert.ok(view.messages.some(m=>m.artifacts.some(a=>a.text==='Review fixture transcript')));
  assert.ok(view.messages.some(m=>m.delivery.some(d=>d.status==='played')));
  for(const canary of ['SECRET_STT_CANARY','SECRET_MODEL_CANARY','SECRET_RESPONSE_CANARY','FOREIGN_HOUSE_CANARY','private-fixture.invalid'])assert.ok(!JSON.stringify(view).includes(canary));
  assert.equal((await f.reader.query('SELECT count(*)::int n FROM capture_events')).rows[0].n,before);
  assert.equal((await f.reader.query('SELECT count(*)::int n FROM outbound_operations')).rows[0].n,1);
});
