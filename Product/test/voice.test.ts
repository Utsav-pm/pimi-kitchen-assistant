import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Journal } from '../src/journal.ts';
import { Settings } from '../src/config.ts';
import type { AzureConfig, RuntimeConfig, VoiceConfig } from '../src/config.ts';
import { AzureReply, buildModelRequest, conversationText } from '../src/ai-reply.ts';
import { generateAzure } from '../src/azure.ts';
import { VoiceReply } from '../src/voice-reply.ts';
import { Receiver } from '../src/webhook.ts';
import { connectionEvidence } from '../src/evidence.ts';
import { downloadAudio, sendAudio, uploadAudio } from '../src/meta.ts';
import { mediaPath, probeAudio, readMedia, saveMedia, toVoiceOgg, VoiceError } from '../src/media.ts';
import { transcribe, synthesize } from '../src/elevenlabs.ts';
import { setupHandler } from '../src/setup.ts';
import { feminineFirstPerson } from '../src/feminine.ts';
import { normalizeModeCommand, requestedVoiceReply, selectReplyMode } from '../src/reply-mode.ts';
import { ParticipantRoles } from '../src/participants.ts';
import { CookCheckins } from '../src/checkins.ts';
import { SpeechScripts,validateSpeechScript,speechScriptRequest } from '../src/speech-script.ts';

const meta: RuntimeConfig = { verifyToken: 'verify', appSecret: 'a'.repeat(32), accessToken: 'meta-test-key', phoneNumberId: '10001', wabaId: '10002', graphVersion: 'v25.0', allowedSenders: ['10000000001'] };
const azure: AzureConfig = { endpoint: 'https://unit-test.openai.azure.com/openai/v1/', deployment: 'gpt-5.6-luna', apiKey: 'azure-test-key', enabled: true };
const voice: VoiceConfig = { apiKey: 'eleven-test-key', voiceId: 'test-voice', voiceName: 'Test', enabled: true, sttModel: 'scribe_v2', ttsModel: 'eleven_multilingual_v2' };
function wav(seconds = 0.25) {
  const size = Math.floor(16000 * seconds) * 2, b = Buffer.alloc(44 + size);
  b.write('RIFF'); b.writeUInt32LE(36 + size, 4); b.write('WAVEfmt ', 8); b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20);
  b.writeUInt16LE(1, 22); b.writeUInt32LE(16000, 24); b.writeUInt32LE(32000, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34);
  b.write('data', 36); b.writeUInt32LE(size, 40); return b;
}
function input(store: Journal, id: string, type = 'audio', text = 'Hello') {
  return store.append({ kind: 'message_received', key: `${meta.phoneNumberId}:${id}`, phoneNumberId: meta.phoneNumberId,
    message: { id, from: meta.allowedSenders[0], type, timestamp: String(Math.floor(Date.now() / 1000)), ...(type === 'audio' ? { audio: { id: 'media-id' } } : { text: { body: text } }) } });
}
async function fixture(t: TestContext) {
  const directory = mkdtempSync(join(process.env.KITCHEN_TEST_TMPDIR || tmpdir(), 'kitchen-voice-'));
  const prior = process.env.KITCHEN_DATA_DIR; process.env.KITCHEN_DATA_DIR = directory;
  const store = new Journal(join(directory, 'events.jsonl'));
  t.after(() => { store.close(); if (prior === undefined) delete process.env.KITCHEN_DATA_DIR; else process.env.KITCHEN_DATA_DIR = prior; rmSync(directory, { recursive: true, force: true }); });
  const file = await saveMedia(wav(), 'source', 'audio/wav');
  const counters = { stt: 0, tts: 0, upload: 0, model: 0, text: 0, audio: 0 };
  const ai = new AzureReply(store, () => azure, async (_config, request) => {
    counters.model++;
    const content = request.input.at(-1)!.content;
    return { status: 'completed', outputText: /[\u0900-\u097f]/.test(content) ? 'Aapki baat samajh gayi.' : `Answer to ${content}`,
      speechText: 'नमस्ते, आपकी बात समझ गई।', replyInVoice: !content.includes('text only') };
  });
  const adapter = new VoiceReply(store, () => voice, () => meta, ai, {
    download: async () => file,
    stt: async () => { counters.stt++; return { text: 'याद रखिए आम', response: { text: 'याद रखिए आम', language_code: 'hin' }, httpStatus: 200 }; },
    tts: async (_config, text) => { counters.tts++; return { file, httpStatus: 200, requestId: undefined, requestCharacters: text.length }; },
    encode: toVoiceOgg,
    upload: async () => { counters.upload++; return { mediaId: 'uploaded-media', httpStatus: 200 }; },
  });
  const receiver = new Receiver(store, () => meta, async () => { counters.text++; return { status: 'accepted', messageId: `text-${counters.text}` }; },
    event => adapter.reply(event), { enabled: () => true, sender: async () => { counters.audio++; return { status: 'accepted', messageId: `audio-${counters.audio}` }; } });
  return { directory, store, file, counters, adapter, receiver };
}

