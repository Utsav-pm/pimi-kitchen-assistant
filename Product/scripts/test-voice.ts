import { randomUUID } from 'node:crypto';
import { loadEnvironment, privateDirectory, Settings } from '../src/config.ts';
import { PostgresStore } from '../src/postgres.ts';
import { AzureReply } from '../src/ai-reply.ts';
import { VoiceReply } from '../src/voice-reply.ts';
import { synthesize, transcribe } from '../src/elevenlabs.ts';
import { toVoiceOgg, VoiceError } from '../src/media.ts';

// Explicit approved paid TTS/STT probe. Receiver must be stopped; no WhatsApp message is sent.
loadEnvironment();
const settings = new Settings(privateDirectory());
let store: PostgresStore | undefined;
try {
  store = await PostgresStore.open(settings.databaseUrl());
  const voice = settings.voice();
  const engine = new VoiceReply(store, () => voice, () => settings.config(), new AzureReply(store, () => settings.azure()));
  const key = `voice-probe:${randomUUID()}`;
  const script = 'नमस्ते, मैं आपकी रसोई सहायक हूँ। प्याज़ हैं, लेकिन टमाटर नहीं हैं।';
  const tts = await engine.stage(key, null, 'tts', { text: script, model: voice.ttsModel, voiceId: voice.voiceId }, () => synthesize(voice, script));
  await store.append({ kind: 'artifact_saved', key: `${key}:tts-source`, sourceKey: key, artifactKind: 'tts_source', version: 1, file: tts.file });
  const ogg = await engine.stage(key, null, 'encode', { file: tts.file }, () => toVoiceOgg(tts.file));
  await store.append({ kind: 'artifact_saved', key: `${key}:ogg`, sourceKey: key, artifactKind: 'outgoing_audio', version: 1, file: ogg });
  const stt = await engine.stage(key, null, 'stt', { file: ogg, model: voice.sttModel }, () => transcribe(voice, ogg));
  await store.append({ kind: 'artifact_saved', key: `${key}:transcript`, sourceKey: key, artifactKind: 'transcript', version: 1, text: stt.text, metadata: stt.response });
  console.log(JSON.stringify({ completed: true, profile: voice.voiceName, ttsHttp: tts.httpStatus, sttHttp: stt.httpStatus,
    durationSeconds: ogg.durationSeconds, outputFormat: 'mono OGG/Opus', language: stt.response.language_code,
    greetingRecognized: stt.text.includes('नमस्ते'), negationRecognized: stt.text.includes('नहीं') }));
} catch (error) {
  console.error(JSON.stringify({ completed: false, reason: error instanceof VoiceError ? error.reason : 'voice_probe_failed',
    httpStatus: error instanceof VoiceError ? error.httpStatus : undefined, providerCode: error instanceof VoiceError ? error.providerCode : undefined }));
  process.exitCode = 1;
} finally { await store?.close(); }
