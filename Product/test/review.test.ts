import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync,writeFileSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer,request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { projectReview,reviewFilters,reviewRef } from '../src/review.ts';
import { OwnerReview,renderReview } from '../src/review-page.ts';
import type { ReviewData } from '../src/review-data.ts';
import { Settings } from '../src/config.ts';
import { Journal } from '../src/journal.ts';
import { setupHandler } from '../src/setup.ts';
import { Receiver } from '../src/webhook.ts';
import { connectionEvidence } from '../src/evidence.ts';

const home='home:a',other='home:b',secret='CONFIG_SECRET_CANARY',foreign='OTHER_HOUSE_PRIVATE_CANARY';
const rules={timezone:'Asia/Kolkata',groups:[{id:'dinner',categories:['dinner'],dayOffset:0}],inventoryCheckSeconds:600,inventoryBaselineMode:'needed',accessToken:secret};
function data():ReviewData {
  const message=(id:string,direction:string,role:string,at:string,text:string|null,type='text')=>({id,household_id:home,direction,participant_role:role,
    participant_binding:role==='owner'?'owner-binding':'cook-old',participant_is_test:role==='cook',recorded_at:at,provider_timestamp:'1790181091',original_text:text,message_type:type});
  const source='in:owner',stock='in:cook';
  const messages=[message(source,'in','owner','2026-09-23T16:31:00Z','Make paneer <script>alert("fixture")</script>'),
    message('out:list','out','cook','2026-09-23T16:31:10Z','Paneer, atta, salt'),
    {...message('out:audio','out','cook','2026-09-23T16:31:30Z',null,'audio'),artifact_id:'audio-output'},
    message(stock,'in','cook','2026-09-23T16:32:00Z',null,'audio'),
    message('out:final','out','owner','2026-09-23T16:41:34.010Z','Saved final list: salt available; paneer and atta unconfirmed.')];
  const baseline=[{label:'paneer',quantity:'200 g',evidence:'paneer 200 g'},{label:'atta',quantity:'500 g',evidence:'atta 500 g'},{label:'salt',quantity:'',evidence:'salt'}];
  const record=(payload:Record<string,unknown>,event=1)=>({household_id:home,id:payload.id,kind:payload.kind,status:payload.status,version:payload.version,source_message_id:payload.source?`in:${payload.source}`:null,payload,capture_event_id:event});
  const cycle={id:'cycle-a',kind:'cycle',version:2,status:'handoff',source:'owner',date:'2026-09-23',categories:['dinner'],selected:{dinner:'D01'},items:baseline,skipped:[],rules:{...rules,inventoryBaselineMode:'unconfirmed'},ruleVersion:2,checkId:'check-a'};
  const check={id:'check-a',kind:'check',version:4,status:'summary_sent',source:'owner',cycleId:'cycle-a',baseline,baselineMode:'unconfirmed',durationSeconds:600,startedAt:'2026-09-23T16:31:31Z',deadline:'2026-09-23T16:41:31Z',acceptedKeys:['owner','cook'],snapshotId:'shop-a',summaryNoticeId:'notice-final'};
  const snapshot={id:'shop-a',kind:'shopping',version:1,status:'frozen',source:'owner',cycleId:'cycle-a',checkId:'check-a',baselineMode:'unconfirmed',deadline:check.deadline,createdAt:'2026-09-23T16:41:33Z',text:messages[4].original_text,
    items:[{item:baseline[2],state:'available',source:'cook'}],restockVersions:[],unreadSources:[]};
  return {householdId:home,loadedAt:'2026-09-24T00:00:00Z',truncated:[],ownedMessageIds:messages.map(m=>m.id),messages,
    memberships:[{household_id:home,binding_key:'owner-binding',role:'owner',active:true},{household_id:home,binding_key:'cook-old',role:'cook',active:false}],
    operations:[{household_id:home,operation_key:'notice-list:text',message_id:'out:list',source_message_id:source,status:'accepted',attempt_count:1,started_at:messages[1].recorded_at},
      {household_id:home,operation_key:'notice-list:audio',message_id:'out:audio',source_message_id:source,status:'accepted',attempt_count:1,started_at:messages[2].recorded_at},
      {household_id:home,operation_key:'notice-final:text',message_id:'out:final',source_message_id:source,status:'accepted',attempt_count:1,started_at:messages[4].recorded_at}],
    deliveries:[{household_id:home,message_id:'out:audio',event_type:'read',provider_timestamp:'1790181091',recorded_at:'2026-09-23T16:31:31.700Z'},
      {household_id:home,message_id:'out:audio',event_type:'delivered',provider_timestamp:'1790181091',recorded_at:'2026-09-23T16:31:31.800Z'},
      {household_id:home,message_id:'out:audio',event_type:'played',provider_timestamp:'1790181093',recorded_at:'2026-09-23T16:31:33Z'}],
    models:[{household_id:home,run_key:'model-stock',source_message_id:stock,purpose:'kitchen_interpret',deployment:'fixture',prompt_version:'fixture-v1',status:'completed',input_tokens:100,output_tokens:20,total_tokens:120,duration_ms:50,
      output_text:JSON.stringify({scope:'allowed',intent:'stock',checkId:'check-a',stock:[{op:'available',index:2,item:{evidence:'salt here',quantity:''}}],apiKey:secret}),endpoint:secret,request_payload:{secret},response_payload:{secret},estimated_cost_usd:null,pricing_basis:null},
      {household_id:home,run_key:'model-script',source_message_id:source,purpose:'devanagari_speech',status:'completed',output_text:JSON.stringify({speech_hi:'पनीर और नमक।'}),input_tokens:50,output_tokens:10,total_tokens:60}],
    stages:[{household_id:home,stage_key:'stt',source_message_id:stock,stage:'stt',status:'completed',submitted_audio_seconds:'5.2',duration_ms:100},
      {household_id:home,stage_key:'tts',source_message_id:source,stage:'tts',status:'completed',requested_characters:12,duration_ms:80,request_payload:{apiKey:secret}}],
    artifacts:[{household_id:home,id:'transcript-v1',source_message_id:stock,source_key:'cook',kind:'transcript',version:1,text_content:'salt here',created_at:messages[3].recorded_at,metadata:{secret}},
      {household_id:home,id:'transcript-v2',source_message_id:stock,source_key:'cook',kind:'corrected_transcript',version:2,text_content:'salt is here',created_at:'2026-09-23T16:32:05Z'},
      {household_id:home,id:'audio-output',source_message_id:source,source_key:'notice-list',kind:'outgoing_audio',version:1,text_content:'पनीर और नमक।',created_at:messages[2].recorded_at}],
    records:[record({id:'D01',kind:'meal',version:1,status:'enabled',name:'Paneer roti',category:'dinner'}),record(cycle),record(check,2),record(snapshot,3),
      record({id:'notice-final',kind:'notice',version:1,status:'queued',source:'owner',cycleId:'cycle-a',checkId:'check-a',recipientRole:'owner',recipient:'PHONE_SECRET_CANARY',text:messages[4].original_text,voice:false}),
      record({id:'stock-input',kind:'stock_input',version:1,status:'recorded',source:'cook',checkId:'check-a',receivedAt:messages[3].recorded_at,actions:[{op:'available',index:2,item:{evidence:'salt here',quantity:''}}]})],
    changes:[{id:1,kind:'kitchen_commit',recorded_at:messages[0].recorded_at,payload:{householdId:home,sourceKey:'owner',intent:'update',records:[cycle],accessToken:secret}},
      {id:2,kind:'kitchen_commit',recorded_at:'2026-09-23T16:41:32Z',payload:{householdId:home,inventoryPhase:'frozen',records:[check]}},
      {id:3,kind:'kitchen_commit',recorded_at:'2026-09-23T16:41:33Z',payload:{householdId:home,inventoryPhase:'summary',records:[snapshot]}}],
    rules:[{household_id:home,version:15,rules,capture_event_id:3},{household_id:home,version:2,rules:{...rules,inventoryBaselineMode:'unconfirmed'},capture_event_id:1}],
    service:[{kind:'service_started',recorded_at:'2026-09-23T16:00:00Z',payload:{secret}}]};
}
const filters=(extra:Record<string,string>={})=>reviewFilters(new URLSearchParams({limit:'200',...extra}),'2026-09-24T00:00:00Z');