test('speech conversion transliterates the final written reply without changing its text and is persisted for recovery',async t=>{
  const f=await fixture(t);const current=input(f.store,'converted');let conversions=0;
  const scripts=new SpeechScripts(f.store,()=>azure,async(_config,request)=>{
    if(request.text.format?.name==='kitchen_speech_review')return {status:'completed',outputText:JSON.stringify({approved:true,issues:[]})};
    conversions++;assert.equal(request.input[0].content,'Aapki baat samajh gayi.');
    return {status:'completed',outputText:JSON.stringify({speech_hi:'आपकी बात समझ गई।'})};
  });
  f.adapter.speechScript=(key,source,text)=>scripts.convert(key,source,text);
  f.adapter.adapters.tts=async(_config,text)=>{f.counters.tts++;assert.equal(text,'आपकी बात समझ गई।');return {file:f.file,httpStatus:200,requestId:undefined,requestCharacters:text.length};};
  await f.receiver.drain();await f.adapter.reply(current);
  assert.equal(conversions,1);assert.equal(f.counters.tts,1);
  assert.equal(f.store.events.find(e=>e.kind==='reply_attempt')?.text,'Aapki baat samajh gayi.');
  assert.equal(f.store.events.find(e=>e.kind==='artifact_saved' && e.artifactKind==='tts_script')?.text,'आपकी बात समझ गई।');
});

test('cook handoff audio derives from the exact written list, including names and numeric quantities',async t=>{
  const f=await fixture(t),current=input(f.store,'handoff-source','text','sample');let conversions=0;
  const written='Aaj dinner ke liye paneer sabzi aur roti banana hai. Ingredients: paneer (200 g), atta (500 g).';
  const devanagari='आज डिनर के लिए पनीर सब्ज़ी और रोटी बनाना है। इंग्रीडिएंट्स हैं दो सौ ग्राम पनीर और पाँच सौ ग्राम आटा।';
  const scripts=new SpeechScripts(f.store,()=>azure,async(_config,request)=>{
    if(request.text.format?.name==='kitchen_speech_review')return {status:'completed',outputText:JSON.stringify({approved:true,issues:[]})};
    conversions++;assert.equal(request.input[0].content,written);return {status:'completed',outputText:JSON.stringify({speech_hi:devanagari})};});
  f.adapter.speechScript=(key,source,text)=>scripts.convert(key,source,text);
  f.adapter.adapters.tts=async(_config,text)=>{f.counters.tts++;assert.equal(text,devanagari);return {file:f.file,httpStatus:200,requestId:undefined,requestCharacters:text.length};};
  await f.adapter.prepareNotice('notice-test',`in:${current.key}`,written);await f.adapter.prepareNotice('notice-test',`in:${current.key}`,written);
  assert.equal(conversions,1);assert.equal(f.counters.tts,1);assert.equal(f.counters.upload,1);
  const attempt=f.store.events.find(e=>e.kind==='model_attempt' && e.purpose==='devanagari_speech');assert.equal(attempt?.sourceMessageId,`in:${current.key}`);
});

test('speech format rejects unspeakable notation and preserves interrupted legacy operations',async t=>{
  const f=await fixture(t),current=input(f.store,'speech-interrupted','text','200 g paneer');let calls=0;
  for (const speech_hi of ['200 g पनीर','पनीर + दाल','पनीर (दो सौ ग्राम)','२०० ग्राम पनीर']) assert.throws(()=>validateSpeechScript('200 g paneer',JSON.stringify({speech_hi})));
  assert.equal(validateSpeechScript('200 g paneer',JSON.stringify({speech_hi:'दो सौ ग्राम पनीर।'})),'दो सौ ग्राम पनीर।');
  const request=speechScriptRequest(azure.deployment,'200 g paneer');
  f.store.append({kind:'model_attempt',key:`${current.key}:devanagari`,request});
  const scripts=new SpeechScripts(f.store,()=>azure,async()=>{calls++;return {status:'failed'};});
  await assert.rejects(scripts.convert(current.key!,`in:${current.key}`,'200 g paneer'),/speech_conversion_interrupted/);assert.equal(calls,0);
  await assert.rejects(scripts.convert(current.key!,`in:${current.key}`,'500 g paneer'),/speech_source_changed/);
});

