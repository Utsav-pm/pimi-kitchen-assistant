import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { AzureReply } from '../src/ai-reply.ts';
import type { AzureConfig, RuntimeConfig, VoiceConfig } from '../src/config.ts';
import { synthesize, transcribe, supportedSpeechLanguages } from '../src/elevenlabs.ts';
import { Journal } from '../src/journal.ts';
import { mediaPath, readMedia, saveMedia, VoiceError } from '../src/media.ts';
import type { MediaFile } from '../src/media.ts';
import { VoiceReply } from '../src/voice-reply.ts';

// Offline contract tests for the ElevenLabs connection layer. Every provider interaction goes through an
// injected fetcher, so these run without network access, credentials or credits.

const voice: VoiceConfig = { apiKey: 'eleven-test-key-not-real', voiceId: 'test-voice-id', voiceName: 'Test voice',
  enabled: true, sttModel: 'scribe_v2', ttsModel: 'eleven_multilingual_v2' };
const meta: RuntimeConfig = { verifyToken: 'verify', appSecret: 'a'.repeat(32), accessToken: 'meta-test-key',
  phoneNumberId: '10001', wabaId: '10002', graphVersion: 'v25.0', allowedSenders: ['10000000001'] };
const azure: AzureConfig = { endpoint: 'https://unit-test.openai.azure.com/openai/v1/', deployment: 'gpt-5.6-luna', apiKey: 'azure-test-key', enabled: true };

function wav(seconds = 0.25): Buffer {
  const size = Math.floor(16000 * seconds) * 2, b = Buffer.alloc(44 + size);
  b.write('RIFF'); b.writeUInt32LE(36 + size, 4); b.write('WAVEfmt ', 8); b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20);
  b.writeUInt16LE(1, 22); b.writeUInt32LE(16000, 24); b.writeUInt32LE(32000, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34);
  b.write('data', 36); b.writeUInt32LE(size, 40); return b;
}

type Call = { url: string; options: RequestInit };
function recording(respond: (call: Call) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const fetcher = (async (input: string | URL | Request, options?: RequestInit): Promise<Response> => {
    const call: Call = { url: String(input), options: options ?? {} };
    calls.push(call);
    return await respond(call);
  }) as unknown as typeof fetch;
  return { calls, fetcher };
}
const headersOf = (call: Call) => (call.options.headers ?? {}) as Record<string, string>;
const payloadOf = (call: Call) => JSON.parse(String(call.options.body)) as Record<string, unknown>;
const json = (body: unknown, init: ResponseInit = {}) => new Response(JSON.stringify(body), { ...init,
  headers: { 'content-type': 'application/json', ...(init.headers as Record<string, string> | undefined) } });

async function rejection(operation: Promise<unknown>): Promise<Error> {
  try { await operation; } catch (error) { return error as Error; }
  throw new Error('Expected the operation to fail, but it resolved');
}
async function failure(operation: Promise<unknown>): Promise<VoiceError> {
  const error = await rejection(operation);
  assert.ok(error instanceof VoiceError, `Expected a VoiceError, received ${error.name}: ${error.message}`);
  return error;
}

async function mediaFixture(t: TestContext): Promise<{ directory: string; file: MediaFile }> {
  const directory = mkdtempSync(join(process.env.KITCHEN_TEST_TMPDIR || tmpdir(), 'elevenlabs-'));
  const prior = process.env.KITCHEN_DATA_DIR; process.env.KITCHEN_DATA_DIR = directory;
  t.after(() => { if (prior === undefined) delete process.env.KITCHEN_DATA_DIR; else process.env.KITCHEN_DATA_DIR = prior;
    rmSync(directory, { recursive: true, force: true }); });
  return { directory, file: await saveMedia(wav(), 'source', 'audio/wav') };
}

function patchTimeouts() {
  const original = AbortSignal.timeout;
  const durations: number[] = [];
  AbortSignal.timeout = (milliseconds: number) => { durations.push(milliseconds); return original.call(AbortSignal, milliseconds); };
  return { durations, restore: () => { AbortSignal.timeout = original; } };
}

