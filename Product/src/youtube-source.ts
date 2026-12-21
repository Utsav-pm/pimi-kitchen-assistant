import {createHash} from 'node:crypto';
import {isIP} from 'node:net';
import type {SourcePage} from './meal-research.ts';

const videoHosts=new Set(['youtube.com','www.youtube.com','m.youtube.com','music.youtube.com','youtube-nocookie.com','www.youtube-nocookie.com','youtu.be','www.youtu.be']);
export type YouTubeLink={videoId:string;url:string;startSeconds:number|null};
export function youtubeLink(value:string):YouTubeLink|null{
  const u=new URL(value);if(!videoHosts.has(u.hostname))return null;
  if(u.protocol!=='https:'||u.username||u.password||u.port&&u.port!=='443')throw Error('public_https_source_required');
  const parts=u.pathname.split('/').filter(Boolean);
  const id=u.hostname.endsWith('youtu.be')&&parts.length===1?parts[0]:u.pathname==='/watch'?u.searchParams.get('v'):['shorts','embed','live'].includes(parts[0])&&parts.length===2?parts[1]:null;
  if(!id||!/^[A-Za-z0-9_-]{11}$/.test(id))throw Error('youtube_video_link_required');
  const raw=u.searchParams.get('t')||u.searchParams.get('start')||new URLSearchParams(u.hash.slice(1)).get('t')||'';
  const time=raw.match(/^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/);
  const seconds=/^\d+$/.test(raw)?Number(raw):time&&raw?Number(time[1]||0)*3600+Number(time[2]||0)*60+Number(time[3]||0):NaN;
  const startSeconds=Number.isSafeInteger(seconds)&&seconds>=0&&seconds<=86400?seconds:null;
  return {videoId:id,url:`https://www.youtube.com/watch?v=${id}${startSeconds?`&t=${startSeconds}`:''}`,startSeconds};
}

export function decodeSourceText(value:string):string{
  const entities:Record<string,string>={amp:'&',quot:'"',apos:"'",lt:'<',gt:'>',nbsp:' '};
  return value.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g,'$1').replace(/&(#x[0-9a-f]+|#\d+|amp|quot|apos|lt|gt|nbsp);/gi,(whole,name:string)=>{
    if(name[0]!=='#')return entities[name.toLowerCase()]||whole;
    const code=name[1].toLowerCase()==='x'?parseInt(name.slice(2),16):Number(name.slice(1));
    return code>0&&code<=0x10ffff&&!(code>=0xd800&&code<=0xdfff)?String.fromCodePoint(code):whole;
  });
}
const clean=(value:string)=>decodeSourceText(value.replace(/<[^>]*>/g,' ')).replace(/[ \t\r]+/g,' ').replace(/\n{3,}/g,'\n\n').trim();