test('speech reviewer repairs changed quantities before TTS and caches the reviewed result',async t=>{
  const f=await fixture(t),current=input(f.store,'meaning','text','sample');let writes=0,reviews=0;
  const scripts=new SpeechScripts(f.store,()=>azure,async(_c,r)=>{
    if(r.text.format?.name==='kitchen_speech_review'){
      reviews++;return {status:'completed',outputText:JSON.stringify({approved:reviews===2,issues:reviews===1?['The amount changed from two hundred grams to three hundred grams.']:[]})};
    }
    writes++;if(writes===2)assert.ok(r.input[0].content.includes('The amount changed'));
    return {status:'completed',outputText:JSON.stringify({speech_hi:writes===1?'तीन सौ ग्राम पनीर चेक कर लीजिए।':'दो सौ ग्राम पनीर चेक कर लीजिए।'})};
  });
  f.adapter.speechScript=(key,source,text)=>scripts.convert(key,source,text);
  f.adapter.adapters.tts=async(_c,text)=>{f.counters.tts++;assert.equal(text,'दो सौ ग्राम पनीर चेक कर लीजिए।');return {file:f.file,httpStatus:200,requestId:undefined,requestCharacters:text.length};};
  await f.adapter.prepareNotice('meaning-notice',`in:${current.key}`,'Check paneer (200 g).');
  await f.adapter.prepareNotice('meaning-notice',`in:${current.key}`,'Check paneer (200 g).');
  assert.equal(writes,2);assert.equal(reviews,2);assert.equal(f.counters.tts,1);
  assert.deepEqual(f.store.events.filter(e=>e.kind==='speech_validation').map(e=>e.status),['rejected','approved']);
});

test('speech rejection or unknown review never reaches TTS or blindly retries a paid attempt',async t=>{
  const f=await fixture(t);input(f.store,'reject','text','sample');let calls=0;
  const scripts=new SpeechScripts(f.store,()=>azure,async(_c,r)=>{
    calls++;return {status:'completed',outputText:JSON.stringify(r.text.format?.name==='kitchen_speech_review'?{approved:false,issues:['Missing quantity and negation.']}:{speech_hi:'पनीर खरीदिए।'})};
  });
  f.adapter.speechScript=(k,s,x)=>scripts.convert(k,s,x);
  await assert.rejects(f.adapter.prepareNotice('rejected','source','Do not buy paneer (200 g).'),/speech_review_rejected/);
  await assert.rejects(f.adapter.prepareNotice('rejected','source','Do not buy paneer (200 g).'),/speech_review_rejected/);
  assert.equal(calls,4);assert.equal(f.counters.tts,0);
  let unknownCalls=0;
  const unknown=new SpeechScripts(f.store,()=>azure,async(_c,r)=>{unknownCalls++;return r.text.format?.name==='kitchen_speech_review'?{status:'unknown',reason:'timeout'}:{status:'completed',outputText:'{"speech_hi":"पनीर मत खरीदिए।"}'};});
  await assert.rejects(unknown.convert('unknown','source','Do not buy paneer.'),/speech_conversion_failed/);
  await assert.rejects(unknown.convert('unknown','source','Do not buy paneer.'),/speech_conversion_failed/);
  assert.equal(unknownCalls,2);
});

test('speech repairs invalid format once, shares concurrent work and refuses changed source',async t=>{
  const f=await fixture(t);let writes=0;
  const scripts=new SpeechScripts(f.store,()=>azure,async(_c,r)=>{
    if(r.text.format?.name==='kitchen_speech_review')return {status:'completed',outputText:'{"approved":true,"issues":[]}'};
    writes++;return {status:'completed',outputText:JSON.stringify({speech_hi:writes===1?'1kg चावल':'एक किलो चावल।'})};
  });
  const first=scripts.convert('format','source','1kg rice');
  await assert.rejects(scripts.convert('format','source','2kg rice'),/speech_source_changed/);
  assert.deepEqual(await Promise.all([first,scripts.convert('format','source','1kg rice')]),['एक किलो चावल।','एक किलो चावल।']);
  assert.equal(writes,2);
  await assert.rejects(scripts.convert('format','source','2kg rice'),/speech_source_changed/);
});

