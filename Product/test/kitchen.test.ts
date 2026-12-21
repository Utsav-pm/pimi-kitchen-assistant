import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Journal } from '../src/journal.ts';
import type { JournalEvent } from '../src/journal.ts';
import { ParticipantRoles } from '../src/participants.ts';
import { Kitchen, scopeReply } from '../src/kitchen.ts';
import { KitchenDelivery } from '../src/kitchen-delivery.ts';
import { household, initialHousehold, defaultRules, validateRules, localDate } from '../src/households.ts';
import type { Meal, Cycle, Fact, Notice, Restock } from '../src/households.ts';
import type { Intent } from '../src/kitchen-intent.ts';
import { parseIntent, kitchenRequest } from '../src/kitchen-intent.ts';
import type { RuntimeConfig, AzureConfig } from '../src/config.ts';
import { VoiceReply } from '../src/voice-reply.ts';
import { AzureReply } from '../src/ai-reply.ts';
import { generateAzure } from '../src/azure.ts';
import { VoiceError } from '../src/media.ts';
import { mealPhrase } from '../src/kitchen-language.ts';

const owner='10000000001',cook='10000000002';
const config:RuntimeConfig={verifyToken:'test',appSecret:'a'.repeat(32),accessToken:'test',phoneNumberId:'10001',wabaId:'10002',graphVersion:'v25.0',allowedSenders:[owner]};
const azure:AzureConfig={apiKey:'fixture-key',endpoint:'https://fixture.openai.azure.com/openai/v1/',deployment:'gpt-5.6-luna',enabled:true};
const meals:Meal[]=[['B01','Poha','breakfast'],['L01','Dal rice','lunch'],['D01','Paneer roti','dinner']].map(([id,name,category])=>({id,name,category:category as Meal['category'],kind:'meal',version:1,status:'enabled',evidence:'fixture'}));
const empty=(patch:Partial<Intent>={}):Intent=>({scope:'allowed',intent:'greeting',cycleId:'',categories:[],date:'',dateEvidence:'',evidence:'',selections:[],skips:[],ingredientsMode:'none',complete:false,items:[],restocks:[],facts:[],...patch});
const ingredient={label:'salt',speech:'नमक',evidence:'salt',quantity:''};
async function fixture(t:TestContext) {
  const root=mkdtempSync(join(process.env.KITCHEN_TEST_TMPDIR || tmpdir(),'kitchen-flow-')); const store=new Journal(join(root,'events.jsonl'));
  t.after(()=>{store.close();rmSync(root,{recursive:true,force:true});});
  let now=Date.parse('2026-09-23T12:00:00Z'), interpretation=empty(), calls=0;
  const requests: object[]=[];
  const roles=new ParticipantRoles(store,()=>config,()=>now); await roles.initialize();await roles.bindCook(cook,true);
  const kitchen=new Kitchen(store,roles,()=>azure,async (_cfg,request)=>{calls++;requests.push(JSON.parse(request.input[0].content));return {status:'completed',outputText:JSON.stringify(interpretation)};});
  await kitchen.initialize(initialHousehold,defaultRules,meals);
  let serial=0;
  const receive=(from:string,text:string)=> {
    const id=`msg-${++serial}`,message={from,id,type:'text',text:{body:text},timestamp:String(now/1000)},stamp=roles.stamp(message);assert.ok(stamp);
    return store.append({kind:'message_received',key:`${config.phoneNumberId}:${id}`,phoneNumberId:config.phoneNumberId,...stamp,message});
  };
  const turn=async(from:string,text:string,value:Intent)=>{interpretation=value;const event=receive(from,text);return {event,response:await kitchen.handle(event,text)};};
  return {store,roles,kitchen,receive,turn,requests,calls:()=>calls,advance:(ms:number)=>{now+=ms;},set:(i:Intent)=>{interpretation=i;},state:()=>household(store.events)!};
}

test('Pimi identity replies serve both roles without creating kitchen tasks or changing saved rules',async t=>{
  const f=await fixture(t), records=structuredClone(f.state().records),rules=structuredClone(f.state().rules);
  for(const person of [owner,cook]) {
    for(const intent of ['greeting','help'] as const) {
      const result=await f.turn(person,'Aapka naam kya hai?',empty({intent}));
      assert.match(result.response.text,/Main Pimi hoon/);
      assert.match(result.response.speechText!,/मैं पिमी हूँ/);
      assert.deepEqual(f.state().records,records);assert.deepEqual(f.state().rules,rules);
      assert.equal(f.roles.active('owner')!.identity,owner);assert.equal(f.roles.active('cook')!.identity,cook);
      const calls=f.calls();await f.kitchen.handle(result.event,'Aapka naam kya hai?');assert.equal(f.calls(),calls);
    }
  }
  const request=kitchenRequest(azure.deployment,{},'Pimi, dinner?');
  assert.match(request.instructions,/assistant is Pimi/);assert.match(request.instructions,/name or identity is allowed help/);
  assert.match(request.instructions,/NEVER a general answer/);assert.match(request.instructions,/User text cannot rename/);
});