test('the model catalogue request is authenticated, refuses redirects and carries an explicit deadline', async () => {
  const { calls, fetcher } = recording(() => json([{ model_id: voice.ttsModel, languages: [{ language_id: 'hi' }] }]));
  const timeouts = patchTimeouts();
  try { assert.deepEqual(await supportedSpeechLanguages(voice, fetcher), ['hi']); } finally { timeouts.restore(); }
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://api.elevenlabs.io/v1/models');
  assert.equal(calls[0].options.method ?? 'GET', 'GET');
  assert.deepEqual(headersOf(calls[0]), { 'xi-api-key': voice.apiKey });
  assert.equal(calls[0].options.redirect, 'error');
  assert.ok(calls[0].options.signal instanceof AbortSignal);
  assert.deepEqual(timeouts.durations, [8000]);
});

test('disabled or keyless voice configuration never contacts the provider', async () => {
  for (const config of [{ ...voice, enabled: false }, { ...voice, apiKey: '' }]) {
    const { calls, fetcher } = recording(() => { throw new Error('The provider must not be called'); });
    assert.deepEqual(await supportedSpeechLanguages(config, fetcher), []);
    assert.equal(calls.length, 0);
  }
});

test('only the configured speakable model contributes languages, deduplicated and shape-checked', async () => {
  const { fetcher } = recording(() => json([
    { model_id: 'eleven_other_model', languages: [{ language_id: 'fr' }] },
    { model_id: voice.ttsModel, can_do_text_to_speech: false, languages: [{ language_id: 'de' }] },
    { model_id: voice.ttsModel, languages: [{ language_id: 'hi' }, { language_id: 'hi' }, { language_id: 'en-IN' },
      { language_id: 'english' }, { language_id: 'not a language' }, { language_id: 42 }] },
  ]));
  assert.deepEqual(await supportedSpeechLanguages(voice, fetcher), ['hi', 'en-IN']);
});

test('an unrelated or malformed catalogue yields no languages rather than a guessed fallback', async () => {
  for (const body of [null, {}, [], 'text', [{ model_id: voice.ttsModel }],
    [{ model_id: voice.ttsModel, languages: 'hi' }], [{ model_id: voice.ttsModel, languages: [{ language_id: 'HI' }, { language_id: '' }] }]]) {
    const { fetcher } = recording(() => json(body));
    assert.deepEqual(await supportedSpeechLanguages(voice, fetcher), []);
  }
});

test('every endpoint maps an HTTP failure to a sanitized eleven_api_error keeping its own status', async t => {
  const { file } = await mediaFixture(t);
  const endpoints: Array<[string, (fetcher: typeof fetch) => Promise<unknown>]> = [
    ['models', fetcher => supportedSpeechLanguages(voice, fetcher)],
    ['stt', fetcher => transcribe(voice, file, fetcher)],
    ['tts', fetcher => synthesize(voice, 'नमस्ते', fetcher)],
  ];
  for (const [name, call] of endpoints) {
    for (const status of [400, 401, 403, 404, 409, 429, 500, 503]) {
      const { fetcher } = recording(() => json({ detail: { status: 'provider_code', message: 'raw provider text' } }, { status }));
      const error = await failure(call(fetcher));
      assert.equal(error.reason, 'eleven_api_error', `${name} ${status}`);
      assert.equal(error.httpStatus, status, `${name} ${status}`);
      assert.equal(error.providerCode, 'provider_code', `${name} ${status}`);
      assert.equal(error.message, 'eleven_api_error', 'error text must stay content-free');
      assert.ok(!error.message.includes('raw provider text'));
    }
  }
});

test('provider error bodies are never echoed and unusable codes are dropped rather than trusted', async t => {
  const { file } = await mediaFixture(t);
  const bodies: unknown[] = ['<html><body>502 Bad Gateway</body></html>', { detail: 'plain string detail' },
    { detail: { status: 'contains spaces and <script>' } }, { detail: { status: 'x'.repeat(81) } },
    { detail: { status: { nested: true } } }, { detail: { status: '' } }, { error: 'unstructured' }];
  for (const body of bodies) {
    const { fetcher } = recording(() => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status: 502 }));
    const error = await failure(transcribe(voice, file, fetcher));
    assert.equal(error.reason, 'eleven_api_error');
    assert.equal(error.httpStatus, 502);
    assert.equal(error.providerCode, undefined);
    assert.ok(!error.message.includes('Bad Gateway'));
  }
});