test('legacy completed speech is reused without regeneration or rewriting old evidence',async t=>{
  const f=await fixture(t),text='200 g paneer',key='legacy:devanagari';
  f.store.append({kind:'model_attempt',key,request:speechScriptRequest(azure.deployment,text)});
  f.store.append({kind:'model_result',key,status:'completed',outputText:'{"speech_hi":"200 ग्राम पनीर।"}'});
  const scripts=new SpeechScripts(f.store,()=>azure,async()=>{throw new Error('Must not call provider');});
  assert.equal(await scripts.convert('legacy','source',text),'200 ग्राम पनीर।');
});

test('voice pipeline retains original audio and transcript, encodes mono Opus, and sends each part once', async t => {
  const f = await fixture(t); const current = input(f.store, 'one');
  await Promise.all([f.receiver.drain(), f.receiver.drain()]); await f.receiver.drain();
  assert.deepEqual(f.counters, { stt: 1, tts: 1, upload: 1, model: 1, text: 1, audio: 1 });
  assert.equal((current.message as { type: string }).type, 'audio');
  assert.equal(conversationText(f.store.events, current), 'याद रखिए आम');
  const artifact = f.store.events.find(row => row.kind === 'artifact_saved' && row.artifactKind === 'outgoing_audio')!;
  const info = await probeAudio(mediaPath((artifact.file as typeof f.file).storageKey));
  assert.equal(info.codec, 'opus'); assert.equal(info.channels, 1);
  assert.equal(f.store.pending().length, 0);
  const safe = JSON.stringify(connectionEvidence(f.store.events));
  for (const value of ['याद रखिए आम', voice.apiKey, azure.apiKey, meta.accessToken]) assert.ok(!safe.includes(value));
});

test('voice and typed turns share context without rewriting audio as text; explicit text-only avoids TTS', async t => {
  const f = await fixture(t); const first = input(f.store, 'voice'); await f.receiver.drain();
  const typed = input(f.store, 'typed', 'text', 'text only: what did I say?');
  const request = buildModelRequest(azure, f.store.events, typed, true)!;
  assert.equal(request.max_output_tokens, 1024); assert.equal(request.input.length, 3);
  assert.equal(request.input[0].content, conversationText(f.store.events, first)); assert.ok(request.text.format);
  await f.receiver.drain();
  assert.equal(f.counters.model, 2); assert.equal(f.counters.text, 2); assert.equal(f.counters.tts, 1); assert.equal(f.counters.audio, 1);
});

test('partial reply recovery sends remaining audio without repeating text or generation', async t => {
  const f = await fixture(t); const current = input(f.store, 'partial');
  const reply = await f.adapter.reply(current);
  f.store.append({ kind: 'reply_attempt', key: current.key, recipient: meta.allowedSenders[0], ...reply });
  f.store.append({ kind: 'reply_result', key: current.key, status: 'accepted', messageId: 'previous-text' });
  assert.equal(f.store.pending().length, 1);
  await f.receiver.drain();
  assert.equal(f.counters.text, 0); assert.equal(f.counters.audio, 1); assert.equal(f.counters.model, 1); assert.equal(f.counters.tts, 1);
  await f.receiver.drain(); assert.equal(f.counters.audio, 1);
});

test('interrupted paid STT is not called again and produces an honest fallback', async t => {
  const f = await fixture(t); const current = input(f.store, 'interrupted');
  f.store.append({ kind: 'voice_stage_attempt', key: `${current.key}:stt`, sourceKey: current.key, stage: 'stt', request: {} });
  await f.receiver.drain();
  assert.equal(f.counters.stt, 0); assert.equal(f.counters.model, 0); assert.equal(f.counters.audio, 0); assert.equal(f.counters.text, 1);
  assert.ok(f.store.events.some(event => event.kind === 'voice_stage_result' && event.reason === 'voice_stage_interrupted'));
});

