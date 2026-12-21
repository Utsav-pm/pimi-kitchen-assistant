import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { spawn } from 'node:child_process';
import { privateDirectory } from './config.ts';

export const maxMediaBytes = 16 * 1024 * 1024;
export const maxVoiceSeconds = 300;
export type MediaFile = { storageKey: string; sha256: string; sizeBytes: number; mimeType: string; durationSeconds: number; storageGeneration?:string };
export interface DurableMedia {
  put(file:MediaFile,bytes:Buffer):Promise<{generation?:string}>;
  get(file:MediaFile):Promise<Buffer>;
}
type MediaCache={storage:DurableMedia;limit:number;durable:Set<string>;pins:Map<string,number>};
const caches=new Map<string,MediaCache>();
export function configureDurableMedia(root:string,storage:DurableMedia,limit=128*1024*1024):()=>void {
  if(!Number.isSafeInteger(limit)||limit<1)throw Error('Invalid media cache size.');
  const key=resolve(root);if(caches.has(key))throw Error('Media storage is already configured.');
  caches.set(key,{storage,limit,durable:new Set(),pins:new Map()});
  return ()=>{caches.delete(key);};
}
function pin(root:string,key:string):()=>void {
  const cache=caches.get(resolve(root));if(!cache)return ()=>{};
  cache.pins.set(key,(cache.pins.get(key)||0)+1);
  return ()=>{const remaining=(cache.pins.get(key)||1)-1;if(remaining)cache.pins.set(key,remaining);else cache.pins.delete(key);};
}
function trimCache(root:string,keep:string) {
  const cache=caches.get(resolve(root));if(!cache||!existsSync(root))return;
  const entries=readdirSync(root).filter(key=>/^[a-f0-9]{64}\.(source|mp3|ogg)$/.test(key)).map(key=>({key,stat:statSync(mediaPath(key,root))}));
  let bytes=entries.reduce((sum,entry)=>sum+entry.stat.size,0);
  for(const {key,stat} of entries.sort((a,b)=>a.stat.mtimeMs-b.stat.mtimeMs)) {
    if(bytes<=cache.limit)break;
    // Only evict disposable, durably confirmed cache copies; never in-flight
    // files or unconfirmed files retained after a storage/provider failure.
    if(key===keep||cache.pins.has(key)||!cache.durable.has(key))continue;
    rmSync(mediaPath(key,root));cache.durable.delete(key);bytes-=stat.size;
  }
}
export class VoiceError extends Error {
  readonly reason: string; readonly httpStatus?: number; readonly providerCode?: string;
  constructor(reason: string, httpStatus?: number, providerCode?: string) {
    super(reason); this.reason = reason; this.httpStatus = httpStatus; this.providerCode = providerCode;
  }
}
export const mediaDirectory = () => join(privateDirectory(), 'media');
export function mediaPath(key: string, root = mediaDirectory()): string {
  if (!/^[a-f0-9]{64}\.(?:source|mp3|ogg)$/.test(key)) throw new VoiceError('invalid_media_key');
  return join(root, key);
}
export async function limitedBody(response: Response, limit = maxMediaBytes): Promise<Buffer> {
  if (Number(response.headers.get('content-length')) > limit) throw new VoiceError('media_too_large');
  if (!response.body) throw new VoiceError('empty_media');
  const chunks: Uint8Array[] = []; let size = 0;
  const reader = response.body.getReader();
  try {
    while (true) {
      const { value, done } = await reader.read(); if (done) break;
      size += value.length; if (size > limit) throw new VoiceError('media_too_large'); chunks.push(value);
    }
  } catch (error) { await reader.cancel().catch(() => {}); throw error; }
  if (!size) throw new VoiceError('empty_media');
  return Buffer.concat(chunks);
}
async function audioCommand(binary: string, args: string[], timeoutMs = 20000): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(binary, args, { stdio: ['ignore', 'pipe', 'ignore'] });
    let text = '';
    child.stdout.on('data', chunk => { if (text.length < 65536) text += chunk.toString(); });
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new VoiceError('audio_conversion_timeout')); }, timeoutMs);
    child.on('error', () => { clearTimeout(timer); reject(new VoiceError('audio_tool_unavailable')); });
    child.on('exit', code => { clearTimeout(timer); code === 0 ? resolve(text) : reject(new VoiceError('invalid_audio')); });
  });
}
export async function probeAudio(path: string) {
  const data = JSON.parse(await audioCommand('ffprobe', ['-v', 'error', '-show_entries', 'format=duration,format_name:stream=codec_type,codec_name,channels', '-of', 'json', path]));
  const seconds = Number(data.format?.duration);
  const stream = data.streams?.find((item: { codec_type?: string }) => item.codec_type === 'audio');
  if (!stream || !Number.isFinite(seconds) || seconds < 0.1) throw new VoiceError('invalid_audio');
  return { durationSeconds: seconds, codec: stream.codec_name as string, channels: stream.channels as number, format: data.format.format_name as string };
}
export async function saveMedia(bytes: Buffer, extension: 'source' | 'mp3' | 'ogg', mimeType: string, root = mediaDirectory()): Promise<MediaFile> {
  return saveAsset(bytes,extension,mimeType,root,true);
}
export async function saveImage(bytes:Buffer,mimeType:string,root=mediaDirectory()):Promise<MediaFile>{
  if(bytes.length>5*1024*1024||!(mimeType==='image/jpeg'&&bytes[0]===255&&bytes[1]===216||mimeType==='image/png'&&bytes.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10]))))throw new VoiceError('invalid_image');
  return saveAsset(bytes,'source',mimeType,root,false);
}
export async function probeVideo(path:string){
  const data=JSON.parse(await audioCommand('ffprobe',['-v','error','-protocol_whitelist','file,pipe','-show_entries','format=duration,format_name:stream=codec_type,width,height,duration,avg_frame_rate','-of','json',path]));
  const stream=data.streams?.find((s:any)=>s.codec_type==='video'),durationSeconds=Number(data.format?.duration);
  if(!stream||!Number.isFinite(durationSeconds)||durationSeconds<0.1||durationSeconds>300||!Number.isInteger(stream.width)||!Number.isInteger(stream.height)||stream.width<1||stream.height<1||stream.width>4096||stream.height>4096)throw new VoiceError('recipe_video_limits');
  const videoDuration=Number(stream.duration);
  const [numerator,denominator]=String(stream.avg_frame_rate||'0/1').split('/').map(Number),rate=numerator/denominator;
  return {durationSeconds,videoDurationSeconds:Number.isFinite(videoDuration)&&videoDuration>0?Math.min(videoDuration,durationSeconds):durationSeconds,frameRate:Number.isFinite(rate)&&rate>0?rate:null,hasAudio:data.streams.some((s:any)=>s.codec_type==='audio') as boolean};
}
export async function saveVideo(bytes:Buffer,mimeType:string,root=mediaDirectory()):Promise<MediaFile>{
  if(!['video/mp4','video/3gpp'].includes(mimeType)||bytes.subarray(4,8).toString()!=='ftyp')throw new VoiceError('invalid_recipe_video');
  return saveAsset(bytes,'source',mimeType,root,false,true);
}
async function saveAsset(bytes:Buffer,extension:'source'|'mp3'|'ogg',mimeType:string,root:string,audioRequired:boolean,videoRequired=false):Promise<MediaFile>{
  if (!bytes.length || bytes.length > maxMediaBytes) throw new VoiceError('media_too_large');
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const storageKey = `${sha256}.${extension}`, destination = mediaPath(storageKey, root);
  const release=pin(root,storageKey);
  try {
  if (!existsSync(destination)) {
    const temporary = join(root, `${randomUUID()}.partial`);
    writeFileSync(temporary, bytes, { mode: 0o600, flag: 'wx', flush: true }); renameSync(temporary, destination);
  }
  if (createHash('sha256').update(readFileSync(destination)).digest('hex') !== sha256) throw new VoiceError('media_checksum_mismatch');
   const audio = videoRequired?await probeVideo(destination):audioRequired?await probeAudio(destination):{durationSeconds:0};
  const file:MediaFile={storageKey,sha256,sizeBytes:bytes.length,mimeType,durationSeconds:audio.durationSeconds};
  const cache=caches.get(resolve(root));
  if(cache) {
    const saved=await cache.storage.put(file,bytes);cache.durable.add(storageKey);
    if(saved.generation)file.storageGeneration=saved.generation;
  }
  return file;
  } finally {release();trimCache(root,storageKey);}
}
export function readMedia(file: MediaFile, root = mediaDirectory()): Buffer {
  let bytes: Buffer;
  try { bytes = readFileSync(mediaPath(file.storageKey, root)); } catch { throw new VoiceError('media_missing'); }
  if (bytes.length !== file.sizeBytes || createHash('sha256').update(bytes).digest('hex') !== file.sha256) throw new VoiceError('media_checksum_mismatch');
  return bytes;
}
export async function loadMedia(file:MediaFile,root=mediaDirectory()):Promise<Buffer> {
  const destination=mediaPath(file.storageKey,root);
  try{return readMedia(file,root);}catch(error){if(!(error instanceof VoiceError)||error.reason!=='media_missing')throw error;}
  const cache=caches.get(resolve(root));if(!cache)throw new VoiceError('media_missing');
  if(!Number.isSafeInteger(file.sizeBytes)||file.sizeBytes<1||file.sizeBytes>maxMediaBytes)throw new VoiceError('media_too_large');
  const release=pin(root,file.storageKey);
  try {
    const bytes=await cache.storage.get(file);
    if(bytes.length!==file.sizeBytes||createHash('sha256').update(bytes).digest('hex')!==file.sha256)throw new VoiceError('media_checksum_mismatch');
    mkdirSync(root,{recursive:true,mode:0o700});
    if(!existsSync(destination)) {
      const temporary=join(root,`${randomUUID()}.partial`);
      try {writeFileSync(temporary,bytes,{mode:0o600,flag:'wx',flush:true});renameSync(temporary,destination);}
      finally {rmSync(temporary,{force:true});}
    }
    const verified=readMedia(file,root);cache.durable.add(file.storageKey);return verified;
  } finally {release();trimCache(root,file.storageKey);}
}
export async function toVoiceOgg(file: MediaFile, root = mediaDirectory()): Promise<MediaFile> {
  const release=pin(root,file.storageKey);
  const temporary = join(root, `${randomUUID()}.ogg`);
  try {
    await loadMedia(file,root);
    await audioCommand('ffmpeg', ['-nostdin', '-v', 'error', '-i', mediaPath(file.storageKey, root), '-vn', '-ac', '1', '-ar', '48000', '-c:a', 'libopus', '-b:a', '32k', '-f', 'ogg', temporary]);
    chmodSync(temporary, 0o600);
    const info = await probeAudio(temporary);
    if (info.codec !== 'opus' || info.channels !== 1 || !info.format.includes('ogg')) throw new VoiceError('invalid_voice_format');
    return await saveMedia(readFileSync(temporary), 'ogg', 'audio/ogg', root);
  } finally { rmSync(temporary, { force: true });release(); }
}
export async function recipeVideoEvidence(file:MediaFile,root=mediaDirectory()){
  const release=pin(root,file.storageKey),temporary:string[]=[];
  try{
    await loadMedia(file,root);const info=await probeVideo(mediaPath(file.storageKey,root));
    const frames:{atSeconds:number;file:MediaFile}[]=[];let unavailableFrames=0;
    const last=info.frameRate?Math.max(0,info.videoDurationSeconds-1/info.frameRate-0.01):info.videoDurationSeconds*0.8;
    for(const atSeconds of [...new Set([0,info.videoDurationSeconds/2,last])]){
      const path=join(root,`${randomUUID()}.png`);temporary.push(path);
      try{await audioCommand('ffmpeg',['-nostdin','-v','error','-protocol_whitelist','file,pipe','-ss',String(atSeconds),'-i',mediaPath(file.storageKey,root),'-frames:v','1','-vf','scale=640:-2','-f','image2',path]);
        if(!existsSync(path)){unavailableFrames++;continue;}frames.push({atSeconds,file:await saveImage(readFileSync(path),'image/png',root)});
      }catch{unavailableFrames++;}
    }
    let audio:MediaFile|null=null;
    if(info.hasAudio){const path=join(root,`${randomUUID()}.ogg`);temporary.push(path);await audioCommand('ffmpeg',['-nostdin','-v','error','-protocol_whitelist','file,pipe','-i',mediaPath(file.storageKey,root),'-vn','-ac','1','-ar','16000','-c:a','libopus','-b:a','32k','-f','ogg',path],60000);audio=await saveMedia(readFileSync(path),'ogg','audio/ogg',root);}
    if(!frames.length&&!audio)throw new VoiceError('recipe_video_evidence_unavailable');
    return {...info,frames,audio,unavailableFrames};
  }finally{for(const path of temporary)rmSync(path,{force:true});release();}
}