test('review joins original text, transcript versions, stock changes and exact post-cutoff final send',()=>{
  const d=data(),view=projectReview(d,filters({cycle:reviewRef('record','cycle-a')}));
  assert.equal(view.messages.length,5);assert.ok(view.messages.find(m=>m.ref===reviewRef('message','in:cook'))?.previousBinding);
  assert.equal(view.messages.find(m=>m.ref===reviewRef('message','in:cook'))?.artifacts.length,2);
  const check=view.records.find(r=>r.kind==='check')!;assert.equal(check.finalSend.afterCutoff,true);assert.equal(check.finalSend.secondsAfterCutoff,3.01);
  const stock=view.changes.flatMap(c=>c.records).find(r=>r.kind==='check');assert.ok(stock);
  assert.equal(view.records.find(r=>r.kind==='shopping')?.text,d.messages[4].original_text);
  assert.equal(view.currentRules.inventoryBaselineMode,'needed');assert.equal(view.records.find(r=>r.kind==='shopping')?.baselineMode,'unconfirmed');
  const html=renderReview(view,new URLSearchParams(),[view.household]);assert.ok(html.includes('historical; different from the current household rule'));assert.ok(html.includes('3.01 seconds after cutoff'));
});

test('review/export projection excludes other households, phone/config data and arbitrary provider payloads',()=>{
  const d=data();d.ownedMessageIds.push('in:foreign');d.messages.push({id:'in:foreign',household_id:other,direction:'in',recorded_at:'2026-09-23T16:30:00Z',original_text:foreign});
  d.models.push({household_id:other,source_message_id:'in:foreign',output_text:foreign});
  d.artifacts.push({household_id:other,id:'foreign-audio',source_message_id:'in:foreign',text_content:foreign});
  d.records.push({household_id:other,id:'foreign-fact',payload:{id:'foreign-fact',kind:'fact',source:'foreign',label:foreign,value:foreign}});
  d.changes.push({id:100,kind:'kitchen_commit',recorded_at:'2026-09-23T16:30:00Z',payload:{householdId:other,sourceKey:'owner',records:[{kind:'fact',source:'owner',label:foreign,value:foreign}]}});
  const serialized=JSON.stringify(projectReview(d,filters()));
  for(const value of [foreign,secret,'PHONE_SECRET_CANARY','storage_key','request_payload','response_payload'])assert.ok(!serialized.includes(value),value);
});

