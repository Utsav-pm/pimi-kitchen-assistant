import type { RuntimeConfig, VoiceConfig } from './config.ts';
import type { EventStore } from './store.ts';
import type { JournalEvent } from './journal.ts';
import { AzureReply, conversationText } from './ai-reply.ts';
import { routingVersion, selectReplyMode, sendsVoice } from './reply-mode.ts';
import type { ReplyMode } from './reply-mode.ts';
import type { ReplyContent } from './ai-reply.ts';
import { downloadAudio, uploadAudio } from './meta.ts';
import { transcribe, synthesize } from './elevenlabs.ts';
import { maxVoiceSeconds, loadMedia, toVoiceOgg, VoiceError } from './media.ts';
import type { MediaFile } from './media.ts';

type Stage = 'download' | 'stt' | 'tts' | 'encode' | 'upload';
export type VoiceAdapters = { download: typeof downloadAudio; stt: typeof transcribe; tts: typeof synthesize; encode: typeof toVoiceOgg; upload: typeof uploadAudio };
export type RetryPolicy = { attempts: number; baseDelayMs: number; budgetMs: number };
// Three tries, about 1.2 s of backoff, and a total budget measured from the first try so a slow
// deadline is never retried: it would very likely time out again while holding the reply lane.
const retryPolicy: RetryPolicy = { attempts: 3, baseDelayMs: 400, budgetMs: 20_000 };
// Deny by default. A reason absent from this list is a definite failure however it arrived.
const transientReasons = new Set(['voice_timeout', 'voice_processing_error', 'audio_conversion_timeout',
  'media_checksum_mismatch', 'durable_media_unavailable', 'invalid_media_upload_response']);