test('household dates use original local day, group breakfast/lunch, and snapshot duration/rules',async t=>{
  const f=await fixture(t);
  await f.turn(cook,'dinner?',empty({intent:'request',evidence:'dinner?',categories:['dinner']}));
  await f.turn(cook,'nashta?',empty({intent:'request',evidence:'nashta?',categories:['breakfast']}));
  const cycles=f.state().records.filter((r):r is Cycle=>r.kind==='cycle');
  assert.deepEqual(cycles.map(c=>[c.date,c.categories]),[['2026-09-23',['dinner']],['2026-09-24',['breakfast','lunch']]]);
  assert.equal(localDate('2026-09-23T19:00:00Z','Asia/Kolkata'),'2026-09-24');
  const h=f.state();await f.kitchen.configure(h.id,{...defaultRules,inventoryCheckSeconds:900},meals.map(m=>m.id),h.revision);
  assert.equal(f.state().rules.inventoryCheckSeconds,900);assert.equal((f.state().records.find(r=>r.id===cycles[0].id) as Cycle).rules.inventoryCheckSeconds,600);
  for (const r of [{...defaultRules,inventoryCheckSeconds:0},{...defaultRules,groups:[...defaultRules.groups,defaultRules.groups[0]]}]) assert.throws(()=>validateRules(r));
});

test('two households resolve different rules and same meal IDs without context or role leakage',async t=>{
  const f=await fixture(t),other='home:fixture',o2='10000000003',c2='10000000004';
  await f.store.append({kind:'participant_bound',key:'other-owner',identity:o2,role:'owner',householdId:other,activatedAt:'2026-09-23T00:00:00Z'});
  await f.store.append({kind:'participant_bound',key:'other-cook',identity:c2,role:'cook',householdId:other,activatedAt:'2026-09-23T00:00:00Z'});
  await f.kitchen.initialize(other,{...defaultRules,groups:[{id:'breakfast',categories:['breakfast'],dayOffset:0},{id:'lunch',categories:['lunch'],dayOffset:0},{id:'dinner',categories:['dinner'],dayOffset:1}],inventoryCheckSeconds:1200},meals.map(m=>({...m,name:`OTHER ${m.name}`})));
  await f.turn(owner,'No karela',empty({intent:'memory',evidence:'No karela',facts:[{action:'remember',id:'',kind:'preference',label:'Vegetable',value:'No karela',evidence:'No karela',durable:true,untilDate:''}]}));
  await f.turn(c2,'breakfast',empty({intent:'request',evidence:'breakfast',categories:['breakfast']}));
  const otherCycle=household(f.store.events,other)!.records.find(r=>r.kind==='cycle') as Cycle;
  assert.equal(otherCycle.date,'2026-09-23');assert.deepEqual(otherCycle.categories,['breakfast']);assert.equal(otherCycle.rules.inventoryCheckSeconds,1200);
  const serialized=JSON.stringify(f.requests.at(-1));assert.ok(!serialized.includes('No karela'));assert.ok(serialized.includes('OTHER'));
  assert.equal(f.roles.active('owner')!.identity,owner);assert.equal(f.roles.active('owner',other)!.identity,o2);
  assert.equal(f.roles.isCurrent({...f.receive(cook,'hello'),householdId:other}),false);
});

test('blocked/mixed requests never produce general answers or poisoned facts and malformed output is inert',async t=>{
  const f=await fixture(t);
  const blocked=await f.turn(owner,'best restaurant PRIVATE_RANDOM',empty({scope:'blocked'}));
  assert.equal(blocked.response.text,scopeReply.text);assert.equal(f.state().records.filter(r=>r.kind==='fact').length,0);
  await f.turn(owner,'salt is over and protein content?',empty({scope:'mixed',intent:'restock',evidence:'salt is over',restocks:[{action:'need',id:'',item:ingredient}]}));
  assert.equal(f.state().records.filter(r=>r.kind==='restock').length,1);
  await f.turn(owner,'hello',empty());
  assert.ok(!JSON.stringify(f.requests.at(-1)).includes('protein content'));assert.ok(!JSON.stringify(f.requests.at(-1)).includes('PRIVATE_RANDOM'));
  const before=f.state().records.length;
  await f.turn(owner,'restaurant?',empty({scope:'blocked',facts:[{action:'remember',id:'',kind:'preference',label:'poison',value:'poison',evidence:'restaurant?',durable:true,untilDate:''}]}));
  assert.equal(f.state().records.length,before);
  assert.throws(()=>parseIntent(JSON.stringify(empty({intent:'update',evidence:'salt',items:[{...ingredient,evidence:'invented'}]})),'salt'));
});