test('a TTS failure preserves the written model answer and cannot resend it on replay', async t => {
  const f = await fixture(t); input(f.store, 'tts-fail');
  f.adapter.adapters.tts = async () => { f.counters.tts++; throw new VoiceError('eleven_api_error', 401, 'missing_permissions'); };
  await f.receiver.drain(); await f.receiver.drain();
  assert.equal(f.counters.model, 1); assert.equal(f.counters.tts, 1); assert.equal(f.counters.text, 1); assert.equal(f.counters.audio, 0);
  const sent = f.store.events.find(row => row.kind === 'reply_attempt'); assert.ok(String(sent?.text).startsWith('Aapki baat samajh gayi.'));
});

test('oversized duration is retained as an original artifact but not transcribed or truncated', async t => {
  const f = await fixture(t); input(f.store, 'long');
  f.adapter.adapters.download = async () => ({ ...f.file, durationSeconds: 301 });
  await f.receiver.drain(); assert.equal(f.counters.stt, 0); assert.equal(f.counters.model, 0);
  assert.ok(f.store.events.some(row => row.kind === 'artifact_saved' && row.artifactKind === 'incoming_audio'));
  assert.ok(f.store.events.some(row => row.kind === 'reply_attempt' && String(row.text).includes('5 minutes')));
});

test('Meta media download refuses foreign URLs and checksum mismatches; send uses voice=true', async t => {
  const f = await fixture(t); let calls = 0;
  await assert.rejects(downloadAudio(meta, 'id', undefined, async () => { calls++; return new Response(JSON.stringify({ url: 'https://evil.example/audio' })); }), /invalid_media_url/);
  assert.equal(calls, 1);
  let n = 0;
  await assert.rejects(downloadAudio(meta, 'id', '0'.repeat(64), async () => {
    n++; return n === 1 ? new Response(JSON.stringify({ url: 'https://lookaside.fbsbx.com/file', mime_type: 'audio/wav' })) : new Response(new Uint8Array(readMedia(f.file)));
  }), /media_checksum_mismatch/);
  const result = await sendAudio(meta, meta.allowedSenders[0], 'audio-id', async (_url, options) => {
    assert.deepEqual(JSON.parse(options?.body as string).audio, { id: 'audio-id', voice: true });
    return new Response(JSON.stringify({ messages: [{ id: 'sent-audio' }] }));
  }); assert.equal(result.status, 'accepted');
});

test('ElevenLabs adapters use file STT and voice-specific TTS without leaking keys into payloads', async t => {
  const f = await fixture(t);
  const stt = await transcribe(voice, f.file, async (_url, options) => {
    const form = options?.body as FormData;
    assert.equal(form.get('model_id'), 'scribe_v2'); assert.equal(form.get('no_verbatim'), 'false'); assert.equal(form.get('diarize'), 'false');
    assert.ok(form.get('file') instanceof Blob); assert.equal((options?.headers as Record<string, string>)['xi-api-key'], voice.apiKey);
    return new Response(JSON.stringify({ text: 'नमस्ते', words: [] }));
  }); assert.equal(stt.text, 'नमस्ते');
  const tts = await synthesize(voice, 'नमस्ते', async (url, options) => {
    assert.ok(String(url).includes(voice.voiceId)); const body = options?.body as string;
    assert.ok(!body.includes(voice.apiKey)); assert.equal(JSON.parse(body).model_id, voice.ttsModel);
    return new Response(new Uint8Array(readMedia(f.file)), { headers: { 'content-type': 'audio/mpeg' } });
  }); assert.ok(tts.file.durationSeconds > 0);
  const uploaded = await uploadAudio(meta, await toVoiceOgg(f.file), async (_url, options) => {
    assert.equal((options?.body as FormData).get('messaging_product'), 'whatsapp'); return new Response(JSON.stringify({ id: 'upload-id' }));
  }); assert.equal(uploaded.mediaId, 'upload-id');
});

test('paired voice output validation preserves Hindi script and rejects malformed responses', async t => {
  const f = await fixture(t); const current = input(f.store, 'paired', 'text', 'Reply by voice');
  const request = buildModelRequest(azure, f.store.events, current, true)!;
  const response = (text: string) => new Response(JSON.stringify({ status: 'completed', output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] }] }));
  const valid = await generateAzure(azure, request, async () => response(JSON.stringify({ text: 'Hello', speech_hi: 'नमस्ते', output_mode: 'both' })));
  assert.equal(valid.replyInVoice, true); assert.equal(valid.speechText, 'नमस्ते'); assert.equal(valid.outputText, 'Hello');
  const invalid = await generateAzure(azure, request, async () => response(JSON.stringify({ text: 'Hello', speech_hi: 'English only', output_mode: 'both' })));
  assert.equal(invalid.status, 'failed');
});

