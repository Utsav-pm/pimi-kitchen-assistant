import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { Journal } from '../src/journal.ts';
import type { JournalEvent } from '../src/journal.ts';
import { AzureReply } from '../src/ai-reply.ts';
import type { AzureConfig, RuntimeConfig, VoiceConfig } from '../src/config.ts';
import { VoiceReply } from '../src/voice-reply.ts';
import { saveMedia, VoiceError } from '../src/media.ts';
import type { MediaFile } from '../src/media.ts';

const meta: RuntimeConfig = { verifyToken: 'verify', appSecret: 'a'.repeat(32), accessToken: 'meta-test-key', phoneNumberId: '10001', wabaId: '10002', graphVersion: 'v25.0', allowedSenders: ['10000000001'] };
const azure: AzureConfig = { endpoint: 'https://unit-test.openai.azure.com/openai/v1/', deployment: 'gpt-5.6-luna', apiKey: 'azure-test-key', enabled: true };
const voice: VoiceConfig = { apiKey: 'eleven-test-key', voiceId: 'test-voice', voiceName: 'Test', enabled: true, sttModel: 'scribe_v2', ttsModel: 'eleven_multilingual_v2' };
function wav(seconds = 0.25) {
  const size = Math.floor(16000 * seconds) * 2, b = Buffer.alloc(44 + size);
  b.write('RIFF'); b.writeUInt32LE(36 + size, 4); b.write('WAVEfmt ', 8); b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20);
  b.writeUInt16LE(1, 22); b.writeUInt32LE(16000, 24); b.writeUInt32LE(32000, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34);
  b.write('data', 36); b.writeUInt32LE(size, 40); return b;
}
function input(store: Journal, id: string) {
  return store.append({ kind: 'message_received', key: `${meta.phoneNumberId}:${id}`, phoneNumberId: meta.phoneNumberId,
    message: { id, from: meta.allowedSenders[0], type: 'audio', timestamp: String(Math.floor(Date.now() / 1000)), audio: { id: 'media-id' } } });
}
const retries = (store: Journal) => store.events.filter(event => event.kind === 'voice_stage_retry');
const resultOf = (store: Journal, key: string) => store.events.find(event => event.kind === 'voice_stage_result' && event.key === key);
async function failure<T>(operation: Promise<T>): Promise<VoiceError> {
  try { await operation; } catch (error) { assert.ok(error instanceof VoiceError); return error; }
  throw new Error('Expected the stage to fail');
}

// The encode step is stubbed here: this machine's ffmpeg has no libopus, so a real toVoiceOgg
// fails for environmental reasons. Encoding is not what these cases exercise, and its own retry
// behaviour is covered directly through stage() below.
async function fixture(t: TestContext) {
  const directory = mkdtempSync(join(process.env.KITCHEN_TEST_TMPDIR || tmpdir(), 'kitchen-retry-'));
  const prior = process.env.KITCHEN_DATA_DIR; process.env.KITCHEN_DATA_DIR = directory;
  const store = new Journal(join(directory, 'events.jsonl'));
  t.after(() => { store.close(); if (prior === undefined) delete process.env.KITCHEN_DATA_DIR; else process.env.KITCHEN_DATA_DIR = prior; rmSync(directory, { recursive: true, force: true }); });
  const file = await saveMedia(wav(), 'source', 'audio/wav');
  const calls = { stt: 0, tts: 0, encode: 0, upload: 0, model: 0 };
  const delays: number[] = [];
  const ai = new AzureReply(store, () => azure, async () => {
    calls.model++;
    return { status: 'completed', outputText: 'Aapki baat samajh gayi.', speechText: 'नमस्ते, आपकी बात समझ गई।', replyInVoice: true };
  });
  const adapter = new VoiceReply(store, () => voice, () => meta, ai, {
    download: async () => file,
    stt: async () => { calls.stt++; return { text: 'याद रखिए आम', response: { text: 'याद रखिए आम', language_code: 'hin' }, httpStatus: 200 }; },
    tts: async (_config, text) => { calls.tts++; return { file, httpStatus: 200, requestId: undefined, requestCharacters: text.length }; },
    encode: async (source: MediaFile) => { calls.encode++; return source; },
    upload: async () => { calls.upload++; return { mediaId: 'uploaded-media', httpStatus: 200 }; },
  });
  adapter.wait = async (ms: number) => { delays.push(ms); };
  return { directory, store, file, calls, delays, adapter };
}
const parse = (transcript: { text: string }) => transcript.text;