// Extract JSON literals only. Never evaluate scripts from a source page.
function jsonLiteral(text:string,start:number):unknown{
  while(/\s/.test(text[start]||'')&&start<text.length)start++;
  const first=text[start];if(!['{','[','"'].includes(first))return undefined;
  let depth=0,quoted=false,escaped=false;
  for(let i=start;i<Math.min(text.length,start+2*1024*1024);i++){
    const c=text[i];if(quoted){if(escaped)escaped=false;else if(c==='\\')escaped=true;else if(c==='"'){quoted=false;if(first==='"'){try{return JSON.parse(text.slice(start,i+1));}catch{return undefined;}}}continue;}
    if(c==='"')quoted=true;else if(c==='{'||c==='[')depth++;else if(c==='}'||c===']'){if(--depth===0){try{return JSON.parse(text.slice(start,i+1));}catch{return undefined;}}}
  }
  return undefined;
}
function embedded(text:string,pattern:RegExp):any{
  let attempts=0;for(const match of text.matchAll(pattern)){if(++attempts>8)break;const value=jsonLiteral(text,match.index!+match[0].length);if(value&&typeof value==='object')return value;}
  return undefined;
}
export function youtubePage(html:string,videoId:string){
  let player=embedded(html,/(?:\bytInitialPlayerResponse\s*=|["']ytInitialPlayerResponse["']\s*[:=]|window\[\s*["']ytInitialPlayerResponse["']\s*\]\s*=)\s*/g);
  if(!player){const encoded=html.match(/"player_response"\s*:\s*/);if(encoded){const value=jsonLiteral(html,encoded.index!+encoded[0].length);if(typeof value==='string'){try{player=JSON.parse(value);}catch{}}}}
  if(player?.videoDetails?.videoId&&player.videoDetails.videoId!==videoId)throw Error('youtube_identity_mismatch');
  const details=player?.videoDetails||{},micro=player?.microformat?.playerMicroformatRenderer||{},captions=player?.captions?.playerCaptionsTracklistRenderer||{};
  const tracks=Array.isArray(captions.captionTracks)?captions.captionTracks:embedded(html,/"captionTracks"\s*:\s*/g)||[];
  const title=clean(String(details.title||html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1]||'')).slice(0,200);
  const description=String(details.shortDescription||micro.description?.simpleText||'');
  const status=String(player?.playabilityStatus?.status||'UNKNOWN');
  const index=captions.audioTracks?.[captions.defaultAudioTrackIndex||0]?.defaultCaptionTrackIndex;
  const defaultTrack=Number.isInteger(index)?tracks[index]:undefined;
  const ranked=(Array.isArray(tracks)?tracks:[]).filter((t:any)=>typeof t?.baseUrl==='string').sort((a:any,b:any)=>{
    const score=(t:any)=>(defaultTrack&&t.languageCode===defaultTrack.languageCode?0:4)+(t.kind==='asr'?1:0);
    return score(a)-score(b);
  });
  return {title,description:description.slice(0,8000),descriptionTruncated:description.length>8000,status,tracks:ranked.slice(0,2),durationSeconds:Number.isFinite(Number(details.lengthSeconds))?Number(details.lengthSeconds):null};
}

export type CaptionCue={startSeconds:number|null;endSeconds:number|null;text:string};
const validTime=(v:unknown)=>typeof v==='number'&&Number.isFinite(v)&&v>=0?v:null;
function vttTime(value:string){const parts=value.split(':');if(parts.length<2||parts.length>3)return null;const numbers=parts.map(Number);return numbers.every(Number.isFinite)?validTime(numbers.reduce((a,b)=>a*60+b,0)):null;}
export function captionDocument(body:string){
  const cues:CaptionCue[]=[];let format='unknown';
  const add=(text:string,start:unknown,end:unknown)=>{const value=clean(text);if(value)cues.push({startSeconds:validTime(start),endSeconds:validTime(end),text:value});};
  if(body.trimStart().startsWith('{')){
    try{const data=JSON.parse(body);if(Array.isArray(data.events)){format='json3';for(const e of data.events){if(!Array.isArray(e.segs))continue;const start=validTime(e.tStartMs),duration=validTime(e.dDurationMs);add(e.segs.map((s:any)=>typeof s.utf8==='string'?s.utf8:'').join(''),start===null?null:start/1000,start===null||duration===null?null:(start+duration)/1000);}}}catch{/* Not usable transcript JSON. */}
  }else if(/^\s*WEBVTT\b/.test(body)){
    format='vtt';for(const block of body.replace(/\r/g,'').split(/\n\s*\n/)){const lines=block.split('\n'),index=lines.findIndex(l=>l.includes('-->'));if(index<0)continue;const time=lines[index].match(/([\d:.]+)\s+-->\s+([\d:.]+)/);if(time)add(lines.slice(index+1).join('\n'),vttTime(time[1]),vttTime(time[2]));}
  }else if(/^\s*(?:<\?xml[^>]*>\s*)?<(?:transcript|timedtext)\b/i.test(body)){
    format='xml';for(const m of body.matchAll(/<(text|p)\b([^>]*)>([\s\S]*?)<\/\1>/gi)){
      const attrs=Object.fromEntries([...m[2].matchAll(/([\w]+)=["']([^"']*)["']/g)].map(a=>[a[1],a[2]]));
      const factor=m[1].toLowerCase()==='p'?1000:1,start=Number(attrs.start??attrs.t??NaN)/factor,duration=Number(attrs.dur??attrs.d??NaN)/factor;
      add(m[3],start,Number.isFinite(duration)?start+duration:null);
    }
  }
  const selected:CaptionCue[]=[];let chars=0;
  for(const cue of cues){if(selected.length>=300||chars+cue.text.length>12000)break;selected.push(cue);chars+=cue.text.length;}
  return {format,text:selected.map(c=>c.text).join('\n'),cues:selected,truncated:selected.length<cues.length,availableCueCount:cues.length,includedCueCount:selected.length,sha256:createHash('sha256').update(body).digest('hex')};
}
function captionUrl(value:string,videoId:string):string|null{
  try{const u=new URL(value);if(u.protocol!=='https:'||u.username||u.password||u.port||!['www.youtube.com','youtube.com','m.youtube.com','video.google.com'].includes(u.hostname)||!['/api/timedtext','/timedtext'].includes(u.pathname))return null;
    if(u.searchParams.has('v')&&u.searchParams.get('v')!==videoId)return null;
    // Keep the signed URL intact. Both XML and JSON3 responses are parsed.
    return u.href;
  }catch{return null;}
}
function linkedSources(description:string){
  const links:{url:string;priority:number}[]=[];for(const match of description.matchAll(/https:\/\/[^\s<>"']+/g)){
    try{let u=new URL(match[0].replace(/[),.;]+$/,''));if(u.hostname==='www.youtube.com'&&u.pathname==='/redirect'){const target=u.searchParams.get('q');if(!target)continue;u=new URL(target);}
      if(u.protocol!=='https:'||u.username||u.password||u.port||videoHosts.has(u.hostname)||u.hostname==='localhost'||u.hostname.endsWith('.local')||isIP(u.hostname.replace(/^\[|\]$/g,'')))continue;
      const context=description.slice(Math.max(0,match.index!-70),match.index!).toLowerCase();const priority=/recipe|website/.test(context)||/recipe/i.test(u.pathname)?0:1;
      if(!links.some(link=>link.url===u.href))links.push({url:u.href,priority});if(links.length>=32)break;
    }catch{/* A malformed description link is not a source. */}
  }
  return links.sort((a,b)=>a.priority-b.priority).slice(0,8).map(link=>link.url);
}
export function descriptionIngredientLines(description:string):string[]{
  const lines=description.split(/\r?\n/).map(line=>line.trim());const start=lines.findIndex(line=>/^(?:ingredients?(?:\s+list)?|what you need)\s*[:\-–\s]*$/i.test(line));if(start<0)return [];
  const result:string[]=[];for(const line of lines.slice(start+1)){if(!line)continue;if(/^(?:made this|my website|please follow|shop\b|things i use|method\b|instructions\b|directions\b|#|https?:\/\/|www\.)/i.test(line))break;result.push(line);if(result.length>=60)break;}return result;
}

export async function inspectYouTube(link:YouTubeLink,fetcher:(url:string,signal?:AbortSignal)=>Promise<SourcePage>,signal?:AbortSignal){
  const bounded=()=>signal?AbortSignal.any([signal,AbortSignal.timeout(4500)]):AbortSignal.timeout(4500);
  let page:SourcePage;try{page=await fetcher(`https://www.youtube.com/watch?v=${link.videoId}`,bounded());}catch{return {url:link.url,videoId:link.videoId,coverage:'unavailable',reason:'youtube_page_unavailable',visualCoverage:'not_inspected'};}
  if(page.status!==200)return {url:link.url,videoId:link.videoId,coverage:'unavailable',status:page.status,visualCoverage:'not_inspected'};
  let parsed:ReturnType<typeof youtubePage>;try{parsed=youtubePage(page.text,link.videoId);}catch{return {url:link.url,videoId:link.videoId,coverage:'unavailable',reason:'youtube_identity_mismatch',visualCoverage:'not_inspected'};}
  const base={url:link.url,videoId:link.videoId,startSeconds:link.startSeconds,title:parsed.title,description:parsed.description,ingredientLines:descriptionIngredientLines(parsed.description),descriptionTruncated:parsed.descriptionTruncated,linkedSources:linkedSources(parsed.description),durationSeconds:parsed.durationSeconds,playability:parsed.status,visualCoverage:'not_inspected',pageSha256:createHash('sha256').update(page.text).digest('hex')};
  let captionStatus='not_available';
  if(['OK','UNKNOWN'].includes(parsed.status))for(const track of parsed.tracks){
    const url=captionUrl(track.baseUrl,link.videoId);if(!url){captionStatus='unsafe_or_mismatched_track';continue;}
    try{const response=await fetcher(url,bounded());if(response.status!==200){captionStatus='unavailable';continue;}const transcript=captionDocument(response.text);
      if(!transcript.text){captionStatus='empty_or_unrecognized';continue;}
      const translated=new URL(url).searchParams.get('tlang');
      return {...base,coverage:'video_captions',captionStatus:'available',captionLanguage:translated|| (typeof track.languageCode==='string'?track.languageCode:null),captionKind:translated?'translated':track.kind==='asr'?'automatic':'authored',text:transcript.text,transcript,instruction:'Caption and description evidence only, not a watched video. Automatic or translated captions may misrecognize food names or amounts. Preserve source timestamps, truncation and household overrides. Visual-only ingredients/steps remain unknown. Linked description URLs are unverified candidate sources; inspect a relevant recipe link separately.'};
    }catch{captionStatus='unavailable';}
  }
  if(!['OK','UNKNOWN'].includes(parsed.status))captionStatus='restricted';
  return {...base,coverage:parsed.description?'video_description':'metadata_only',captionStatus,instruction:'The video was not watched and no usable captions were retrieved. ingredientLines are literal lines beneath an ingredient heading, not proof of a complete recipe. Preserve quantities that those lines explicitly state; only genuinely missing amounts are unknown. Say the description lists these ingredients, not that the whole video recipe is complete. A title is not a recipe. Inspect a relevant linked recipe if useful, otherwise ask for specific missing facts. Do not require an upload or invent content.'};
}