test('media read verifies bytes and prevents path traversal', async t => {
  const f = await fixture(t); assert.throws(() => mediaPath('../settings.json'));
  writeFileSync(mediaPath(f.file.storageKey), Buffer.from('corrupt'));
  assert.throws(() => readMedia(f.file), /media_checksum_mismatch/);
});

test('ElevenLabs setup is CSRF protected and does not render saved keys', async t => {
  const f = await fixture(t); const settings = new Settings(f.directory, {}); settings.update({ elevenApiKey: voice.apiKey, elevenVoiceId: voice.voiceId });
  const server = createServer(); await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port, base = `http://127.0.0.1:${port}`;
  const handler = setupHandler(settings, f.store, port); server.on('request', (req, res) => { void handler(req, res); });
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const page = await (await fetch(base)).text(); assert.ok(!page.includes(voice.apiKey));
  const csrf = page.match(/name="csrf" value="([^"]+)"/)![1];
  const body = new URLSearchParams({ csrf, action: 'save_voice', elevenVoiceId: voice.voiceId });
  assert.equal((await fetch(base, { method: 'POST', body })).status, 403);
  assert.equal((await fetch(base, { method: 'POST', body, headers: { Origin: base }, redirect: 'manual' })).status, 303);
  assert.equal(settings.voice().apiKey, voice.apiKey);
});

test('female first-person normalization preserves quoted speakers, third-person gender, and quantities', () => {
  assert.equal(feminineFirstPerson('हाँ, समझ गया। मैं मदद कर सकता हूँ। मैं बताऊँगा।'), 'हाँ, समझ गई। मैं मदद कर सकती हूँ। मैं बताऊँगी।');
  const others = 'उन्होंने कहा, “मैं समझ गया। मैं कर सकता हूँ।” वह समझ गया। टमाटर दो किलो हैं।';
  assert.equal(feminineFirstPerson(others), others);
  assert.equal(feminineFirstPerson('Samajh gaya. Main kar sakta hoon.'), 'samajh gayi. Main kar sakti hoon.');
});

test('generated speech uses feminine forms while retaining the original model response for evidence', async t => {
  const f = await fixture(t); const current = input(f.store, 'feminine', 'text', 'Reply in Hindi voice');
  const request = buildModelRequest(azure, f.store.events, current, true)!;
  assert.ok(request.instructions.includes('feminine Hindi/Hinglish grammar'));
  const raw = JSON.stringify({ text: 'Understood.', speech_hi: 'समझ गया। मैं मदद कर सकता हूँ।', output_mode: 'both' });
  const result = await generateAzure(azure, request, async () => new Response(JSON.stringify({ status: 'completed', output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: raw }] }] })));
  assert.equal(result.speechText, 'समझ गई। मैं मदद कर सकती हूँ।'); assert.equal(result.grammarAdjusted, true);
  assert.ok(JSON.stringify(result.response).includes('समझ गया'));
});

test('output mode is per-message, with explicit text-only overriding audio mentions', () => {
  for (const [text, type, expected] of [
    ['Hello', 'text', false], ['नमस्ते', 'audio', true],
    ['Reply in voice: can you help me?', 'text', true],
    ['Abhi sirf text mein reply do, audio nahi chahiye', 'audio', false],
    ['अभी सिर्फ टेक्स्ट में जवाब देना। ऑडियो नहीं चाहिए।', 'audio', false],
    ['Thanks', 'text', false], ['Please send me a voice note', 'text', true],
    ['/text explain this', 'audio', false], ['/voice explain this', 'text', true],
  ] as const) assert.equal(requestedVoiceReply(text, type), expected);
});

