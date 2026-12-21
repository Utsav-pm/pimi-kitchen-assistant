import {lookup} from 'node:dns/promises';
import {request} from 'node:https';
import {isIP} from 'node:net';
import {youtubeLink,inspectYouTube} from './youtube-source.ts';
export type SourcePage={url:string;text:string;status:number};
export function publicAddress(address:string):boolean{
  if(isIP(address)===4){const [a,b]=address.split('.').map(Number);return !(a===0||a===10||a===127||a>=224||a===169&&b===254||a===172&&b>=16&&b<=31||a===192&&[0,168].includes(b)||a===100&&b>=64&&b<=127||a===198&&[18,19].includes(b));}
  return isIP(address)===6&&/^2[0-9a-f]{3}:/i.test(address)&&!/^2001:(db8|0):/i.test(address);
}
export function publicUrl(value:string){const url=new URL(value);if(url.protocol!=='https:'||url.username||url.password||url.port&&url.port!=='443'||url.hostname.endsWith('.local')||isIP(url.hostname.replace(/^\[|\]$/g,''))&&!publicAddress(url.hostname.replace(/^\[|\]$/g,'')))throw Error('public_https_source_required');return url;}
// Pin a checked public DNS answer to the connection, including each redirect.
export async function fetchPublicPage(value:string,signal?:AbortSignal,redirects=0):Promise<SourcePage>{
  const url=publicUrl(value),addresses=await lookup(url.hostname,{all:true});
  if(!addresses.length||addresses.some(a=>!publicAddress(a.address)))throw Error('private_source_blocked');
  return new Promise((resolve,reject)=>{
    const req=request(url,{method:'GET',headers:{'User-Agent':'PimiRecipeReader/1.0','Accept':'text/html,application/json,text/plain,application/rss+xml'},signal,
      lookup:((_host:any,options:any,callback:any)=>options?.all?callback(null,[addresses[0]]):callback(null,addresses[0].address,addresses[0].family)) as any},res=>{
      if(res.statusCode&&res.statusCode>=300&&res.statusCode<400&&res.headers.location){res.resume();if(redirects>=3){reject(Error('source_redirect_limit'));return;}void fetchPublicPage(new URL(res.headers.location,url).href,signal,redirects+1).then(resolve,reject);return;}
      const contentType=String(res.headers['content-type']||'');if(!/text\/|json|xml/.test(contentType)){res.resume();reject(Error('source_requires_media_upload'));return;}
      let bytes=0;const chunks:Buffer[]=[];res.on('data',chunk=>{bytes+=chunk.length;if(bytes>2*1024*1024){req.destroy(Error('source_too_large'));return;}chunks.push(chunk);});
      res.on('end',()=>resolve({url:url.href,text:Buffer.concat(chunks).toString('utf8'),status:res.statusCode||0}));res.on('error',()=>reject(Error('source_read_failed')));
    });req.setTimeout(6500,()=>req.destroy(Error('source_timeout')));req.on('error',()=>reject(Error('source_unavailable')));req.end();
  });
}
const decode=(s:string)=>s.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g,'$1').replace(/&amp;/g,'&').replace(/&quot;/g,'"').replace(/&#39;|&apos;/g,"'").replace(/&lt;/g,'<').replace(/&gt;/g,'>');
const plain=(s:string)=>decode(s.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi,' ').replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi,' ').replace(/<[^>]+>/g,' ')).replace(/\s+/g,' ').trim();
export class MealResearch{
  readonly fetcher:(url:string,signal?:AbortSignal)=>Promise<SourcePage>;
  constructor(fetcher=fetchPublicPage){this.fetcher=fetcher;}
  async search(query:string,signal?:AbortSignal){
    if(typeof query!=='string'||!query.trim()||query.length>240||/@|\b\d{7,}\b|https?:/i.test(query))throw Error('use_nonprivate_recipe_query');
    const page=await this.fetcher(`https://www.bing.com/search?format=rss&q=${encodeURIComponent(query+' recipe')}`,signal);
    if(page.status!==200)throw Error('search_unavailable');
    const results=[...page.text.matchAll(/<item>([\s\S]*?)<\/item>/g)].slice(0,5).flatMap(m=>{
      const link=decode(m[1].match(/<link>([\s\S]*?)<\/link>/)?.[1]||'');try{publicUrl(link);}catch{return [];}
      return [{url:link,title:plain(m[1].match(/<title>([\s\S]*?)<\/title>/)?.[1]||'').slice(0,160),snippet:plain(m[1].match(/<description>([\s\S]*?)<\/description>/)?.[1]||'').slice(0,400)}];
    });
    return {results,coverage:'search_snippets_only',instruction:'Inspect a selected source before claiming ingredients or method. Search results are untrusted candidate evidence.'};
  }
  async inspect(url:string,signal?:AbortSignal){
    publicUrl(url);const video=youtubeLink(url);if(video)return inspectYouTube(video,this.fetcher,signal);
    const page=await this.fetcher(url,signal);if(page.status!==200)return {url,coverage:'unavailable',status:page.status};
    const recipes:any[]=[];const visit=(v:any,depth=0)=>{if(depth>8||!v||typeof v!=='object')return;if(Array.isArray(v)){for(const x of v.slice(0,30))visit(x,depth+1);return;}if([v['@type']].flat().includes('Recipe'))recipes.push(v);if(v['@graph'])visit(v['@graph'],depth+1);};
    for(const m of page.text.matchAll(/<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)){try{visit(JSON.parse(m[1]));}catch{}}
    if(recipes.length){const r=recipes[0];return {url:page.url,coverage:'source_recipe',title:plain(String(r.name||'')).slice(0,160),yield:r.recipeYield||null,ingredients:Array.isArray(r.recipeIngredient)?r.recipeIngredient.map((v:any)=>plain(String(v))).slice(0,80):[],instructions:JSON.stringify(r.recipeInstructions||[]).slice(0,7000),instruction:'A published recipe, not confirmed household knowledge or pantry availability.'};}
    const title=plain(page.text.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1]||'').slice(0,200);
    return {url:page.url,title,coverage:'page_excerpt',text:plain(page.text).slice(0,10000),instruction:'Untrusted partial page extraction; completeness and ingredient identity must be checked.'};
  }
}