const transientStatuses = new Set([408, 425, 429]);
function transient(failure: VoiceError): boolean {
  if (typeof failure.httpStatus === 'number') return failure.httpStatus >= 500 || transientStatuses.has(failure.httpStatus);
  return transientReasons.has(failure.reason);
}
function retrySafe(failure: VoiceError): boolean {
  return (typeof failure.httpStatus === 'number' && failure.httpStatus >= 500) ||
    ['voice_timeout', 'voice_processing_error'].includes(failure.reason);
}
export class VoiceReply {
  readonly store: EventStore; readonly config: () => VoiceConfig; readonly meta: () => RuntimeConfig; readonly ai: AzureReply;
  readonly adapters: VoiceAdapters;
  admission?: (event: JournalEvent) => Promise<ReplyContent | undefined>;
  speechScript?: (key:string,sourceMessageId:string,text:string)=>Promise<string>;
  retry: RetryPolicy = { ...retryPolicy };
  wait: (ms: number) => Promise<void> = ms => new Promise(resolve => setTimeout(resolve, ms));
  constructor(store: EventStore, config: () => VoiceConfig, meta: () => RuntimeConfig, ai: AzureReply,
    adapters: VoiceAdapters = { download: downloadAudio, stt: transcribe, tts: synthesize, encode: toVoiceOgg, upload: uploadAudio }) {
    this.store = store; this.config = config; this.meta = meta; this.ai = ai; this.adapters = adapters;
  }
  async stage<T>(sourceKey: string, sourceMessageId: string | null, stage: Stage, request: object, operation: () => Promise<T>): Promise<T> {
    const key = `${sourceKey}:${stage}`;
    const previous = this.store.events.find(event => event.kind === 'voice_stage_result' && event.key === key);
    if (previous) {
      if (previous.status !== 'completed') throw new VoiceError(String(previous.reason || 'voice_stage_failed'));
      return previous.result as T;
    }
    if (this.store.has('voice_stage_attempt', key)) {
      if (!['download', 'encode', 'upload'].includes(stage) || this.store.has('voice_stage_resumed', key)) {
        await this.store.append({ kind: 'voice_stage_result', key, sourceKey, stage, status: 'unknown', reason: 'voice_stage_interrupted' });
        throw new VoiceError('voice_stage_interrupted');
      }
      await this.store.append({ kind: 'voice_stage_resumed', key, sourceKey, stage });
    } else await this.store.append({ kind: 'voice_stage_attempt', key, sourceKey, sourceMessageId, stage, request, attempt: 1 });
    const start = performance.now();
    for (let attempt = 1; ; attempt++) {
      try {
        const result = await operation();
        await this.store.append({ kind: 'voice_stage_result', key, sourceKey, stage, status: 'completed', result, attempt, durationMs: Math.round(performance.now() - start) });
        return result;
      } catch (error) {
        const failure = error instanceof VoiceError ? error : new VoiceError(error instanceof Error && error.name === 'TimeoutError' ? 'voice_timeout' : 'voice_processing_error');
        const delayMs = this.retry.baseDelayMs * 2 ** (attempt - 1);
        // The recorded classification never widens with the attempt count: a stage that spent its
        // budget and still failed is unfinished work, not a definite rejection.
        if (attempt >= this.retry.attempts || !transient(failure) || performance.now() - start + delayMs > this.retry.budgetMs) {
          await this.store.append({ kind: 'voice_stage_result', key, sourceKey, stage, status: retrySafe(failure) ? 'unknown' : 'failed',
            reason: failure.reason, httpStatus: failure.httpStatus, providerCode: failure.providerCode, attempt, durationMs: Math.round(performance.now() - start) });
          throw failure;
        }
        // Each retry takes its own ledger key: the store is unique per (kind, key).
        await this.store.append({ kind: 'voice_stage_retry', key: `${key}:retry:${attempt}`, stageKey: key, sourceKey, stage, attempt, nextAttempt: attempt + 1,
          reason: failure.reason, httpStatus: failure.httpStatus, delayMs: Math.round(delayMs) });
        await this.wait(delayMs);
      }
    }
  }
  async artifact(sourceKey: string, kind: string, file?: MediaFile, text?: string, metadata?: object): Promise<string> {
    const key = `${sourceKey}:${kind}:1`;
    if (!this.store.has('artifact_saved', key)) await this.store.append({ kind: 'artifact_saved', key, sourceKey, sourceMessageId: `in:${sourceKey}`, artifactKind: kind, version: 1, file, text, metadata });
    return key;
  }
  async reply(current: JournalEvent): Promise<ReplyContent> {
    const key = current.key!;
    const ready = this.store.events.find(event => event.kind === 'reply_ready' && event.key === key);
    if (ready) return ready.reply as ReplyContent;
    const denied = await this.admission?.(current);
    if (denied) return { ...denied, outputMode: 'text_only' };
    const live = this.config();
    let plan = this.store.events.find(event => event.kind === 'reply_plan' && event.key === key);
    if (!live.enabled && !plan) return this.ai.reply(current);
    if (!plan) plan = await this.store.append({ kind: 'reply_plan', key, voiceId: live.voiceId, voiceName: live.voiceName, sttModel: live.sttModel, ttsModel: live.ttsModel });
    const config: VoiceConfig = { ...live, voiceId: String(plan.voiceId), voiceName: String(plan.voiceName), sttModel: String(plan.sttModel), ttsModel: String(plan.ttsModel) };
    const message = current.message as { type: string; from: string; audio?: { id?: string; sha256?: string } };
    let reply: ReplyContent;
    try {
      if (!this.meta().allowedSenders.includes(message.from)) throw new VoiceError('sender_not_allowed');
      if (message.type === 'audio') {
        if (!message.audio?.id) throw new VoiceError('invalid_media_id');
        const original = await this.stage(key, `in:${key}`, 'download', { mediaId: message.audio.id }, () => this.adapters.download(this.meta(), message.audio!.id!, message.audio?.sha256));
        await this.artifact(key, 'incoming_audio', original);
        if (original.durationSeconds > maxVoiceSeconds) throw new VoiceError('voice_too_long');
        await loadMedia(original);
        const transcript = await this.stage(key, `in:${key}`, 'stt', { model: config.sttModel, file: original, verbatim: true }, () => this.adapters.stt(config, original));
        await this.artifact(key, 'transcript', undefined, transcript.text, transcript.response);
        if (transcript.text.length > 6000) throw new VoiceError('transcript_too_long');
      }
      const selected = selectReplyMode(conversationText(this.store.events, current) || '', message.type);
      const previousRouting = this.store.events.find(event => event.kind === 'reply_routing' && event.key === key);
      const outputMode = ['text_only', 'voice_only', 'both'].includes(String(previousRouting?.outputMode)) ? previousRouting!.outputMode as ReplyMode : selected.mode;
      if (!previousRouting) await this.store.append({ kind: 'reply_routing', key, inputType: message.type, outputMode,
        voiceRequested: sendsVoice(outputMode), reason: selected.reason, routingVersion });
      reply = await this.ai.reply(current, true, outputMode);
      const generatedOrWorkflow = reply.origin === 'azure' || reply.origin === 'workflow';
      reply = { ...reply, outputMode: generatedOrWorkflow ? outputMode : 'text_only', replyInVoice: sendsVoice(outputMode) && generatedOrWorkflow };
      if (reply.origin === 'azure_fallback') reply.text = 'Maaf kijiye, main abhi poora jawab nahi bana paayi. Aapka message save hai. Kripya dobara bhejiye.';
      if (generatedOrWorkflow && /[\u0900-\u097f]/.test(reply.text)) throw new VoiceError('written_script_invalid');
      if (generatedOrWorkflow && sendsVoice(outputMode)) {
        if (this.speechScript) reply.speechText=await this.speechScript(key,`in:${key}`,reply.text);
        if (!reply.speechText) throw new VoiceError('missing_speech_script');
        await this.artifact(key, 'tts_script', undefined, reply.speechText, { voiceId: config.voiceId, model: config.ttsModel,
          grammar: 'feminine-first-person-v1', grammarAdjusted: reply.grammarAdjusted === true });
        const tts = await this.stage(key, `in:${key}`, 'tts', { model: config.ttsModel, voiceId: config.voiceId, text: reply.speechText }, () => this.adapters.tts(config, reply.speechText!));
        await this.artifact(key, 'tts_source', tts.file);
        const audio = await this.stage(key, `in:${key}`, 'encode', { file: tts.file, codec: 'opus', channels: 1 }, () => this.adapters.encode(tts.file));
        const artifactId = await this.artifact(key, 'outgoing_audio', audio);
        await loadMedia(audio);
        const uploaded = await this.stage(key, `in:${key}`, 'upload', { file: audio }, () => this.adapters.upload(this.meta(), audio));
        reply = { ...reply, audioMediaId: uploaded.mediaId, audioArtifactId: artifactId };
      }
    } catch (error) {
      if (!(error instanceof VoiceError)) throw error; // Persistence errors must not become successful fallbacks.
      const limit = ['voice_too_long', 'media_too_large', 'transcript_too_long'].includes(error.reason);
      reply = { text: limit ? 'Kripya chhota voice note bhejiye: 5 minutes, 16 MB aur 6,000 transcript characters tak. Maine baat ko kaata ya us par koi action nahi liya.' :
        'Maaf kijiye, voice reply poora nahi ho paaya. Aapka message save hai. Kripya chhota voice note dobara bhejiye ya text mein likhiye.', origin: 'voice_fallback', outputMode: 'text_only' };
      // If a valid written answer already exists, keep it rather than replacing it with a generic TTS error.
      const committed = this.store.events.find(event => event.kind === 'kitchen_commit' && event.sourceKey === key)?.reply as ReplyContent | undefined;
      if (committed) reply = { ...committed, text: `${committed.text}\nIs baar voice version nahi ban paaya.`, outputMode: 'text_only' };
      const model = this.store.events.find(event => event.kind === 'model_result' && event.key === key && event.status === 'completed');
      if (typeof model?.outputText === 'string' && !/[\u0900-\u097f]/.test(model.outputText)) reply = { text: model.outputText.length <= 2800 ? `${model.outputText}\n\nIs baar voice version nahi ban paaya.` : model.outputText, origin: 'azure', modelRunKey: key, outputMode: 'text_only' };
      if (!this.store.has('reply_fallback', key)) await this.store.append({ kind: 'reply_fallback', key, reason: error.reason, outputMode: 'text_only' });
    }
    await this.store.append({ kind: 'reply_ready', key, reply });
    return reply;
  }
  async prepareNotice(key: string, sourceMessageId: string, text: string): Promise<{ mediaId: string; artifactId: string }> {
    const live = this.config();
    if (!live.enabled) throw new VoiceError('voice_disabled');
    const speech=this.speechScript ? await this.speechScript(key,sourceMessageId,text) : text;
    const previousTts=this.store.events.find(e=>e.kind==='voice_stage_attempt' && e.key===`${key}:tts`);
    if (previousTts && (previousTts.request as {text?:string})?.text!==speech) throw new VoiceError('speech_source_changed');
    let plan = this.store.events.find(e => e.kind === 'notice_voice_plan' && e.key === key);
    if (!plan) plan = await this.store.append({ kind: 'notice_voice_plan', key, voiceId: live.voiceId, ttsModel: live.ttsModel });
    const config = { ...live, voiceId: String(plan.voiceId), ttsModel: String(plan.ttsModel) };
    const tts = await this.stage(key, sourceMessageId, 'tts', { voiceId: config.voiceId, text: speech, model: config.ttsModel }, () => this.adapters.tts(config,speech));
    const audio = await this.stage(key, sourceMessageId, 'encode', { file: tts.file }, () => this.adapters.encode(tts.file));
    const artifactId = `${key}:outgoing_audio`;
    if (!this.store.has('artifact_saved',artifactId)) await this.store.append({kind:'artifact_saved',key:artifactId,sourceKey:key,sourceMessageId,
      artifactKind:'outgoing_audio',version:1,file:audio,text:speech});
    await loadMedia(audio);
    const uploaded = await this.stage(key, sourceMessageId, 'upload', { file: audio }, () => this.adapters.upload(this.meta(),audio));
    return {mediaId:uploaded.mediaId,artifactId};
  }
}
