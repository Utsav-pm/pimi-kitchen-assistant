import type { VoiceConfig } from './config.ts';
import { limitedBody, loadMedia, saveMedia, VoiceError } from './media.ts';
import type { MediaFile } from './media.ts';

export async function supportedSpeechLanguages(config:VoiceConfig,fetcher:typeof fetch=fetch):Promise<string[]>{
  if(!config.enabled||!config.apiKey)return [];
  const response=await fetcher('https://api.elevenlabs.io/v1/models',{headers:{'xi-api-key':config.apiKey},redirect:'error',signal:AbortSignal.timeout(8000)});await requireSuccess(response);
  const rows=JSON.parse((await limitedBody(response,512*1024)).toString('utf8'));
  const model=Array.isArray(rows)?rows.find((r:any)=>r.model_id===config.ttsModel&&r.can_do_text_to_speech!==false):undefined;
  return Array.isArray(model?.languages)?[...new Set<string>(model.languages.map((l:any)=>l.language_id).filter((v:any)=>typeof v==='string'&&/^[a-z]{2,3}(-[A-Za-z]{2,4})?$/.test(v)))]:[];
}

async function requireSuccess(response: Response): Promise<void> {
  if (response.ok) return;
  let code: string | undefined;
  try {
    const data = await response.json() as { detail?: { status?: string } };
    if (typeof data.detail?.status === 'string' && /^[a-zA-Z0-9_-]{1,80}$/.test(data.detail.status)) code = data.detail.status;
  } catch { /* No raw provider error text in diagnostics. */ }
  throw new VoiceError('eleven_api_error', response.status, code);
}
export async function transcribe(config: VoiceConfig, file: MediaFile, fetcher: typeof fetch = fetch, root?: string) {
  const form = new FormData();
  form.set('file', new Blob([new Uint8Array(await loadMedia(file, root))], { type: file.mimeType }), 'voice-note.audio');
  form.set('model_id', config.sttModel); form.set('diarize', 'false'); form.set('tag_audio_events', 'false');
  form.set('no_verbatim', 'false'); form.set('timestamps_granularity', 'word');
  // Auto language detection preserves Hindi/English code mixing; never ask STT to translate.
  const response = await fetcher('https://api.elevenlabs.io/v1/speech-to-text', { method: 'POST', headers: { 'xi-api-key': config.apiKey }, body: form,
    redirect: 'error', signal: AbortSignal.timeout(90000) });
  await requireSuccess(response);
  const body = JSON.parse((await limitedBody(response, 2 * 1024 * 1024)).toString('utf8')) as Record<string, unknown>;
  if (typeof body.text !== 'string' || !body.text.trim()) throw new VoiceError('empty_transcript');
  return { text: body.text, response: body, httpStatus: response.status };
}
export async function synthesize(config: VoiceConfig, text: string, fetcher: typeof fetch = fetch, root?: string) {
  if (!text.trim() || text.length > 3000 || !/^[a-zA-Z0-9_-]{1,100}$/.test(config.voiceId)) throw new VoiceError('invalid_speech_script');
  const response = await fetcher(`https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(config.voiceId)}?output_format=mp3_44100_128`, {
    method: 'POST', headers: { 'xi-api-key': config.apiKey, 'Content-Type': 'application/json' }, redirect: 'error',
    body: JSON.stringify({ text, model_id: config.ttsModel, voice_settings: { stability: 0.5, similarity_boost: 0.75, style: 0, speed: 1, use_speaker_boost: true } }),
    signal: AbortSignal.timeout(60000),
  });
  await requireSuccess(response);
  const file = await saveMedia(await limitedBody(response), 'mp3', 'audio/mpeg', root);
  return { file, httpStatus: response.status, requestId: response.headers.get('request-id') || undefined, requestCharacters: text.length };
}