test('normal typed input cannot be switched to audio by model output', async t => {
  const f = await fixture(t); const current = input(f.store, 'normal-text', 'text', 'Thanks');
  const request = buildModelRequest(azure, f.store.events, current, true)!;
  const result = await generateAzure(azure, request, async () => new Response(JSON.stringify({ status: 'completed', output: [{ type: 'message', role: 'assistant', content: [{
    type: 'output_text', text: JSON.stringify({ text: 'Shukriya!', speech_hi: 'शुक्रिया!', output_mode: 'both' }),
  }] }] })));
  assert.equal(result.replyInVoice, false); assert.equal(result.speechText, '');
  await f.receiver.drain(); assert.equal(f.counters.audio, 0); assert.equal(f.counters.tts, 0); assert.equal(f.counters.text, 1);
});

test('Devanagari in the written field is rejected rather than sent as Hinglish', async t => {
  const f = await fixture(t); const current = input(f.store, 'wrong-script', 'text', 'Reply in voice');
  const request = buildModelRequest(azure, f.store.events, current, true)!;
  const result = await generateAzure(azure, request, async () => new Response(JSON.stringify({ status: 'completed', output: [{ type: 'message', role: 'assistant', content: [{
    type: 'output_text', text: JSON.stringify({ text: 'मैं आपकी मदद कर सकती हूँ।', speech_hi: 'मैं आपकी मदद कर सकती हूँ।', output_mode: 'both' }),
  }] }] })));
  assert.equal(result.status, 'failed'); assert.equal(result.reason, 'azure_written_script_invalid');
});

test('three-mode routing normalizes mixed Hindi/English tokens and negation', () => {
  for (const [text, type, mode] of [
    ['Please reply only in voice', 'text', 'voice_only'],
    ['Only audio please', 'text', 'voice_only'],
    ['मुझे सिर्फ voice में जवाब देना', 'audio', 'voice_only'],
    ['मेरी बात का reply सिर्फ text में देना', 'audio', 'text_only'],
    ['केवल text mein reply do', 'audio', 'text_only'],
    ['सिर्फ़ text में ही जवाब देना', 'audio', 'text_only'],
    ['voice नहीं', 'audio', 'text_only'],
    ['voice मत भेजना', 'audio', 'text_only'],
    ['No text, only voice', 'text', 'voice_only'],
    ['Do not send text. Reply in voice.', 'text', 'voice_only'],
    ['Voice aur text dono mein reply do', 'text', 'both'],
    ['Reply in voice', 'text', 'both'],
    ['Thanks', 'text', 'text_only'], ['नमस्ते', 'audio', 'both'],
    ['/voice please', 'text', 'voice_only'], ['/both please', 'text', 'both'], ['/text please', 'audio', 'text_only'],
    ['What does "voice only" mean?', 'text', 'text_only'],
  ] as const) assert.equal(selectReplyMode(text, type).mode, mode, text);
  assert.ok(normalizeModeCommand('यह सही है').includes('सही'));
  assert.ok(normalizeModeCommand('voice नहीं').includes('no'));
});

test('voice-only sends no text, creates no text attempt, and remains available as context after acceptance', async t => {
  const f = await fixture(t); const first = input(f.store, 'voice-only', 'text', 'Please reply only in voice');
  await f.receiver.drain(); await f.receiver.drain();
  assert.equal(f.counters.text, 0); assert.equal(f.counters.audio, 1); assert.equal(f.store.pending().length, 0);
  assert.ok(!f.store.has('reply_attempt', first.key!)); assert.ok(!f.store.has('reply_result', first.key!));
  const ready = f.store.events.find(event => event.kind === 'reply_ready' && event.key === first.key)!.reply as { text: string; outputMode: string };
  assert.equal(ready.outputMode, 'voice_only');
  const followup = input(f.store, 'followup', 'text', 'What did you say?');
  const request = buildModelRequest(azure, f.store.events, followup, true)!;
  assert.equal(request.input.length, 3); assert.equal(request.input[1].content, ready.text);
  await f.receiver.drain(); assert.equal(f.counters.text, 1); assert.equal(f.counters.audio, 1);
});

test('mixed-script text-only voice request never synthesizes or uploads audio', async t => {
  const f = await fixture(t); const current = input(f.store, 'mixed-text-only');
  f.adapter.adapters.stt = async () => { f.counters.stt++; return { text: 'मेरे लिए सिर्फ text में जवाब देना', response: { language_code: 'hin' }, httpStatus: 200 }; };
  await f.receiver.drain();
  assert.equal(f.counters.stt, 1); assert.equal(f.counters.model, 1); assert.equal(f.counters.text, 1);
  assert.equal(f.counters.tts, 0); assert.equal(f.counters.upload, 0); assert.equal(f.counters.audio, 0);
  assert.equal(f.store.events.find(row => row.kind === 'reply_routing' && row.key === current.key)?.outputMode, 'text_only');
  assert.equal((current.message as { type: string }).type, 'audio');
});