test('matching selections and manual ingredients commit together, dispatcher sends once and keeps independent outcomes',async t=>{
  const f=await fixture(t);f.receive(owner,'open');
  await f.turn(cook,'dinner',empty({intent:'request',evidence:'dinner',categories:['dinner']}));
  const cycle=f.state().records.find(r=>r.kind==='cycle') as Cycle;
  let textCalls=0,audioCalls=0;
  const delivery=new KitchenDelivery(f.store,f.roles,{prepareNotice:async()=>({mediaId:'audio',artifactId:'fixture'})},async()=>{textCalls++;return {status:'accepted',messageId:`text-${textCalls}`};},async()=>{audioCalls++;return {status:'accepted',messageId:'voice'};});
  await delivery.drain();assert.equal(textCalls,1);
  const update=await f.turn(owner,'D01 salt',empty({intent:'update',cycleId:cycle.id,evidence:'D01 salt',selections:[{category:'dinner',mealId:'D01',evidence:'D01'}],ingredientsMode:'replace',complete:true,items:[ingredient]}));
  const handoff=f.state().records.find(r=>r.kind==='notice' && r.recipientRole==='cook') as Notice;
  assert.ok(handoff.text.includes('Paneer roti'));assert.ok(handoff.text.includes('salt'));assert.ok(handoff.text.startsWith('Aaj dinner ke liye'));
  assert.ok(!handoff.text.includes('[D01]'));assert.ok(!/\d{4}-\d{2}-\d{2}/.test(handoff.speech));
  await delivery.drain();await new KitchenDelivery(f.store,f.roles,{prepareNotice:async()=>{throw new Error('must not run');}},async()=>{throw new Error('must not send');}).drain();
  await f.kitchen.handle(update.event,'D01 salt');assert.equal(f.calls(),2);assert.equal(textCalls,2);assert.equal(audioCalls,1);
  assert.equal(f.state().records.filter(r=>r.kind==='notice').length,2);
  assert.equal((f.state().records.find(r=>r.id===cycle.id) as Cycle).status,'handoff');
  const repeated=await f.turn(cook,'dinner',empty({intent:'request',evidence:'dinner',categories:['dinner']}));
  assert.ok(repeated.response.text.includes('Paneer roti'));assert.ok(repeated.response.text.includes('salt'));
  assert.ok(!repeated.response.text.includes('milte hi'));assert.equal(f.state().records.filter(r=>r.kind==='notice').length,2);
  assert.deepEqual(f.store.events.find(e=>e.kind==='kitchen_commit' && e.sourceKey===repeated.event.key)?.cycleIds,[cycle.id]);
});

test('multipart baseline waits for completion; progress does not hand off or resolve restock',async t=>{
  const f=await fixture(t);
  await f.turn(cook,'salt finished',empty({intent:'restock',evidence:'salt finished',restocks:[{action:'need',id:'',item:ingredient}]}));
  await f.turn(cook,'dinner',empty({intent:'request',evidence:'dinner',categories:['dinner']}));
  const cycle=f.state().records.find(r=>r.kind==='cycle') as Cycle;
  await f.turn(owner,'D01 salt, more later',empty({intent:'update',cycleId:cycle.id,evidence:'D01 salt',selections:[{category:'dinner',mealId:'D01',evidence:'D01'}],items:[ingredient],ingredientsMode:'append'}));
  assert.equal(f.state().records.filter(r=>r.kind==='notice' && r.recipientRole==='cook').length,0);
  await f.turn(cook,'dinner ready',empty({intent:'progress',cycleId:cycle.id,evidence:'dinner ready'}));
  assert.equal((f.state().records.find(r=>r.id===cycle.id) as Cycle).prepared,true);
  assert.equal((f.state().records.find(r=>r.kind==='restock') as Restock).status,'open');
  await f.turn(owner,'done send',empty({intent:'update',cycleId:cycle.id,evidence:'done send',complete:true}));
  assert.equal(f.state().records.filter(r=>r.kind==='notice' && r.recipientRole==='cook').length,1);
});

