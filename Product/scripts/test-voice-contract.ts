import { randomUUID } from 'node:crypto';
import { loadEnvironment, privateDirectory, Settings } from '../src/config.ts';
import { PostgresStore } from '../src/postgres.ts';
import { buildModelRequest, voicePromptVersion } from '../src/ai-reply.ts';
import { generateAzure } from '../src/azure.ts';
import type { JournalEvent } from '../src/journal.ts';

// Explicit approved paid regression probes; synthetic inputs, no WhatsApp or TTS calls.
loadEnvironment();
const settings = new Settings(privateDirectory());
let store: PostgresStore | undefined;
try {
  store = await PostgresStore.open(settings.databaseUrl());
  const config = settings.azure();
  for (const [inputType, text, expectedMode] of [
    ['text', 'Reply only in voice: can you help me?', 'voice_only'],
    ['audio', 'मेरे इस message का reply सिर्फ text में देना। पिछले जवाब में क्या कहा था?', 'text_only'],
    ['text', 'Thanks', 'text_only'],
    ['audio', 'नमस्ते, क्या तुम मेरी help कर सकती हो?', 'both'],
    ['text', 'Please reply in both voice and text: can you help me?', 'both'],
  ] as const) {
    const key = `voice-contract:${randomUUID()}`;
    const at = new Date().toISOString();
    const current: JournalEvent = { kind: 'message_received', key, at, phoneNumberId: 'test-account',
      message: { from: 'test-owner', type: inputType, ...(inputType === 'text' ? { text: { body: text } } : { audio: { id: 'synthetic' } }) } };
    const events: JournalEvent[] = [
      { kind: 'message_received', key: 'prior', at, phoneNumberId: 'test-account', message: { from: 'test-owner', type: 'text', text: { body: 'Please reply in voice.' } } },
      { kind: 'reply_attempt', key: 'prior', at, origin: 'azure', text: 'Haan, main aapki madad kar sakti hoon.' },
      { kind: 'reply_result', key: 'prior', at, status: 'accepted' }, current,
      ...(inputType === 'audio' ? [{ kind: 'artifact_saved', key: `${key}:transcript`, sourceKey: key, artifactKind: 'transcript', text, at }] : []),
    ];
    const request = buildModelRequest(config, events, current, true)!;
    await store.append({ kind: 'model_attempt', key, purpose: 'voice_contract_test', endpoint: config.endpoint, deployment: config.deployment, promptVersion: voicePromptVersion, request, attempt: 1 });
    const result = await generateAzure(config, request);
    await store.append({ kind: 'model_result', key, ...result });
    const romanWritten = !!result.outputText && !/[\u0900-\u097f]/.test(result.outputText);
    const modeMatches = result.outputMode === expectedMode;
    console.log(JSON.stringify({ inputType, expectedMode, status: result.status, reason: result.reason, romanWritten, modeMatches,
      hindiSpeechPresent: !!result.speechText && /[\u0900-\u097f]/.test(result.speechText),
      englishInSpeech: !!result.speechText && /[a-zA-Z]{2,}/.test(result.speechText), durationMs: result.durationMs }));
    if (result.status !== 'completed' || !romanWritten || !modeMatches) { process.exitCode = 1; break; }
  }
} catch { console.error('Voice contract probe failed; inspect private model evidence.'); process.exitCode = 1; }
finally { await store?.close(); }