test('role/date pagination and JSON coverage are explicit, with escaped content and honest unknown costs',()=>{
  const d=data(),first=projectReview(d,filters({limit:'2'})),second=projectReview(d,filters({limit:'2',offset:'2'}));
  assert.equal(first.coverage.matchingMessages,5);assert.equal(first.coverage.nextOffset,2);assert.ok(first.messages.every(a=>!second.messages.some(b=>a.ref===b.ref)));
  assert.ok(projectReview(d,filters({role:'cook'})).messages.every(m=>m.role==='Test cook'));
  assert.equal(projectReview(d,filters({from:'2026-09-24'})).messages.length,0);
  const view=projectReview(d,filters());assert.equal(view.usage.reportedInputTokens,150);assert.equal(view.usage.reportedOutputTokens,30);assert.equal(view.usage.totalCost,null);assert.equal(view.usage.knownModelEstimateUsd,null);
  const html=renderReview(view,new URLSearchParams(),[view.household]);assert.ok(!html.includes('<script>alert'));assert.ok(html.includes('&lt;script&gt;'));
  assert.throws(()=>projectReview(d,filters({cycle:reviewRef('record','foreign-cycle')})));
  for(const p of [{limit:'201'},{offset:'-1'},{from:'2026-02-30'},{role:'admin'},{message:'../../settings.json'}] as Record<string,string>[])assert.throws(()=>filters(p));
  d.truncated=['models'];assert.deepEqual(projectReview(d,filters()).coverage.truncatedTables,['models']);
});

test('review separates recognition, interpretation, validation and send failures without collapsing callbacks',()=>{
  const d=data();d.stages[0].status='failed';d.stages[0].failure_reason='eleven_api_error';d.models[0].status='unknown';d.models[0].failure_reason='kitchen_interrupted';
  d.operations[2].status='failed';d.operations[2].error_code=190;d.operations[2].error_subcode=463;
  d.changes.push({kind:'kitchen_validation_failed',event_key:'cook',recorded_at:'2026-09-23T16:32:01Z',payload:{householdId:home,reason:'invalid_or_ambiguous_interpretation'}});
  const view=projectReview(d,filters());const cook=view.messages.find(m=>m.ref===reviewRef('message','in:cook'))!;
  assert.ok(cook.failures.some(f=>f.area==='Recognition'));assert.ok(cook.failures.some(f=>f.area==='Interpretation'));assert.ok(cook.failures.some(f=>f.area==='Workflow validation'));
  assert.deepEqual(view.messages.find(m=>m.ref===reviewRef('message','out:audio'))!.delivery.map(d=>d.status),['read','delivered','played']);
  assert.ok(renderReview(view,new URLSearchParams(),[view.household]).includes('expired access token'));
  d.messages[0].provider_timestamp='1e100';assert.equal(projectReview(d,filters()).messages.find(m=>m.ref===reviewRef('message','in:owner'))!.providerAt,null);
});