test('a transient provider failure is retried inside the stage and only the recovered result is recorded', async t => {
  const f = await fixture(t);
  let attempts = 0;
  f.adapter.adapters.stt = async () => { attempts++; if (attempts < 3) throw new VoiceError('eleven_api_error', 503); return { text: 'याद रखिए आम', response: {}, httpStatus: 200 } as never; };
  const transcript = await f.adapter.stage('retry', 'in:retry', 'stt', { model: voice.sttModel }, () => f.adapter.adapters.stt(voice, f.file));
  assert.equal(parse(transcript as { text: string }), 'याद रखिए आम');
  assert.equal(attempts, 3, 'two transient failures and one success');
  assert.deepEqual(f.delays, [400, 800], 'backoff doubles from the base delay');
  assert.equal(f.store.events.filter(event => event.kind === 'voice_stage_attempt').length, 1, 'one attempt event per stage, however many tries it took');
  const recorded = retries(f.store);
  assert.equal(recorded.length, 2);
  assert.deepEqual(recorded.map(event => [event.key, event.stageKey, event.attempt, event.nextAttempt, event.reason, event.httpStatus, event.delayMs]), [
    ['retry:stt:retry:1', 'retry:stt', 1, 2, 'eleven_api_error', 503, 400],
    ['retry:stt:retry:2', 'retry:stt', 2, 3, 'eleven_api_error', 503, 800],
  ]);
  const result = resultOf(f.store, 'retry:stt')!;
  assert.equal(result.status, 'completed');
  assert.equal(result.attempt, 3);
  assert.equal(result.reason, undefined);
});

test('a definite rejection is never retried, so a permanent error cannot be billed repeatedly', async t => {
  const f = await fixture(t);
  let attempts = 0;
  f.adapter.adapters.tts = async () => { attempts++; throw new VoiceError('eleven_api_error', 401, 'invalid_api_key'); };
  const error = await failure(f.adapter.stage('reject', 'in:reject', 'tts', { text: 'नमस्ते' }, () => f.adapter.adapters.tts(voice, 'नमस्ते')));
  assert.equal(error.reason, 'eleven_api_error');
  assert.equal(attempts, 1);
  assert.equal(retries(f.store).length, 0);
  const result = resultOf(f.store, 'reject:tts')!;
  assert.equal(result.status, 'failed');
  assert.equal(result.httpStatus, 401);
  assert.equal(result.providerCode, 'invalid_api_key');
  assert.equal(result.attempt, 1);
});

test('a local failure that cannot improve is not retried', async t => {
  for (const reason of ['audio_tool_unavailable', 'invalid_audio', 'invalid_voice_format', 'media_too_large']) {
    const f = await fixture(t);
    let attempts = 0;
    f.adapter.adapters.encode = async () => { attempts++; throw new VoiceError(reason); };
    await f.adapter.stage(`local-${reason}`, 'in:local', 'encode', { file: f.file }, () => f.adapter.adapters.encode(f.file)).catch(() => undefined);
    assert.equal(attempts, 1, reason);
    assert.equal(retries(f.store).length, 0, reason);
    assert.equal(resultOf(f.store, `local-${reason}:encode`)!.status, 'failed', reason);
  }
});

test('a client-side timeout under the budget is retried and recovers', async t => {
  const f = await fixture(t);
  let attempts = 0;
  f.adapter.adapters.stt = async () => { attempts++; if (attempts === 1) throw new DOMException('The operation was aborted due to timeout', 'TimeoutError'); return { text: 'ठीक है', response: {}, httpStatus: 200 } as never; };
  await f.adapter.stage('slow', 'in:slow', 'stt', {}, () => f.adapter.adapters.stt(voice, f.file));
  assert.equal(attempts, 2);
  assert.deepEqual(retries(f.store).map(event => [event.reason, event.httpStatus, event.delayMs]), [['voice_timeout', undefined, 400]]);
});