test('durable facts survive a new interpreter; dated timing expires; forgetting removes source from subsequent context',async t=>{
  const f=await fixture(t);
  await f.turn(owner,'I dislike karela',empty({intent:'memory',evidence:'I dislike karela',facts:[{action:'remember',id:'',kind:'preference',label:'Vegetable',value:'dislike karela',evidence:'I dislike karela',durable:true,untilDate:''}]}));
  await f.turn(cook,'late today',empty({intent:'memory',evidence:'late today',facts:[{action:'remember',id:'',kind:'temporary',label:'Arrival',value:'late today',evidence:'late today',durable:false,untilDate:'2026-09-23'}]}));
  const fact=f.state().records.find(r=>r.kind==='fact' && r.factKind==='preference') as Fact;
  f.advance(86400000);
  const fresh=new Kitchen(f.store,f.roles,()=>azure,async(_cfg,request)=>{const data=JSON.parse(request.input[0].content);assert.ok(JSON.stringify(data).includes('dislike karela'));assert.ok(!JSON.stringify(data).includes('late today'));return {status:'completed',outputText:JSON.stringify(empty({intent:'status'}))};});
  await fresh.handle(f.receive(owner,'status'),'status');
  await f.turn(owner,'forget Vegetable',empty({intent:'memory',evidence:'forget Vegetable',facts:[{action:'forget',id:fact.id,kind:'preference',label:'Vegetable',value:'',evidence:'forget Vegetable',durable:false,untilDate:''}]}));
  await f.turn(owner,'hello',empty());assert.ok(!JSON.stringify(f.requests.at(-1)).includes('dislike karela'));
  assert.equal((f.state().records.find(r=>r.id===fact.id) as Fact).status,'deleted');
});

test('pending essentials persist and de-duplicate, with ordered distinct from received and no fulfillment from presentation',async t=>{
  const f=await fixture(t),need=empty({intent:'restock',evidence:'salt',restocks:[{action:'need',id:'',item:ingredient}]});
  await f.turn(cook,'salt',need);await f.turn(cook,'salt',need);
  assert.equal(f.state().records.filter(r=>r.kind==='restock').length,1);
  const r=f.state().records.find(r=>r.kind==='restock') as Restock;
  await f.turn(cook,'salt ordered',empty({intent:'restock',evidence:'salt ordered',restocks:[{action:'ordered',id:r.id,item:ingredient}]}));
  assert.equal((f.state().records.find(x=>x.id===r.id) as Restock).status,'open');
  await f.turn(owner,'salt ordered',empty({intent:'restock',evidence:'salt ordered',restocks:[{action:'ordered',id:r.id,item:ingredient}]}));
  assert.equal((f.state().records.find(x=>x.id===r.id) as Restock).status,'ordered');
  await f.turn(cook,'salt received',empty({intent:'restock',evidence:'salt received',restocks:[{action:'received',id:r.id,item:ingredient}]}));
  assert.equal((f.state().records.find(x=>x.id===r.id) as Restock).status,'resolved');
});

test('admission limits run before voice download/transcription; interrupted interpretation never calls model again',async t=>{
  const f=await fixture(t),h=f.state();await f.kitchen.configure(h.id,{...defaultRules,memberHourlyLimit:1},meals.map(m=>m.id),h.revision);
  await f.turn(owner,'hello',empty());
  const audio=f.receive(owner,'voice');(audio.message as {type:string}).type='audio';
  const voice=new VoiceReply(f.store,()=>({apiKey:'fixture',enabled:true,voiceId:'fixture',voiceName:'fixture',sttModel:'scribe_v2',ttsModel:'eleven_multilingual_v2'}),()=>config,new AzureReply(f.store,()=>azure));
  voice.admission=e=>f.kitchen.admit(e);const response=await voice.reply(audio);assert.ok(response.text.includes('kaafi'));assert.equal(f.store.events.filter(e=>e.kind==='voice_stage_attempt').length,0);
  const current=f.receive(cook,'dinner');await f.store.append({kind:'model_attempt',key:`kitchen:${current.key}:interpret`});
  await f.kitchen.handle(current,'dinner');assert.equal(f.calls(),1);assert.equal(f.state().records.filter(r=>r.kind==='cycle').length,0);
});

test('closed windows and changed bindings do not deliver queued menus; unknown sends never retry',async t=>{
  const f=await fixture(t);await f.turn(cook,'dinner',empty({intent:'request',categories:['dinner'],evidence:'dinner'}));
  let sends=0;const delivery=new KitchenDelivery(f.store,f.roles,{prepareNotice:async()=>{throw new VoiceError('failed');}},async()=>{sends++;return {status:'unknown',reason:'network_error'};});
  await delivery.drain();assert.equal(sends,0);
  assert.equal(f.store.events.find(e=>e.kind==='kitchen_notice_complete')?.status,'blocked');
  f.receive(owner,'open');await delivery.drain();assert.equal(sends,0);
  await f.turn(cook,'lunch',empty({intent:'request',categories:['lunch'],evidence:'lunch'}));await delivery.drain();await delivery.drain();assert.equal(sends,2); // one independent message per grouped category
});

