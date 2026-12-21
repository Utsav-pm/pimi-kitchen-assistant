import type { RuntimeConfig } from './config.ts';
import { createHash } from 'node:crypto';
import { limitedBody, loadMedia, saveMedia, saveImage, saveVideo, VoiceError } from './media.ts';
import type { MediaFile } from './media.ts';
import type { ReplyButton } from './households.ts';

export async function sendButtons(config:RuntimeConfig,recipient:string,text:string,buttons:ReplyButton[],fetcher:typeof fetch=fetch):Promise<SendResult> {
  if (!buttons.length || buttons.length>3 || text.length>1024 || new Set(buttons.map(b=>b.id)).size!==buttons.length ||
    buttons.some(b=>!b.id || b.id.length>256 || !b.title.trim() || [...b.title].length>20)) throw new Error('Invalid interactive message.');
  return sendMessage(config,{to:recipient,type:'interactive',interactive:{type:'button',body:{text},
    action:{buttons:buttons.map(b=>({type:'reply',reply:b}))}}},fetcher);
}

export async function sendChoices(config:RuntimeConfig,recipient:string,text:string,choices:{id:string;title:string}[],fetcher:typeof fetch=fetch,replyTo?:string):Promise<SendResult>{
  if(!choices.length||choices.length>10||text.length>1024||new Set(choices.map(c=>c.id)).size!==choices.length||choices.some(c=>!c.id||c.id.length>200||!c.title.trim()||c.title.length>200))throw Error('invalid_choices');
  const buttons=choices.length<=3&&choices.every(c=>[...c.title].length<=20);
  const longLabels=!buttons&&choices.some(c=>[...c.title].length>24);
  const body=longLabels?`${text}\n${choices.map((c,i)=>`${i+1}. ${c.title}`).join('\n')}`:text;
  if(body.length>1024)throw Error('choice_labels_need_shorter_menu');
  const interactive=buttons?{type:'button',body:{text},action:{buttons:choices.map(c=>({type:'reply',reply:c}))}}:
    {type:'list',body:{text:body},action:{button:'Select',sections:[{rows:choices.map((c,i)=>({id:c.id,title:longLabels?`${i+1}. ${[...c.title].slice(0,20).join('')}`:c.title,...c.title.length>24?{description:c.title.slice(0,72)}:{}}))}]}};
  return sendMessage(config,{to:recipient,type:'interactive',interactive,...replyTo?{context:{message_id:replyTo}}:{}},fetcher);
}
export async function sendReaction(config:RuntimeConfig,recipient:string,messageId:string,emoji:string,fetcher:typeof fetch=fetch):Promise<SendResult>{
  if(!messageId||messageId.length>300||!['👍','👌','✅','❤️','🙏',''].includes(emoji))throw Error('invalid_reaction');
  return sendMessage(config,{to:recipient,type:'reaction',reaction:{message_id:messageId,emoji}},fetcher);
}
export async function sendContextText(config:RuntimeConfig,recipient:string,text:string,replyTo?:string,fetcher:typeof fetch=fetch):Promise<SendResult>{
  if(!text.trim()||text.length>4096)throw Error('invalid_message');
  return sendMessage(config,{to:recipient,type:'text',text:{body:text},...replyTo?{context:{message_id:replyTo}}:{}},fetcher);
}

export type SendResult = {
  status: 'accepted' | 'failed' | 'unknown';
  messageId?: string;
  httpStatus?: number;
  errorCode?: number;
  errorSubcode?: number;
  reason?: 'invalid_configuration' | 'provider_error' | 'invalid_response' | 'timeout' | 'network_error';
  durationMs?: number;
};

// This is a read/typing acknowledgement, not an outgoing chat message. No message ID is returned.
export async function sendTyping(config:RuntimeConfig,messageId:string,fetcher:typeof fetch=fetch,signal?:AbortSignal):Promise<SendResult> {
  return sendReadFeedback(config,messageId,true,fetcher,signal);
}