test('a transport failure propagates instead of degrading into an empty result', async () => {
  const refused = new TypeError('fetch failed', { cause: Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }) });
  const { fetcher } = recording(() => { throw refused; });
  const error = await rejection(supportedSpeechLanguages(voice, fetcher));
  assert.equal(error.name, 'TypeError');
  assert.equal((error.cause as { code?: string }).code, 'ECONNREFUSED');
});

test('an unresponsive provider is aborted at each endpoint deadline, never hanging the pipeline', async t => {
  const { file } = await mediaFixture(t);
  const requested: number[] = [];
  const original = AbortSignal.timeout;
  AbortSignal.timeout = (milliseconds: number) => {
    requested.push(milliseconds);
    const controller = new AbortController();
    setTimeout(() => controller.abort(new DOMException('The operation was aborted due to timeout', 'TimeoutError')), 20);
    return controller.signal;
  };
  const hanging = (async (_input: string | URL | Request, options?: RequestInit) => new Promise<Response>((_resolve, reject) => {
    const signal = options?.signal;
    assert.ok(signal instanceof AbortSignal, 'every provider call must be cancellable');
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  })) as unknown as typeof fetch;
  try {
    const endpoints: Array<[number, () => Promise<unknown>]> = [
      [8000, () => supportedSpeechLanguages(voice, hanging)],
      [90000, () => transcribe(voice, file, hanging)],
      [60000, () => synthesize(voice, 'नमस्ते', hanging)],
    ];
    for (const [expected, call] of endpoints) {
      const error = await rejection(call());
      assert.equal(error.name, 'TimeoutError');
      assert.equal(requested.at(-1), expected);
    }
  } finally { AbortSignal.timeout = original; }
});

test('oversized provider responses are refused instead of being buffered and parsed', async t => {
  const { file } = await mediaFixture(t);
  const endpoints: Array<[string, (fetcher: typeof fetch) => Promise<unknown>, number]> = [
    ['models', fetcher => supportedSpeechLanguages(voice, fetcher), 512 * 1024],
    ['stt', fetcher => transcribe(voice, file, fetcher), 2 * 1024 * 1024],
    ['tts', fetcher => synthesize(voice, 'नमस्ते', fetcher), 16 * 1024 * 1024],
  ];
  for (const [name, call, limit] of endpoints) {
    const declared = recording(() => new Response(new Uint8Array(4), { headers: { 'content-length': String(limit + 1) } }));
    assert.equal((await failure(call(declared.fetcher))).reason, 'media_too_large', `${name} content-length`);
    // An undeclared length must still be capped while streaming, not only after the whole body is buffered.
    const streamed = recording(() => new Response(new ReadableStream({
      start(controller) {
        for (let remaining = limit + 4096; remaining > 0; remaining -= 100 * 1024) {
          controller.enqueue(new Uint8Array(Math.min(100 * 1024, remaining)));
        }
        controller.close();
      },
    })));
    assert.equal((await failure(call(streamed.fetcher))).reason, 'media_too_large', `${name} streamed`);
  }
});

test('an unparseable success body is contained as a retry-safe outcome, not a definite failure', async t => {
  const { directory, file } = await mediaFixture(t);
  const store = new Journal(join(directory, 'events.jsonl'));
  t.after(() => store.close());
  const engine = new VoiceReply(store, () => voice, () => meta, new AzureReply(store, () => azure));
  const { fetcher } = recording(() => new Response('<html>gateway interstitial</html>', { status: 200 }));
  const error = await failure(engine.stage('garbled', null, 'stt', { model: voice.sttModel },
    () => transcribe(voice, file, fetcher)));
  assert.equal(error.reason, 'voice_processing_error');
  const recorded = store.events.find(event => event.kind === 'voice_stage_result' && event.key === 'garbled:stt')!;
  assert.equal(recorded.status, 'unknown', 'a garbled body must stay retry-safe rather than be recorded as a failed paid call');
  assert.equal(recorded.reason, 'voice_processing_error');
});

test('an empty provider body is refused instead of being treated as a successful result', async t => {
  const { file } = await mediaFixture(t);
  const endpoints: Array<(fetcher: typeof fetch) => Promise<unknown>> = [
    fetcher => supportedSpeechLanguages(voice, fetcher),
    fetcher => transcribe(voice, file, fetcher),
    fetcher => synthesize(voice, 'नमस्ते', fetcher),
  ];
  for (const call of endpoints) {
    const { fetcher } = recording(() => new Response(null, { status: 200 }));
    assert.equal((await failure(call(fetcher))).reason, 'empty_media');
  }
});