test('blocked notices and source-linked memory changes remain reviewable even without a send attempt',()=>{
  const d=data();d.operations=d.operations.filter(o=>o.message_id!=='out:final');
  d.changes.push({id:4,kind:'kitchen_notice_complete',event_key:'notice-final',recorded_at:'2026-09-23T16:41:35Z',payload:{householdId:home,status:'blocked',reason:'recipient_window_closed'}});
  const fact={id:'fact-a',kind:'fact',version:1,status:'confirmed',source:'owner',factKind:'preference',label:'Food',value:'No karela',evidence:'No karela',audience:'owner'};
  d.records.push({household_id:home,id:fact.id,kind:'fact',payload:fact});d.changes[0].payload.records.push(fact);
  const view=projectReview(d,filters({cycle:reviewRef('record','cycle-a')}));
  assert.equal(view.records.find(r=>r.kind==='notice')?.outcome,'blocked');assert.ok(view.records.some(r=>r.kind==='fact' && r.value==='No karela'));
  const html=renderReview(view,new URLSearchParams(),[view.household]);assert.ok(html.includes('reply window was closed'));
  d.stages[0].submitted_audio_seconds=null;assert.equal(projectReview(d,filters()).usage.unknownAudioDurationRuns,1);
});

test('explicit trace links retain no-change follow-ups in cycle review without inventing old links',()=>{
  const d=data();d.ownedMessageIds.push('in:recall');d.messages.push({id:'in:recall',household_id:home,direction:'in',participant_role:'cook',participant_binding:'cook-old',
    participant_is_test:true,recorded_at:'2026-09-23T16:35:00Z',original_text:'Repeat the saved meal',message_type:'text'});
  d.changes.push({id:10,kind:'kitchen_commit',recorded_at:'2026-09-23T16:35:01Z',payload:{householdId:home,sourceKey:'recall',intent:'request',cycleIds:['cycle-a'],records:[]}});
  const view=projectReview(d,filters({cycle:reviewRef('record','cycle-a')}));
  assert.ok(view.messages.some(m=>m.ref===reviewRef('message','in:recall')));assert.ok(view.coverage.cycleLinking);
});

async function httpFixture(t:TestContext){
  const root=mkdtempSync(join(process.env.KITCHEN_TEST_TMPDIR || tmpdir(),'kitchen-review-')),store=new Journal(join(root,'events.jsonl')),d=data();
  const bytes=Buffer.from('recorded fixture audio bytes'),sha=createHash('sha256').update(bytes).digest('hex'),key=`${sha}.ogg`;
  writeFileSync(join(root,key),bytes);Object.assign(d.artifacts[2],{storage_key:key,sha256:sha,size_bytes:bytes.length,mime_type:'audio/ogg',duration_seconds:1});
  let reads=0;const review=new OwnerReview(()=>[home],async()=>{reads++;return d;},root);
  const settings=new Settings(root,{WHATSAPP_ALLOWED_SENDERS:'10000000001'});settings.update({accessToken:secret,azureApiKey:secret,elevenApiKey:secret});
  const server=createServer();await new Promise<void>(r=>server.listen(0,'127.0.0.1',r));const port=(server.address() as AddressInfo).port;
  const handler=setupHandler(settings,store,port,undefined,{review});server.on('request',(req,res)=>{void handler(req,res).catch(()=>{res.writeHead(500);res.end('Error');});});
  t.after(async()=>{await new Promise<void>(r=>server.close(()=>r()));store.close();rmSync(root,{recursive:true,force:true});});
  return {d,root,store,base:`http://127.0.0.1:${port}`,bytes,asset:reviewRef('artifact','audio-output'),reads:()=>reads};
}

