// Public read-only source check. No model, voice, Meta credentials or live state.
import {MealResearch,fetchPublicPage} from '../src/meal-research.ts';
import {youtubeLink} from '../src/youtube-source.ts';
const links=process.argv.slice(2);if(!links.length||links.length>3)throw Error('Supply one to three public YouTube links.');
for(const [index,input] of links.entries()){
  if(!youtubeLink(input))throw Error('YouTube link required.');
  const requests:{status:number;bytes:number}[]=[];
  const research=new MealResearch(async(url,signal)=>{const page=await fetchPublicPage(url,signal);requests.push({status:page.status,bytes:Buffer.byteLength(page.text)});return page;});
  const start=Date.now(),result=await research.inspect(input,AbortSignal.timeout(15000)) as any;
  console.log(JSON.stringify({sample:index+1,milliseconds:Date.now()-start,requests,coverage:result.coverage,captionStatus:result.captionStatus,captionLanguage:result.captionLanguage,captionKind:result.captionKind,descriptionCharacters:result.description?.length||0,captionCharacters:result.text?.length||0,captionCues:result.transcript?.includedCueCount||0,truncated:result.transcript?.truncated||false,linkedSources:result.linkedSources?.length||0,visualCoverage:result.visualCoverage,reason:result.reason,modelCalls:0}));
}