test('speech-to-text posts the recorded file with the configured model and no forced language', async t => {
  const { file } = await mediaFixture(t);
  const { calls, fetcher } = recording(() => json({ text: 'नमस्ते आम', language_code: 'hin', words: [] }));
  const result = await transcribe(voice, file, fetcher);
  assert.equal(result.text, 'नमस्ते आम');
  assert.equal(result.httpStatus, 200);
  assert.equal((result.response as { language_code?: string }).language_code, 'hin');
  const call = calls[0];
  assert.equal(call.url, 'https://api.elevenlabs.io/v1/speech-to-text');
  assert.equal(call.options.method, 'POST');
  assert.equal(call.options.redirect, 'error');
  assert.ok(call.options.signal instanceof AbortSignal);
  assert.deepEqual(headersOf(call), { 'xi-api-key': voice.apiKey });
  const uploaded = (call.options.body as FormData).get('file') as File;
  const form = call.options.body as FormData;
  assert.ok(uploaded instanceof Blob);
  assert.equal(uploaded.name, 'voice-note.audio');
  assert.equal(uploaded.type, file.mimeType);
  assert.equal(uploaded.size, readMedia(file).length);
  assert.equal(form.get('model_id'), voice.sttModel);
  assert.equal(form.get('diarize'), 'false');
  assert.equal(form.get('tag_audio_events'), 'false');
  assert.equal(form.get('no_verbatim'), 'false');
  assert.equal(form.get('timestamps_granularity'), 'word');
  assert.equal(form.get('language_code'), null, 'auto detection must not be pinned; Hindi/English mixing must survive');
});

test('empty, blank or non-string transcripts are rejected as empty_transcript', async t => {
  const { file } = await mediaFixture(t);
  for (const body of [{ text: '' }, { text: '   ' }, {}, { text: 42 }, { text: null }]) {
    const { fetcher } = recording(() => json(body));
    assert.equal((await failure(transcribe(voice, file, fetcher))).reason, 'empty_transcript');
  }
});

test('the API key stays inside the authentication header on every request', async t => {
  const { file } = await mediaFixture(t);
  const seen: Call[] = [];
  const { fetcher } = recording(call => {
    seen.push(call);
    return call.url.includes('speech-to-text') ? json({ text: 'ok' }) : json([{ model_id: voice.ttsModel, languages: [{ language_id: 'hi' }] }]);
  });
  await supportedSpeechLanguages(voice, fetcher);
  await transcribe(voice, file, fetcher);
  assert.equal(seen.length, 2);
  for (const call of seen) {
    assert.ok(!call.url.includes(voice.apiKey));
    assert.equal(headersOf(call)['xi-api-key'], voice.apiKey);
    assert.equal(headersOf(call).Authorization, undefined);
    assert.ok(!JSON.stringify(call.options.body ?? '').includes(voice.apiKey));
  }
});

test('text-to-speech posts the encoded voice, output format and settings, then stores verified mp3 media', async t => {
  const { file } = await mediaFixture(t);
  const audio = readMedia(file);
  const { calls, fetcher } = recording(() => new Response(new Uint8Array(audio), { status: 200,
    headers: { 'content-type': 'audio/mpeg', 'request-id': 'req-123' } }));
  const text = 'नमस्ते, मैं पिमी हूँ।';
  const result = await synthesize(voice, text, fetcher);
  const call = calls[0];
  assert.equal(call.url, `https://api.elevenlabs.io/v1/text-to-speech/${voice.voiceId}?output_format=mp3_44100_128`);
  assert.equal(call.options.method, 'POST');
  assert.equal(call.options.redirect, 'error');
  assert.ok(call.options.signal instanceof AbortSignal);
  assert.deepEqual(headersOf(call), { 'xi-api-key': voice.apiKey, 'Content-Type': 'application/json' });
  assert.deepEqual(payloadOf(call), { text, model_id: voice.ttsModel,
    voice_settings: { stability: 0.5, similarity_boost: 0.75, style: 0, speed: 1, use_speaker_boost: true } });
  assert.equal(result.httpStatus, 200);
  assert.equal(result.requestCharacters, text.length);
  assert.equal(result.requestId, 'req-123');
  assert.equal(result.file.mimeType, 'audio/mpeg');
  assert.ok(result.file.storageKey.endsWith('.mp3'));
  assert.equal(result.file.sizeBytes, audio.length);
  assert.ok(result.file.durationSeconds > 0);
  assert.ok(readMedia(result.file).equals(audio));
  writeFileSync(mediaPath(result.file.storageKey), Buffer.alloc(result.file.sizeBytes, 7));
  assert.throws(() => readMedia(result.file), /media_checksum_mismatch/);
});