test('voice-only media preparation failure produces an explicit text fallback rather than a false voice send', async t => {
  const f = await fixture(t); input(f.store, 'voice-only-failure', 'text', 'Only voice please');
  f.adapter.adapters.tts = async () => { throw new VoiceError('eleven_api_error', 429, 'quota_exceeded'); };
  await f.receiver.drain();
  assert.equal(f.counters.text, 1); assert.equal(f.counters.audio, 0);
  assert.ok(f.store.events.some(event => event.kind === 'reply_fallback' && event.reason === 'eleven_api_error'));
});

test('spoken-Hinglish contract fixes mode without sacrificing feminine self-reference or quoted/source text', async t => {
  const f = await fixture(t); const current = input(f.store, 'spoken-hinglish', 'text', 'Only voice: can you help me?');
  const request = buildModelRequest(azure, f.store.events, current, true)!;
  assert.ok(request.instructions.includes('everyday conversational Hinglish'));
  assert.ok(request.instructions.includes('not a formal announcement'));
  const result = await generateAzure(azure, request, async () => new Response(JSON.stringify({ status: 'completed', output: [{ type: 'message', role: 'assistant', content: [{
    type: 'output_text', text: JSON.stringify({ output_mode: 'voice_only', text: 'Haan, main help kar sakti hoon.', speech_hi: 'हाँ, मैं आपकी help कर सकता हूँ।' }),
  }] }] })));
  assert.equal(result.outputMode, 'voice_only'); assert.equal(result.speechText, 'हाँ, मैं आपकी help कर सकती हूँ।');
});

test('cook voice check-in reuses STT/TTS while the owner gets only the authorized notification', async t => {
  const f = await fixture(t);
  const now = Math.floor(Date.now() / 1000) * 1000;
  const roles = new ParticipantRoles(f.store, () => meta, () => now); await roles.initialize(); await roles.bindCook('10000000002', true);
  const ownerMessage={id:'owner-window',from:meta.allowedSenders[0],type:'text',text:{body:'Ready'},timestamp:String(now/1000)};
  const ownerInput=f.store.append({kind:'message_received',key:`${meta.phoneNumberId}:owner-window`,phoneNumberId:meta.phoneNumberId,message:ownerMessage,...roles.stamp(ownerMessage)});
  f.store.append({ kind: 'reply_skipped', key: ownerInput.key, reason: 'fixture' });
  let ownerNotices = 0, cookText = 0, cookAudio = 0, modelCalls = 0;
  const checkins = new CookCheckins(f.store, roles, async (_config, to) => {
    assert.equal(to, meta.allowedSenders[0]); ownerNotices++; return { status: 'accepted', messageId: 'notice' };
  });
  const ai = new AzureReply(f.store, () => azure, async () => { modelCalls++; return { status: 'failed' }; }, (event, text) => checkins.handle(event, text));
  const voiceEngine = new VoiceReply(f.store, () => voice, () => roles.configuration(), ai, {
    ...f.adapter.adapters, stt: async () => ({ text: 'check in', response: { text: 'check in' }, httpStatus: 200 }),
  });
  const message = { id: 'cook-audio', from: '10000000002', type: 'audio', timestamp: String(now / 1000), audio: { id: 'media-id' } };
  f.store.append({ kind: 'message_received', key: `${meta.phoneNumberId}:cook-audio`, phoneNumberId: meta.phoneNumberId, message, ...roles.stamp(message) });
  const receiver = new Receiver(f.store, () => roles.configuration(), async (_config, to) => {
    assert.equal(to, '10000000002'); cookText++; return { status: 'accepted', messageId: 'cook-text' };
  }, event => voiceEngine.reply(event), { enabled: () => true, sender: async (_config, to) => {
    assert.equal(to, '10000000002'); cookAudio++; return { status: 'accepted', messageId: 'cook-audio-out' };
  } }, roles);
  await receiver.drain(); await receiver.drain();
  assert.deepEqual({ ownerNotices, cookText, cookAudio, modelCalls }, { ownerNotices: 1, cookText: 1, cookAudio: 1, modelCalls: 0 });
});