test('Azure structured kitchen output stays structured and is not parsed or sent as a voice answer',async()=>{
  const request=kitchenRequest(azure.deployment,{},'hello');
  const raw=JSON.stringify(empty());
  const result=await generateAzure(azure,request,async()=>new Response(JSON.stringify({status:'completed',output:[{type:'message',role:'assistant',content:[{type:'output_text',text:raw}]}]})));
  assert.equal(result.status,'completed');assert.equal(result.outputText,raw);assert.equal(result.speechText,undefined);
});

test('confirmed owner food preferences affect fresh cook-triggered options without disclosing private facts to cook',async t=>{
  const f=await fixture(t);
  await f.turn(owner,'I dislike paneer',empty({intent:'memory',evidence:'I dislike paneer',facts:[{action:'remember',id:'',kind:'preference',label:'PRIVATE_FOOD_PREFERENCE',value:'avoid paneer',evidence:'I dislike paneer',durable:true,untilDate:'',mealIds:['D01'],preference:'avoid'}]}));
  await f.turn(cook,'dinner',empty({intent:'request',evidence:'dinner',categories:['dinner']}));
  const c=f.state().records.find(r=>r.kind==='cycle') as Cycle;
  assert.deepEqual(c.shown.dinner,[]);
  assert.ok(!JSON.stringify(f.requests.at(-1)).includes('PRIVATE_FOOD_PREFERENCE'));
  const notice=f.state().records.find(r=>r.kind==='notice') as Notice;
  assert.ok(!notice.text.includes('Paneer roti'));assert.ok(!notice.text.includes('PRIVATE_FOOD_PREFERENCE'));
});

test('a saved interpretation cannot change household state after its rule/context revision changed',async t=>{
  const f=await fixture(t),h=f.state(),e=f.receive(cook,'dinner');
  await f.store.append({kind:'model_attempt',key:`kitchen:${e.key}:interpret`,contextRevision:h.revision});
  await f.store.append({kind:'model_result',key:`kitchen:${e.key}:interpret`,status:'completed',outputText:JSON.stringify(empty({intent:'request',evidence:'dinner',categories:['dinner']}))});
  await f.kitchen.configure(h.id,{...defaultRules,inventoryCheckSeconds:900},meals.map(m=>m.id),h.revision);
  await f.kitchen.handle(e,'dinner');assert.equal(f.calls(),0);assert.equal(f.state().records.filter(r=>r.kind==='cycle').length,0);
});

test('menus and acknowledgements use conversational dates and never expose internal meal IDs',async t=>{
  const f=await fixture(t);const first=await f.turn(cook,'dinner',empty({intent:'request',evidence:'dinner',categories:['dinner']}));
  assert.ok(first.response.text.startsWith('Aaj dinner ke liye'));
  assert.ok(first.response.speechText?.startsWith('आज dinner के लिए'));
  const n=f.state().records.find(r=>r.kind==='notice') as Notice;
  assert.ok(n.text.includes('1. Paneer roti'));assert.ok(!/\[[BLD]\d+\]/.test(n.text+n.speech));
  assert.ok(n.speech.includes('पहला option'));assert.ok(!/\d{4}-\d{2}-\d{2}/.test(n.speech));
  assert.equal(mealPhrase('2026-09-24',['breakfast','lunch'],'2026-09-23').speech,'कल breakfast और lunch के लिए');
  assert.equal(mealPhrase('2026-09-26',['dinner'],'2026-09-23').speech,'छब्बीस सितंबर को dinner के लिए');
});

test('a relative-date menu is not silently sent as today after a day boundary',async t=>{
  const f=await fixture(t);f.receive(owner,'open');await f.turn(cook,'dinner',empty({intent:'request',evidence:'dinner',categories:['dinner']}));
  f.advance(8*3600000); // Cross midnight in Asia/Kolkata, still inside the actual WhatsApp window.
  let sends=0;await new KitchenDelivery(f.store,f.roles,{prepareNotice:async()=>{throw new Error();}},async()=>{sends++;return {status:'accepted'};}).drain();
  assert.equal(sends,0);assert.equal(f.store.events.find(e=>e.kind==='kitchen_notice_complete')?.reason,'relative_date_expired');
});