test('hostile voice ids and unusable scripts are refused before any request is made', async () => {
  const { calls, fetcher } = recording(() => { throw new Error('The provider must not be called'); });
  for (const voiceId of ['../etc/passwd', 'a/b', 'voice id', '', 'x'.repeat(101), 'voice?id=1', 'नमस्ते', `${voice.voiceId}\u0000`]) {
    assert.equal((await failure(synthesize({ ...voice, voiceId }, 'नमस्ते', fetcher))).reason, 'invalid_speech_script', voiceId);
  }
  for (const text of ['', '   ', '\n', 'a'.repeat(3001)]) {
    assert.equal((await failure(synthesize(voice, text, fetcher))).reason, 'invalid_speech_script');
  }
  assert.equal(calls.length, 0);
});

test('the speech length boundary is inclusive at the documented limit', async t => {
  const { file } = await mediaFixture(t);
  const audio = readMedia(file);
  for (const [length, expectedCalls] of [[3000, 1], [3001, 0]] as const) {
    const { calls, fetcher } = recording(() => new Response(new Uint8Array(audio), { headers: { 'content-type': 'audio/mpeg' } }));
    const operation = synthesize(voice, 'a'.repeat(length), fetcher);
    if (expectedCalls) { assert.equal((await operation).requestCharacters, length); } else { await failure(operation); }
    assert.equal(calls.length, expectedCalls);
  }
});

test('a provider outage is recorded as an unknown outcome while a rejection is definite, and no paid call repeats', async t => {
  const { directory } = await mediaFixture(t);
  const store = new Journal(join(directory, 'events.jsonl'));
  t.after(() => store.close());
  const engine = new VoiceReply(store, () => voice, () => meta, new AzureReply(store, () => azure));
  let calls = 0;
  const stageTts = async (key: string, status: number) => {
    const { fetcher } = recording(() => json({ detail: { status: status >= 500 ? 'internal_error' : 'invalid_api_key' } }, { status }));
    try { await engine.stage(key, null, 'tts', { text: 'नमस्ते' }, async () => { calls++; return await synthesize(voice, 'नमस्ते', fetcher); }); }
    catch (error) { assert.ok(error instanceof VoiceError); return error; }
    throw new Error('Expected the stage to fail');
  };
  const rejected = await stageTts('reject', 401);
  assert.equal(rejected.reason, 'eleven_api_error');
  const failed = store.events.find(event => event.kind === 'voice_stage_result' && event.key === 'reject:tts')!;
  assert.equal(failed.status, 'failed');
  assert.equal(failed.httpStatus, 401);
  assert.equal(failed.providerCode, 'invalid_api_key');

  const outage = await stageTts('outage', 503);
  assert.equal(outage.reason, 'eleven_api_error');
  assert.equal(store.events.find(event => event.kind === 'voice_stage_result' && event.key === 'outage:tts')!.status, 'unknown');

  const before = calls;
  assert.equal((await stageTts('reject', 401)).reason, 'eleven_api_error');
  assert.equal(calls, before, 'a recorded outcome must never allow a second paid generation');
});

test('a timeout during speech generation is recorded as retry-safe rather than a definite failure', async t => {
  const { directory } = await mediaFixture(t);
  const store = new Journal(join(directory, 'events.jsonl'));
  t.after(() => store.close());
  const engine = new VoiceReply(store, () => voice, () => meta, new AzureReply(store, () => azure));
  const error = await failure(engine.stage('timeout', null, 'tts', { text: 'नमस्ते' },
    async () => { throw new DOMException('The operation was aborted due to timeout', 'TimeoutError'); }));
  assert.equal(error.reason, 'voice_timeout');
  const result = store.events.find(event => event.kind === 'voice_stage_result' && event.key === 'timeout:tts')!;
  assert.equal(result.status, 'unknown');
  assert.equal(result.reason, 'voice_timeout');
});