// Per-input receipts do not start/refresh the chat's typing indicator.
export async function sendRead(config:RuntimeConfig,messageId:string,fetcher:typeof fetch=fetch,signal?:AbortSignal):Promise<SendResult> {
  return sendReadFeedback(config,messageId,false,fetcher,signal);
}

async function sendReadFeedback(config:RuntimeConfig,messageId:string,typing:boolean,fetcher:typeof fetch,signal?:AbortSignal):Promise<SendResult> {
  const started=performance.now(),timed=(r:SendResult)=>({...r,durationMs:Math.round(performance.now()-started)});
  if(!/^wamid\.[a-zA-Z0-9_+/=-]+$/.test(messageId)||!/^\d+$/.test(config.phoneNumberId)||!/^v\d+\.\d+$/.test(config.graphVersion)||!config.accessToken)
    return timed({status:'failed',reason:'invalid_configuration'});
  let httpStatus:number|undefined;
  try{
    const response=await fetcher(`https://graph.facebook.com/${config.graphVersion}/${config.phoneNumberId}/messages`,{
      method:'POST',redirect:'error',headers:{Authorization:`Bearer ${config.accessToken}`,'Content-Type':'application/json'},
      body:JSON.stringify({messaging_product:'whatsapp',status:'read',message_id:messageId,...typing?{typing_indicator:{type:'text'}}:{}}),
      signal:signal?AbortSignal.any([signal,AbortSignal.timeout(3000)]):AbortSignal.timeout(3000)});
    httpStatus=response.status;
    const body=await response.json() as {success?:boolean;error?:{code?:number;error_subcode?:number}};
    if(response.ok&&body.success===true)return timed({status:'accepted',httpStatus});
    return timed({status:response.ok||response.status>=500?'unknown':'failed',httpStatus,errorCode:body.error?.code,errorSubcode:body.error?.error_subcode,
      reason:response.ok?'invalid_response':'provider_error'});
  }catch(error){return timed({status:'unknown',httpStatus,reason:error instanceof Error&&error.name==='TimeoutError'?'timeout':'network_error'});}
}

export async function sendText(
  config: RuntimeConfig,
  recipient: string,
  text: string,
  fetcher: typeof fetch = fetch,
): Promise<SendResult> {
  return sendMessage(config, { to: recipient, type: 'text', text: { body: text } }, fetcher);
}

// Meta's sample template can initiate the test without assuming an open service window.
export const connectionTemplate = { name: 'hello_world', language: { code: 'en_US' } };

export async function sendConnectionTemplate(
  config: RuntimeConfig,
  recipient: string,
  fetcher: typeof fetch = fetch,
): Promise<SendResult> {
  return sendMessage(config, { to: recipient, type: 'template', template: connectionTemplate }, fetcher);
}

export async function sendAudio(config: RuntimeConfig, recipient: string, mediaId: string, fetcher: typeof fetch = fetch, replyTo?:string): Promise<SendResult> {
  return sendMessage(config, { to: recipient, type: 'audio', audio: { id: mediaId, voice: true },...replyTo?{context:{message_id:replyTo}}:{} }, fetcher);
}

