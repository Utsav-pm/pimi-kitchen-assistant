import {test} from 'node:test';
import assert from 'node:assert/strict';
import {MealResearch} from '../src/meal-research.ts';
import {youtubeLink,youtubePage,captionDocument,decodeSourceText,descriptionIngredientLines} from '../src/youtube-source.ts';
import {MealWorkspace,blankProfile,blankMember,recordsOf} from '../src/meal-domain.ts';
import {stageSource,sourceContext} from '../src/meal-sources.ts';

const id='abcdefghijk',url=`https://www.youtube.com/watch?v=${id}`;
const track=(languageCode='hi',kind='asr')=>({baseUrl:`https://www.youtube.com/api/timedtext?v=${id}&lang=${languageCode}&signature=fixture`,languageCode,kind});
const page=(overrides:any={})=>`<script>var ytInitialPlayerResponse = ${JSON.stringify({videoDetails:{videoId:id,title:'Carrot dal',shortDescription:'Use carrots and dal.\nRecipe: https://example.com/recipes/carrot-dal',lengthSeconds:'180'},playabilityStatus:{status:'OK'},captions:{playerCaptionsTracklistRenderer:{captionTracks:[track()]}},...overrides})};</script>`;

test('normal, short, Shorts, mobile, embed and live links normalize without tracking parameters',()=>{
  for(const input of [`${url}&si=tracking&list=playlist`,`https://youtu.be/${id}?si=tracking`,`https://www.youtube.com/shorts/${id}?feature=share`,`https://m.youtube.com/watch?v=${id}`,`https://www.youtube-nocookie.com/embed/${id}`,`https://youtube.com/live/${id}`])assert.equal(youtubeLink(input)?.url,url);
  assert.deepEqual(youtubeLink(`https://youtu.be/${id}?t=1m23s`),{videoId:id,url:`${url}&t=83`,startSeconds:83});
  assert.equal(youtubeLink(`${url}#t=1h2m3s`)?.startSeconds,3723);
});
test('lookalike hosts are not YouTube and malformed, channel or credentialed video links are refused',()=>{
  assert.equal(youtubeLink(`https://youtube.com.example.org/watch?v=${id}`),null);
  assert.equal(youtubeLink(`https://notyoutube.com/watch?v=${id}`),null);
  for(const input of ['https://youtube.com/@channel','https://youtube.com/playlist?list=fixture','https://youtu.be/short','https://youtube.com/watch?v=abcdefghijk/evil',`https://user:pass@youtube.com/watch?v=${id}`,`http://youtube.com/watch?v=${id}`])assert.throws(()=>youtubeLink(input));
});
test('balanced JSON parsing preserves quoted brackets, escaped text and descriptions without executing scripts',()=>{
  const title='Carrot "[dal] };" recipe';const html=page({videoDetails:{videoId:id,title,shortDescription:'2 carrots\nDo not use ghee.'}})+'<script>throw Error("must never execute")</script>';
  assert.equal(youtubePage(html,id).title,title);assert.equal(youtubePage(html,id).description,'2 carrots\nDo not use ghee.');
  const nested=`{"player_response":${JSON.stringify(JSON.stringify({videoDetails:{videoId:id,title:'Nested'},playabilityStatus:{status:'OK'}}))}}`;
  assert.equal(youtubePage(nested,id).title,'Nested');
});
test('YouTube source identity cannot silently switch to a different video',async()=>{
  const research=new MealResearch(async fetched=>({url:fetched,status:200,text:page({videoDetails:{videoId:'lmnopqrstuv',title:'Wrong recipe'}})}));
  const result=await research.inspect(url) as any;assert.equal(result.coverage,'unavailable');assert.equal(result.reason,'youtube_identity_mismatch');
});
test('JSON3 captions retain language text, quantities, negation and source timings',()=>{
  const result=captionDocument(JSON.stringify({events:[{tStartMs:1000,dDurationMs:2000,segs:[{utf8:'2 गाजर, '},{utf8:'घी नहीं।'}]},{tStartMs:4500,dDurationMs:1500,segs:[{utf8:'Use ½ cup dal.'}]}]}));
  assert.equal(result.format,'json3');assert.equal(result.text,'2 गाजर, घी नहीं।\nUse ½ cup dal.');assert.deepEqual(result.cues[0],{startSeconds:1,endSeconds:3,text:'2 गाजर, घी नहीं।'});assert.equal(result.truncated,false);
});
test('XML, timedtext and VTT captions decode Unicode and retain quantities and timestamps',()=>{
  const xml=captionDocument('<?xml version="1.0"?><transcript><text start="1.5" dur="2">&#x915;&#x93E;&#x91C;&#x930; &amp; 1/2 cup</text></transcript>');
  assert.equal(xml.text,'काजर & 1/2 cup');assert.equal(xml.cues[0].endSeconds,3.5);
  const timed=captionDocument('<timedtext><body><p t="1200" d="2500"><s>Use carrots.</s><s>No ghee.</s></p></body></timedtext>');assert.equal(timed.text,'Use carrots. No ghee.');assert.equal(timed.cues[0].startSeconds,1.2);
  const vtt=captionDocument('WEBVTT\n\n1\n00:01.200 --> 00:03.700\nUse 2 carrots.\nNo ghee.\n');assert.equal(vtt.cues[0].endSeconds,3.7);assert.match(vtt.text,/No ghee/);
  assert.equal(decodeSourceText('&#999999999; &amp; &lt;'),'&#999999999; & <');
});
test('empty, malformed or HTML caption responses are not usable transcripts',()=>{
  for(const body of ['', '{}','not captions','<html><title>Sign in</title><transcript><text>Fake</text></transcript></html>','{"events":[{"segs":[]}]}'])assert.equal(captionDocument(body).text,'');
});
test('long captions explicitly report truncation instead of claiming full coverage',()=>{
  const document=captionDocument(JSON.stringify({events:Array.from({length:400},(_,i)=>({tStartMs:i*1000,dDurationMs:1000,segs:[{utf8:`Step ${i}`}]}))}));assert.equal(document.availableCueCount,400);assert.equal(document.includedCueCount,300);assert.equal(document.truncated,true);assert.equal(document.cues.at(-1)?.startSeconds,299);
});
test('source extraction reports authored versus automatic captions and never claims visual coverage',async()=>{
  const requests:string[]=[];const research=new MealResearch(async fetched=>{requests.push(fetched);return {url:fetched,status:200,text:fetched.includes('timedtext')?JSON.stringify({events:[{tStartMs:0,dDurationMs:1000,segs:[{utf8:'Use 2 carrots. No ghee.'}]}]}):page()};});
  const result=await research.inspect(`https://youtu.be/${id}?t=10&si=tracking`) as any;
  assert.equal(requests[0],url);assert.equal(result.startSeconds,10);assert.equal(result.captionLanguage,'hi');assert.equal(result.captionKind,'automatic');assert.equal(result.visualCoverage,'not_inspected');assert.match(result.text,/No ghee/);assert.equal(result.coverage,'video_captions');assert.ok(result.pageSha256&&result.transcript.sha256);
  assert.deepEqual(result.linkedSources,['https://example.com/recipes/carrot-dal']);
});
test('empty captions preserve description evidence and never masquerade as a watched recipe',async()=>{
  const research=new MealResearch(async fetched=>({url:fetched,status:200,text:fetched.includes('timedtext')?'':page()}));
  const result=await research.inspect(url) as any;assert.equal(result.coverage,'video_description');assert.equal(result.captionStatus,'empty_or_unrecognized');assert.match(result.description,/Use carrots/);assert.equal(result.text,undefined);assert.equal(result.visualCoverage,'not_inspected');
});
test('private, sign-in-required and unavailable videos do not trigger access workarounds',async()=>{
  const requests:string[]=[];const research=new MealResearch(async fetched=>{requests.push(fetched);return {url:fetched,status:200,text:page({playabilityStatus:{status:'LOGIN_REQUIRED'}})};});
  const result=await research.inspect(url) as any;assert.equal(requests.length,1);assert.equal(result.captionStatus,'restricted');assert.equal(result.visualCoverage,'not_inspected');
  const missing=await new MealResearch(async fetched=>({url:fetched,status:404,text:''})).inspect(url);assert.equal(missing.coverage,'unavailable');
});
test('caption URLs cannot redirect extraction to another host or video',async()=>{
  for(const bad of ['https://example.com/captions','https://127.0.0.1/api/timedtext',`https://www.youtube.com/api/timedtext?v=lmnopqrstuv`]){
    let calls=0;const research=new MealResearch(async fetched=>{calls++;return {url:fetched,status:200,text:page({captions:{playerCaptionsTracklistRenderer:{captionTracks:[{...track(),baseUrl:bad}]}}})};});
    const result=await research.inspect(url) as any;assert.equal(calls,1);assert.equal(result.captionStatus,'unsafe_or_mismatched_track');
  }
});
test('caption selection prefers the original audio language and labels translations honestly',async()=>{
  const tracks=[track('en',''),track('hi','asr')];const requests:string[]=[];
  const research=new MealResearch(async fetched=>{requests.push(fetched);return {url:fetched,status:200,text:fetched.includes('timedtext')?'<transcript><text>दाल</text></transcript>':page({captions:{playerCaptionsTracklistRenderer:{captionTracks:tracks,audioTracks:[{defaultCaptionTrackIndex:1}],defaultAudioTrackIndex:0}}})};});
  const result=await research.inspect(url) as any;assert.equal(result.captionLanguage,'hi');assert.match(requests[1],/lang=hi/);
});
test('description links are unverified candidates and unsafe/irrelevant endpoints are excluded',async()=>{
  const description=`https://www.youtube.com/redirect?q=${encodeURIComponent('https://example.com/recipes/dal')}\nhttps://127.0.0.1/admin\nhttps://user:pass@example.com/private\nhttps://localhost/test\nhttps://example.com/shop\n${url}`;
  const research=new MealResearch(async fetched=>({url:fetched,status:200,text:page({videoDetails:{videoId:id,title:'Recipe',shortDescription:description},captions:{}})}));
  const result=await research.inspect(url) as any;assert.deepEqual(result.linkedSources,['https://example.com/recipes/dal','https://example.com/shop']);assert.match(result.instruction,/linked recipe/);assert.equal(result.coverage,'video_description');
});
test('equivalent shared YouTube links stage one source job without losing timestamp intent',()=>{
  const ws=new MealWorkspace({home:'home:fixture',revision:0,records:{}},{key:'source',role:'owner',binding:'owner',text:'Make this recipe',at:new Date().toISOString(),isTest:true});ws.put(blankProfile());ws.put(blankMember('owner','owner'));
  const first=stageSource(ws,'inspect',`https://youtu.be/${id}?t=83&si=tracking`),second=stageSource(ws,'inspect',`${url}&t=1m23s`);assert.equal(first.id,second.id);assert.equal(recordsOf(ws.state,'source_job').length,1);assert.equal(first.input,`${url}&t=83`);
});

test('source context hashes are stable when PostgreSQL JSONB reorders object fields',()=>{
  const ws=new MealWorkspace({home:'home:fixture',revision:0,records:{}},{key:'source',role:'owner',binding:'owner',text:'Make this recipe',at:new Date().toISOString(),isTest:true});ws.put(blankProfile());ws.put(blankMember('owner','owner'));
  const reordered=JSON.parse(JSON.stringify(ws.state),(_key,value)=>value&&typeof value==='object'&&!Array.isArray(value)?Object.fromEntries(Object.entries(value).reverse()):value);
  assert.equal(sourceContext(ws.state),sourceContext(reordered));
});

test('literal description ingredients preserve quantities and do not include promotion text',()=>{
  assert.deepEqual(descriptionIngredientLines('Intro\nWhat you need\n-Bread - a few slices\n-Soaked Moong dal - 1 cup\n-Butter\n\nMade this using a sponsor\nShop now'),['-Bread - a few slices','-Soaked Moong dal - 1 cup','-Butter']);
  assert.deepEqual(descriptionIngredientLines('There may be 2 carrots in the video.'),[]);
});