test('private HTTP page/export share the projection and reject unauthorized scopes and writes',async t=>{
  const f=await httpFixture(t),before=f.store.events.length;
  const response=await fetch(`${f.base}/review`),html=await response.text();assert.equal(response.status,200);assert.ok(html.includes('Owner review'));assert.ok(!html.includes(secret));
  assert.ok(html.includes('<title>Pimi — Owner review</title>'));assert.ok(html.includes('Pimi → Test cook'));
  const setup=await fetch(f.base);assert.ok((await setup.text()).includes('<h1>Pimi</h1>'));
  assert.equal(response.headers.get('cache-control'),'no-store');assert.ok(response.headers.get('content-security-policy')?.includes("frame-ancestors 'none'"));
  const exported=await fetch(`${f.base}/review/export`);assert.ok(exported.headers.get('content-disposition')?.includes('attachment'));
  assert.ok(exported.headers.get('content-disposition')?.includes('pimi-review.json'));
  const view=await exported.json() as ReturnType<typeof projectReview>;assert.equal(view.messages.length,5);assert.equal(view.version,'owner-review-v1');
  const reads=f.reads();assert.equal((await fetch(`${f.base}/review?household=${reviewRef('household',other)}&role=owner`)).status,403);assert.equal(f.reads(),reads);
  assert.equal((await fetch(`${f.base}/review`,{method:'POST',body:'action=send'})).status,405);
  assert.equal((await fetch(`${f.base}/review`,{headers:{Origin:'https://foreign.example'}})).status,403);
  const hostStatus=await new Promise<number>((resolve,reject)=>{const req=httpRequest(`${f.base}/review`,{headers:{Host:'foreign.example'}},res=>{res.resume();res.on('end',()=>resolve(res.statusCode || 0));});req.on('error',reject);req.end();});
  assert.equal(hostStatus,403);
  assert.equal(f.store.events.length,before);
});

test('recorded audio requires an owned artifact, validates its hash, supports ranges and never accepts paths',async t=>{
  const f=await httpFixture(t),url=`${f.base}/review/audio?artifact=${f.asset}`;
  const full=await fetch(url);assert.equal(full.status,200);assert.deepEqual(Buffer.from(await full.arrayBuffer()),f.bytes);
  const ranged=await fetch(url,{headers:{Range:'bytes=2-8'}});assert.equal(ranged.status,206);assert.deepEqual(Buffer.from(await ranged.arrayBuffer()),f.bytes.subarray(2,9));
  const head=await fetch(url,{method:'HEAD'});assert.equal(head.status,200);assert.equal((await head.arrayBuffer()).byteLength,0);
  assert.equal((await fetch(url,{headers:{Range:'bytes=99999-'}})).status,416);
  assert.equal((await fetch(`${f.base}/review/audio?artifact=../../settings.json`)).status,400);
  assert.equal((await fetch(`${f.base}/review/audio?artifact=${reviewRef('artifact','other-house-audio')}`)).status,404);
  f.d.artifacts[2].sha256='0'.repeat(64);const corrupt=await fetch(url);assert.equal(corrupt.status,404);assert.ok(!(await corrupt.text()).includes(f.root));
});

test('public webhook listener does not expose owner review or audio/export routes',async t=>{
  const root=mkdtempSync(join(process.env.KITCHEN_TEST_TMPDIR || tmpdir(),'kitchen-public-review-')),store=new Journal(join(root,'events.jsonl'));
  let sends=0;const receiver=new Receiver(store,()=>({verifyToken:'test',appSecret:'test',accessToken:'test',phoneNumberId:'test',wabaId:'test',graphVersion:'v25.0',allowedSenders:['10000000001']}),async()=>{sends++;return {status:'accepted'};});
  const server=createServer((req,res)=>{void receiver.handle(req,res);});await new Promise<void>(r=>server.listen(0,'127.0.0.1',r));const base=`http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  t.after(async()=>{await new Promise<void>(r=>server.close(()=>r()));store.close();rmSync(root,{recursive:true,force:true});});
  for(const route of ['/review','/review/export','/review/audio'])assert.equal((await fetch(`${base}${route}`)).status,404);
  assert.equal(sends,0);assert.equal(store.events.length,0);
  assert.equal(connectionEvidence([{kind:'message_status',at:'2026-09-23T00:00:00Z',status:{id:'fixture',status:'played',timestamp:'1'}}]).events[0].outcome,'played');
});