export async function downloadAudio(config: RuntimeConfig, mediaId: string, expectedHash?: string, fetcher: typeof fetch = fetch, root?: string, image:boolean|'video'=false): Promise<MediaFile> {
  if (!/^[a-zA-Z0-9_-]+$/.test(mediaId)) throw new VoiceError('invalid_media_id');
  const metadata = await fetcher(`https://graph.facebook.com/${config.graphVersion}/${encodeURIComponent(mediaId)}?phone_number_id=${config.phoneNumberId}`,
    { headers: { Authorization: `Bearer ${config.accessToken}` }, redirect: 'error', signal: AbortSignal.timeout(15000) });
  if (!metadata.ok) throw new VoiceError('meta_media_lookup_failed', metadata.status);
  const data = await metadata.json() as { url?: string; mime_type?: string; file_size?: number; sha256?: string };
  if ((data.file_size || 0) > 16 * 1024 * 1024) throw new VoiceError('media_too_large');
  let url: URL;
  try { url = new URL(data.url || ''); } catch { throw new VoiceError('invalid_media_url'); }
  if (url.protocol !== 'https:' || url.username || url.password || url.port ||
      !(/^(?:lookaside\.fbsbx\.com|lookaside\.facebook\.com)$/.test(url.hostname) || /\.(?:fbcdn\.net|whatsapp\.net)$/.test(url.hostname))) throw new VoiceError('invalid_media_url');
  const response = await fetcher(url.href, { headers: { Authorization: `Bearer ${config.accessToken}` }, redirect: 'error', signal: AbortSignal.timeout(30000) });
  if (!response.ok) throw new VoiceError('meta_media_download_failed', response.status);
  const bytes = await limitedBody(response);
  const actual = createHash('sha256').update(bytes).digest('hex');
  for (const hash of [expectedHash, data.sha256].filter(Boolean) as string[]) {
    const normalized = /^[a-fA-F0-9]{64}$/.test(hash) ? hash.toLowerCase() : Buffer.from(hash, 'base64').toString('hex');
    if (normalized !== actual) throw new VoiceError('media_checksum_mismatch');
  }
  const mime=data.mime_type || response.headers.get('content-type') || 'application/octet-stream';
  return image==='video'?saveVideo(bytes,mime,root):image?saveImage(bytes,mime,root):saveMedia(bytes, 'source', mime, root);
}

export async function uploadAudio(config: RuntimeConfig, file: MediaFile, fetcher: typeof fetch = fetch, root?: string): Promise<{ mediaId: string; httpStatus: number }> {
  const form = new FormData(); form.set('messaging_product', 'whatsapp'); form.set('type', file.mimeType);
  form.set('file', new Blob([new Uint8Array(await loadMedia(file, root))], { type: file.mimeType }), 'reply.ogg');
  const response = await fetcher(`https://graph.facebook.com/${config.graphVersion}/${config.phoneNumberId}/media`, {
    method: 'POST', body: form, headers: { Authorization: `Bearer ${config.accessToken}` }, redirect: 'error', signal: AbortSignal.timeout(30000),
  });
  if (!response.ok) throw new VoiceError('meta_media_upload_failed', response.status);
  const data = await response.json() as { id?: string };
  if (!data.id) throw new VoiceError('invalid_media_upload_response');
  return { mediaId: data.id, httpStatus: response.status };
}

async function sendMessage(config: RuntimeConfig, message: object, fetcher: typeof fetch): Promise<SendResult> {
  const started = performance.now();
  const timed = (result: SendResult): SendResult => ({ ...result, durationMs: Math.round(performance.now() - started) });
  if (!/^\d+$/.test(config.phoneNumberId) || !/^v\d+\.\d+$/.test(config.graphVersion) || !config.accessToken) {
    return timed({ status: 'failed', reason: 'invalid_configuration' });
  }
  let httpStatus: number | undefined;
  try {
    const response = await fetcher(`https://graph.facebook.com/${config.graphVersion}/${config.phoneNumberId}/messages`, {
      method: 'POST',
      redirect:'error',
      headers: { Authorization: `Bearer ${config.accessToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ messaging_product: 'whatsapp', ...message }),
      signal: AbortSignal.timeout(15_000),
    });
    httpStatus = response.status;
    const body = await response.json() as { messages?: { id: string }[]; error?: { code?: number; error_subcode?: number } };
    if (response.ok && body.messages?.[0]?.id) {
      return timed({ status: 'accepted', messageId: body.messages[0].id, httpStatus });
    }
    return timed({
      status: response.status >= 500 || response.ok ? 'unknown' : 'failed',
      httpStatus: response.status,
      errorCode: body.error?.code,
      errorSubcode: body.error?.error_subcode,
      reason: response.ok ? 'invalid_response' : 'provider_error',
    });
  } catch (error) {
    // A timeout may have occurred after Meta accepted the send. Never blindly retry.
    return timed({ status: 'unknown', httpStatus, reason: error instanceof SyntaxError ? 'invalid_response' :
      error instanceof Error && error.name === 'TimeoutError' ? 'timeout' : 'network_error' });
  }
}