test('the attempt cap and the elapsed budget both bound the extra work', async t => {
  const capped = await fixture(t);
  let cappedAttempts = 0;
  capped.adapter.adapters.stt = async () => { cappedAttempts++; throw new VoiceError('eleven_api_error', 503); };
  const outage = await failure(capped.adapter.stage('outage', 'in:outage', 'stt', {}, () => capped.adapter.adapters.stt(voice, capped.file)));
  assert.equal(outage.reason, 'eleven_api_error');
  assert.equal(cappedAttempts, 3, 'three total tries, not unbounded');
  assert.deepEqual(capped.delays, [400, 800]);
  assert.equal(retries(capped.store).length, 2);
  const spent = resultOf(capped.store, 'outage:stt')!;
  assert.equal(spent.status, 'unknown', 'a spent budget leaves the work unresolved, not a definite failure');
  assert.equal(spent.attempt, 3);

  const slow = await fixture(t);
  slow.adapter.retry = { attempts: 3, baseDelayMs: 400, budgetMs: 50 };
  let slowAttempts = 0;
  slow.adapter.adapters.stt = async () => { slowAttempts++; await new Promise(resolve => setTimeout(resolve, 120)); throw new VoiceError('eleven_api_error', 503); };
  await slow.adapter.stage('deadline', 'in:deadline', 'stt', {}, () => slow.adapter.adapters.stt(voice, slow.file)).catch(() => undefined);
  assert.equal(slowAttempts, 1, 'a failure that already consumed the budget is not retried');
  assert.equal(retries(slow.store).length, 0);
  assert.equal(resultOf(slow.store, 'deadline:stt')!.status, 'unknown');
});

test('a recorded outcome is replayed and never allows another paid call', async t => {
  const f = await fixture(t);
  let attempts = 0;
  f.adapter.adapters.stt = async () => { attempts++; if (attempts < 2) throw new VoiceError('eleven_api_error', 500); return { text: 'बना हुआ', response: {}, httpStatus: 200 } as never; };
  const operation = () => f.adapter.adapters.stt(voice, f.file);
  await f.adapter.stage('replay', 'in:replay', 'stt', {}, operation);
  assert.equal(attempts, 2);
  const saved = await f.adapter.stage('replay', 'in:replay', 'stt', {}, operation);
  assert.equal(parse(saved as { text: string }), 'बना हुआ');
  assert.equal(attempts, 2, 'the recorded result is replayed without calling the provider again');
  assert.equal(f.store.events.filter(event => event.kind === 'voice_stage_result').length, 1);

  const failed = await fixture(t);
  let exhausted = 0;
  failed.adapter.adapters.stt = async () => { exhausted++; throw new VoiceError('eleven_api_error', 503); };
  await failed.adapter.stage('spent', 'in:spent', 'stt', {}, () => failed.adapter.adapters.stt(voice, failed.file)).catch(() => undefined);
  assert.equal(exhausted, 3);
  const replayed = await failure(failed.adapter.stage('spent', 'in:spent', 'stt', {}, () => failed.adapter.adapters.stt(voice, failed.file)));
  assert.equal(replayed.reason, 'eleven_api_error');
  assert.equal(exhausted, 3, 'a stage that already spent its retries is replayed, not retried again');
});

test('a recovered speech transcription still delivers the voice reply', async t => {
  const f = await fixture(t);
  f.adapter.adapters.stt = async () => { if (++f.calls.stt === 1) throw new VoiceError('eleven_api_error', 503); return { text: 'याद रखिए आम', response: {}, httpStatus: 200 } as never; };
  const reply = await f.adapter.reply(input(f.store, 'recovered'));
  assert.equal(f.calls.stt, 2);
  assert.equal(reply.origin, 'azure');
  assert.equal(reply.outputMode, 'both');
  assert.equal(reply.replyInVoice, true);
  assert.equal(reply.audioMediaId, 'uploaded-media');
  assert.deepEqual({ stt: f.calls.stt, tts: f.calls.tts, encode: f.calls.encode, upload: f.calls.upload, model: f.calls.model }, { stt: 2, tts: 1, encode: 1, upload: 1, model: 1 });
  assert.equal(f.store.events.filter(event => event.kind === 'reply_fallback').length, 0, 'no fallback was needed');
});

test('an exhausted retry budget still falls back to text, and the message is not reprocessed', async t => {
  const f = await fixture(t);
  let attempts = 0;
  f.adapter.adapters.stt = async () => { attempts++; throw new VoiceError('eleven_api_error', 503); };
  const current = input(f.store, 'exhausted');
  const reply = await f.adapter.reply(current);
  assert.equal(attempts, 3);
  assert.equal(reply.outputMode, 'text_only');
  assert.equal(reply.origin, 'voice_fallback');
  assert.equal(reply.audioMediaId, undefined);
  assert.deepEqual({ stt: f.calls.stt, tts: f.calls.tts, encode: f.calls.encode, upload: f.calls.upload }, { stt: 0, tts: 0, encode: 0, upload: 0 });
  const fallback = f.store.events.find((event: JournalEvent) => event.kind === 'reply_fallback')!;
  assert.equal(fallback.reason, 'eleven_api_error');
  const again = await f.adapter.reply(current);
  assert.equal(again.outputMode, 'text_only');
  assert.equal(attempts, 3, 'the fallback is complete, so a later pass replays it instead of retrying');
});
