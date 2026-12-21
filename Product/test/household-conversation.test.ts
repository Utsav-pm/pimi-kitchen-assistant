import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Journal} from '../src/journal.ts';
import {ParticipantRoles} from '../src/participants.ts';
import {VoiceReply} from '../src/voice-reply.ts';
import {AzureReply} from '../src/ai-reply.ts';
import {MealRuntime} from '../src/meal-runtime.ts';
import {MealDelivery} from '../src/meal-delivery.ts';
import {MealWorkspace,stateOf,recordsOf,profileOf,memberOf,sourceFrom,commitMeal} from '../src/meal-domain.ts';
import type {MealSession,Meal,Dish} from '../src/meal-domain.ts';
import {sessionView,householdContract,sessionUsable,sessionDispatchAllowed,isMealSession} from '../src/meal-sessions.ts';
import type {SessionOutgoing} from '../src/meal-sessions.ts';
import {mealModelConfiguration} from '../src/meal-model-roles.ts';
import {applyTimezoneApprovals} from '../src/meal-bootstrap.ts';
import {scopeReplies,scopeNotes,greetingReplies,householdScopeVersion} from '../src/household-conversation-model.ts';
import {applyOwnerMaintenance} from '../src/owner-maintenance.ts';
import {householdContext,windowFor,conversationWindows,conversationGapMs,mealProgress} from '../src/household-context.ts';
import {deferredTurns,deferredRequests,holdingText,finalFailureText} from '../src/household-continuation.ts';
import {callAgent} from '../src/agent-model.ts';
import {flowBasis,handoffReady,ownerGuidance,recipeDeliveryBasis,savedRecipes} from '../src/owner-meal-flow.ts';
import {sourceContext} from '../src/meal-sources.ts';
import {flowHeld} from '../src/meal-flow-control.ts';
import {setRecipeLibraryForTests} from '../src/recipe-library.ts';
import type {LibraryRecipe} from '../src/recipe-library.ts';

const config={accessToken:'fixture',appSecret:'fixture',verifyToken:'fixture',phoneNumberId:'10001',wabaId:'10002',graphVersion:'v25.0',allowedSenders:['10000000001']};
const azure={enabled:true,apiKey:'fixture',endpoint:'https://unit-test.openai.azure.com/openai/v1/',deployment:'fixture'};
const voiceConfig={enabled:false,apiKey:'fixture',voiceId:'fixture',voiceName:'fixture',sttModel:'scribe_v2',ttsModel:'eleven_multilingual_v2'};
const answer=(text='Which ingredients would you like?',role='owner',action='reply',evidence='')=>({role,action,mealId:null,text,choices:[],evidence});
const draft=(extra:any={})=>{const {session,planning,sharedSummary,recipe,...rest}=extra;return {scope:'meal',intent:'clarify',task:{id:null,date:session?.mode==='new'?session.date:null,occasion:session?.mode==='new'?session.occasion:null},answerTo:null,answerSource:null,supersedes:[],observations:[],permissions:[],research:null,messages:[answer()],...rest};};
const reviewed=(extra:any={})=>({approved:true,factsApproved:true,actionsApproved:true,messagesApproved:true,sharingApproved:false,issues:[],clarification:null,currentReply:null,recoveryReply:null,rewrites:[],...extra});
const result=(data:any)=>({status:'completed' as const,text:JSON.stringify(data),output:[],durationMs:1});
async function fixture(t:any){
  const root=mkdtempSync(join(tmpdir(),'pimi-household-')),store=new Journal(join(root,'events.jsonl'));t.after(()=>{store.close();rmSync(root,{recursive:true,force:true});});
  let now=Date.parse('2026-10-17T09:00:00Z'),serial=0;
  const roles=new ParticipantRoles(store,()=>config,()=>now);await roles.initialize();await roles.bindCook('10000000002',false);
  const voice=new VoiceReply(store,()=>voiceConfig,()=>roles.configuration(),new AzureReply(store,()=>azure));
  let model:any=async()=>result(draft()),review:any=reviewed();const calls:any[]=[];
   const runtime=new MealRuntime(store,roles,()=>azure,voice,{householdLed:true,model:async(c,r,s)=>{calls.push({config:c,request:r});if(r.text?.format?.name==='household_review')return typeof review==='function'?review(r,s):result(review);return model(r,s);}});runtime.debounceMs=0;await runtime.initialize('home:initial');
  const receive=(text:string,role='owner',extra:any={})=>{const m={id:`wamid.fixture${++serial}`,from:role==='owner'?'10000000001':'10000000002',type:'text',text:{body:text},timestamp:String(now/1000),...extra};return store.append({kind:'message_received',key:`10001:${m.id}`,phoneNumberId:'10001',message:m,...roles.stamp(m)});};
  const workspace=(text='Fixture setup')=>{const e=receive(text);store.append({kind:'reply_complete',key:e.key});return new MealWorkspace(stateOf(store,'home:initial'),sourceFrom(e,text),new Date(now).toISOString());};
  const cookOpening=receive('Fixture greeting','cook');store.append({kind:'reply_complete',key:cookOpening.key});
  const persist=async(ws:MealWorkspace)=>commitMeal(store,stateOf(store,'home:initial'),[...ws.changed.values()],`fixture:${++serial}`);
  const ws=workspace();for(const b of roles.bindings()){const m=memberOf(ws.state,b.bindingKey)!;ws.put({...m,textLanguage:b.role==='owner'?'en':'hinglish',audioLanguage:null,confirmed:true});}ws.put({...profileOf(ws.state)!,timezone:'Asia/Kolkata',timezoneConfirmed:true,communicationConfirmed:true});await persist(ws);
  const sends:any[]=[];const send=async(...args:any[])=>{sends.push(args);return {status:'accepted' as const,messageId:`sent-${sends.length}`};};const delivery=new MealDelivery(store,roles,voice,{text:send,choices:send,reaction:send,audio:send});delivery.sessionOnly=true;
  const state=()=>stateOf(store,'home:initial');
  const seed=async()=>{const ws=workspace(),meal=ws.apply({type:'meal',date:'2026-10-17',occasion:'dinner'}) as Meal;ws.apply({type:'requirements',mealId:meal.id,items:[{name:'lentils',quantity:'200 g'}]});const session=ws.put({id:`session:fixture${++serial}`,kind:'session',version:0,source:'',updatedAt:'',date:'2026-10-17',occasion:'dinner',status:'open',ownerBinding:roles.active('owner')!.bindingKey,cookBinding:roles.active('cook')!.bindingKey,mealIds:[meal.id],sources:[ws.source.key],permissions:[],recipeKnown:null,recipeFinalized:true,methodFinalized:true} satisfies MealSession);await persist(ws);return {session,mealId:meal.id};};
  const useSession=(id:string,body:any,historical=false)=>{model=async()=>result({...body,task:{id,date:null,occasion:null}});};
  return {root,store,roles,runtime,delivery,calls,sends,receive,workspace,persist,state,seed,useSession,setModel:(m:any)=>model=m,setReview:(r:any)=>review=r,advance:(ms:number)=>now+=ms};
}

test('production contract is explicit and ordinary clarification uses one call with no old raw history',async t=>{
  const f=await fixture(t);const old=f.receive('OLD_PRIVATE_STOCK_WAS_READY');f.store.append({kind:'reply_complete',key:old.key});
  f.advance(conversationGapMs+1);
  f.setModel(async()=>result(draft({messages:[answer('Will you provide the ingredients and method?')]})));
  await f.runtime.handle(f.receive('I want an unfamiliar dish.'));await f.delivery.drain();
  assert.equal(f.calls.length,1);assert.ok(!JSON.stringify(f.calls[0]).includes('OLD_PRIVATE_STOCK_WAS_READY'));assert.equal(f.sends.length,1);
});
test('clear facts survive together with a reviewer clarification',async t=>{
  const f=await fixture(t),source='Dinner for five today';
  f.setModel(async()=>result(draft({intent:'clarify',session:{mode:'new',date:'2026-10-17',occasion:'dinner'},observations:[{type:'meal',date:'2026-10-17',occasion:'dinner',evidence:source},{type:'headcount',mealId:'meal:2026-10-17:dinner',count:5,evidence:source}]})));
  f.setReview(reviewed({approved:false,actionsApproved:false,issues:['Method needs clarification.'],clarification:'Will you provide the ingredients and method?'}));
  await f.runtime.handle(f.receive(source));await f.delivery.drain();
  assert.equal(recordsOf(f.state(),'meal')[0].headcount,5);assert.equal(f.sends[0][2],'Will you provide the ingredients and method?');assert.equal(f.store.events.filter(e=>e.kind==='meal_turn_failure').length,0);
});
test('rejected facts do not mutate meal state or discard the approved question',async t=>{
  const f=await fixture(t);f.setModel(async()=>result(draft({intent:'clarify',session:{mode:'new',date:'2026-10-17',occasion:'dinner'},observations:[{type:'meal',date:'2026-10-17',occasion:'dinner',evidence:'Maybe dinner'}]})));
  f.setReview(reviewed({approved:false,factsApproved:false,actionsApproved:false,issues:['Date unclear.'],clarification:'Which day is this dinner for?'}));await f.runtime.handle(f.receive('Maybe dinner'));assert.equal(recordsOf(f.state(),'meal').length,0);assert.equal(recordsOf(f.state(),'outgoing').at(-1)!.text,'Which day is this dinner for?');
});
test('checker assignment does not require recipe changes and remains a stock question',async t=>{
  const f=await fixture(t),{session,mealId}=await f.seed();
  f.useSession(session.id,draft({intent:'availability',session:{mode:'selected',date:null,occasion:null},observations:[{type:'delegate_check',mealId,checker:'owner',evidence:'I will check'}],messages:[answer('Are the 200 g lentils available?')]}));
  await f.runtime.handle(f.receive('continue; I will check'));assert.equal((f.state().records[mealId] as Meal).stockChecker,'owner');assert.deepEqual((f.state().records[mealId] as Meal).requirements,[{name:'lentils',quantity:'200 g'}]);
});
test('availability cannot grant a start instruction even when the model labels it valid',async t=>{
  const f=await fixture(t),{session,mealId}=await f.seed();
  f.useSession(session.id,draft({intent:'availability',session:{mode:'selected',date:null,occasion:null},observations:[{type:'readiness',mealId,state:'ready',shortages:[],evidence:'All available'}],messages:[answer('Ready.'),answer('Shuru kijiye.','cook','start_cooking','All available')]}));
  await f.runtime.handle(f.receive('continue; All available'));await f.delivery.drain();assert.equal(f.sends.filter(s=>s[1]==='10000000002').length,0);assert.equal((f.state().records[mealId] as Meal).readiness,'ready');
});
test('an authorized start requires finalized recipe and actual ingredient availability',async t=>{
  const f=await fixture(t),{session,mealId}=await f.seed();
  const count=f.workspace();count.apply({type:'headcount',mealId,count:5});await f.persist(count);
  f.useSession(session.id,draft({intent:'permission',session:{mode:'selected',date:null,occasion:null},observations:[{type:'readiness',mealId,state:'ready',shortages:[],evidence:'Everything is here'}],permissions:[{action:'start_cooking',evidence:'tell cook to start'}],messages:[answer('I’ll pass that on.'),answer('Dal banana shuru kijiye.','cook','start_cooking','tell cook to start')]}));
  await f.runtime.handle(f.receive('continue; Everything is here; tell cook to start'));await f.delivery.drain();assert.equal(f.sends.filter(s=>s[1]==='10000000002').length,1);assert.match(f.sends.find(s=>s[1]==='10000000002')[2],/5 logon ke liye/);assert.equal((f.state().records[mealId] as Meal).cooking,'unknown');
});

test('complete reviewed wording replacements fix language and tense without a third model pass',async t=>{
  const f=await fixture(t),{session,mealId}=await f.seed();
  f.useSession(session.id,draft({intent:'plan',permissions:[{action:'start_cooking',evidence:'tell the cook to prepare'}],observations:[{type:'readiness',mealId,state:'ready',shortages:[],evidence:'Everything is available'},{type:'cooking',mealId,state:'preparing',evidence:'tell the cook to prepare'}],messages:[answer('मैंने कुक को कह दिया है।'),answer('Dal taiyar kijiye.','cook','start_cooking','tell the cook to prepare')]}));
  f.setReview(reviewed({approved:false,messagesApproved:false,issues:['Wrong owner language and premature sent claim.'],rewrites:[{index:0,text:'I will ask the cook to prepare it.'},{index:1,text:'Dal taiyar kijiye.'}]}));
  await f.runtime.handle(f.receive('Everything is available; tell the cook to prepare'));await f.delivery.drain();assert.equal(f.calls.length,2);assert.equal((f.state().records[mealId] as Meal).cooking,'unknown');assert.ok(f.sends.some(s=>s[1]==='10000000001'&&s[2]==='I will ask the cook to prepare it.'));assert.equal(f.store.events.filter(e=>e.kind==='meal_turn_failure').length,0);
});
test('new meal does not split a continuous timed conversation or close an earlier meal',async t=>{
  const f=await fixture(t),{session,mealId}=await f.seed(),ws=f.workspace('OLD_UNFINISHED_TASK');const old=ws.get(session.id,'session');ws.put({...old,sources:[...old.sources,ws.source.key]});await f.persist(ws);
  f.setModel(async()=>result(draft({intent:'plan',session:{mode:'new',date:'2026-10-17',occasion:'lunch'},observations:[{type:'meal',date:'2026-10-17',occasion:'lunch',evidence:'new lunch'}],messages:[answer('What would you like for lunch?')]})));
  await f.runtime.handle(f.receive('new lunch'));assert.ok(JSON.stringify(f.calls).includes('OLD_UNFINISHED_TASK'));assert.equal((f.state().records[session.id] as MealSession).status,'open');assert.equal((f.state().records[mealId] as Meal).cooking,'unknown');assert.equal(conversationWindows(f.store,f.roles,'home:initial').length,1);
});
test('a closed meal can be read without restarting its actions',async t=>{
  const f=await fixture(t),{session}=await f.seed(),ws=f.workspace();ws.put({...ws.get(session.id,'session'),status:'closed'});await f.persist(ws);
  f.useSession(session.id,draft());await f.runtime.handle(f.receive('continue'));assert.equal(f.calls.length,2);assert.equal(f.store.events.filter(e=>e.kind==='meal_turn_failure').length,0);assert.equal((f.state().records[session.id] as MealSession).status,'closed');
});
test('link relay preserves exact link, does not inspect it, and text succeeds without speech',async t=>{
  const f=await fixture(t),{session}=await f.seed(),url='https://example.com/recipe?v=1';const ws=f.workspace(),cook=memberOf(ws.state,f.roles.active('cook')!.bindingKey)!;ws.put({...cook,audioLanguage:'hi'});await f.persist(ws);
  f.useSession(session.id,draft({intent:'relay',session:{mode:'selected',date:null,occasion:null},messages:[answer('I’ll send the link.'),answer(`Owner ne yeh video bheja hai: ${url}`,'cook','relay_link',url)]}));
  f.delivery.reviewSpeech=async()=>false;await f.runtime.handle(f.receive(`continue; send ${url} to cook`));await f.delivery.drain();
  assert.equal(recordsOf(f.state(),'source_job').length,0);assert.equal(f.sends.filter(s=>s[1]==='10000000002').length,1);assert.ok(f.sends.some(s=>s[2].includes(url)));assert.ok(f.store.events.some(e=>e.kind==='meal_audio_failed'));
});
test('link relay cannot silently alter or add a URL',async t=>{
  const f=await fixture(t),{session}=await f.seed(),url='https://example.com/original';f.useSession(session.id,draft({intent:'relay',session:{mode:'selected',date:null,occasion:null},messages:[answer('I’ll send it.'),answer('Yeh link dekhiye https://example.com/other','cook','relay_link',url)]}));await f.runtime.handle(f.receive(`continue; send ${url}`));await f.delivery.drain();assert.equal(f.sends.filter(s=>s[1]==='10000000002').length,0);
});
test('unrequested research never starts and cannot be hidden behind a message',async t=>{
  const f=await fixture(t),{session}=await f.seed();f.useSession(session.id,draft({intent:'plan',session:{mode:'selected',date:null,occasion:null},research:{operation:'search',input:'lentil recipe',evidence:'continue'}}));await f.runtime.handle(f.receive('continue'));assert.equal(recordsOf(f.state(),'source_job').length,0);assert.ok(f.store.events.some(e=>e.kind==='meal_turn_failure'&&e.reason==='research_not_requested'));
});
test('role configurations default to baseline and do not share mutable deployment settings',()=>{
  assert.equal(mealModelConfiguration(azure,'background',{}),azure);assert.equal(mealModelConfiguration(azure,'review',{PIMI_AZURE_REVIEW_DEPLOYMENT:'review-fixture'}).deployment,'review-fixture');assert.equal(azure.deployment,'fixture');assert.throws(()=>mealModelConfiguration(azure,'review',{PIMI_AZURE_REVIEW_DEPLOYMENT:'../invalid'}));
});
test('session view carries only enduring explicit memory and adopted reusable dishes',async t=>{
  const f=await fixture(t),ws=f.workspace('Remember a preference');ws.apply({type:'memory',topic:'usual preference',value:'Mild food',category:'preference',audience:'shared',basis:'explicit',mealId:null,expiresOn:null});ws.apply({type:'memory',topic:'temporary',value:'Stock is ready',category:'knowledge',audience:'self',basis:'explicit',mealId:null,expiresOn:'2026-10-17'});ws.apply({type:'dish',name:'One-off dish',aliases:[],occasions:['dinner'],ingredients:[],method:'Unknown',references:[],yield:null,active:true,complete:false});await f.persist(ws);
  const sessionOnly=f.workspace();const dish=recordsOf(f.state(),'dish')[0];sessionOnly.put({...dish,durable:false});await f.persist(sessionOnly);
  const view=sessionView(f.state());assert.equal(recordsOf(view,'memory').length,1);assert.equal(recordsOf(view,'dish').length,0);
});
test('next local day invalidates prior transient session without claiming meal completion',async t=>{
  const f=await fixture(t),{session,mealId}=await f.seed();assert.equal(sessionUsable(f.state(),session.id,'2026-10-17T18:29:59Z'),true);assert.equal(sessionUsable(f.state(),session.id,'2026-10-17T18:30:00Z'),false);assert.equal((f.state().records[mealId] as Meal).cooking,'unknown');
});
test('durable-memory proposal cannot convert current availability into memory without memory intent',async t=>{
  const f=await fixture(t);f.setModel(async()=>result(draft({intent:'availability',observations:[{type:'memory',topic:'stock',value:'Always ready',category:'knowledge',audience:'self',basis:'explicit',mealId:null,expiresOn:null,restore:false,evidence:'All available'}]})));await f.runtime.handle(f.receive('All available'));assert.equal(recordsOf(f.state(),'memory').length,0);
});
test('session state and pending audio survive a journal restart without generating a second send',async t=>{
  const f=await fixture(t),{session}=await f.seed();f.useSession(session.id,draft({session:{mode:'selected',date:null,occasion:null},messages:[answer('Which ingredient is missing?')]}));await f.runtime.handle(f.receive('continue'));await f.delivery.drain();const reopened=new Journal(join(f.root,'events.jsonl'));try{assert.deepEqual(stateOf(reopened,'home:initial'),f.state());}finally{reopened.close();}await f.delivery.drain();assert.equal(f.sends.length,1);
});
test('a rejected optional shared summary cannot block an otherwise approved answer',async t=>{
  const f=await fixture(t);f.setModel(async()=>result(draft({sharedSummary:'Unapproved optional summary',messages:[answer('I have your answer. What would you like next?')]})));f.setReview(reviewed({approved:false,sharingApproved:false,issues:['Optional summary is unsuitable.']}));
  await f.runtime.handle(f.receive('Please explain'));assert.equal(recordsOf(f.state(),'outgoing').at(-1)!.text,'I have your answer. What would you like next?');assert.equal(f.store.events.filter(e=>e.kind==='meal_turn_failure').length,0);
});
test('review can supply the missing current-speaker answer without creating a contact',async t=>{
  const f=await fixture(t),{session}=await f.seed();f.useSession(session.id,draft({session:{mode:'selected',date:null,occasion:null},messages:[]}));f.setReview(reviewed({currentReply:'Noted. I’ll wait for your instruction before contacting the cook.'}));await f.runtime.handle(f.receive('continue'));await f.delivery.drain();assert.equal(f.sends.length,1);assert.match(f.sends[0][2],/wait/);
});
test('revoking contact authorization blocks an already queued cook instruction',async t=>{
  const f=await fixture(t),{session,mealId}=await f.seed();f.useSession(session.id,draft({intent:'permission',session:{mode:'selected',date:null,occasion:null},observations:[{type:'readiness',mealId,state:'ready',shortages:[],evidence:'All here'}],permissions:[{action:'start_cooking',evidence:'start now'}],messages:[answer('I’ll pass it on.'),answer('Ab shuru kijiye.','cook','start_cooking','start now')]}));await f.runtime.handle(f.receive('continue; All here; start now'));
  const queued=recordsOf(f.state(),'outgoing').find(o=>o.role==='cook')! as SessionOutgoing;assert.equal(sessionDispatchAllowed(f.state(),queued,'2026-10-17T09:00:00Z'),true);
  f.useSession(session.id,draft({intent:'permission',session:{mode:'selected',date:null,occasion:null},permissions:[{action:'pause_contact',evidence:'do not contact'}],messages:[answer('I’ll hold off.')]}));await f.runtime.handle(f.receive('continue; do not contact'));await f.delivery.drain();assert.equal(f.sends.filter(s=>s[1]==='10000000002').length,0);assert.equal(sessionDispatchAllowed(f.state(),queued,'2026-10-17T09:00:00Z'),false);
});
test('changing the meal count invalidates earlier cooking permission and stock readiness',async t=>{
  const f=await fixture(t),{session,mealId}=await f.seed(),ws=f.workspace();const s=ws.get(session.id,'session');ws.put({...s,sources:[...s.sources,ws.source.key],permissions:[{action:'start_cooking',source:ws.source.key,binding:s.ownerBinding,mealId}]});ws.apply({type:'readiness',mealId,state:'ready',shortages:[]});await f.persist(ws);
  f.useSession(session.id,draft({intent:'plan',session:{mode:'selected',date:null,occasion:null},observations:[{type:'headcount',mealId,count:8,evidence:'eight people'}],messages:[answer('For eight people. Are the agreed amounts enough?')]}));await f.runtime.handle(f.receive('continue; eight people'));assert.equal((f.state().records[mealId] as Meal).readiness,'unknown');assert.equal((f.state().records[session.id] as MealSession).permissions.length,0);
});
test('a native checker choice binds to the delivered current session and is saved',async t=>{
  const f=await fixture(t),{session,mealId}=await f.seed();f.useSession(session.id,draft({session:{mode:'selected',date:null,occasion:null},messages:[{...answer('Who will check?'),choices:[{label:'I will',value:'owner'},{label:'Cook',value:'cook'}]}]}));await f.runtime.handle(f.receive('continue'));await f.delivery.drain();const menu=recordsOf(f.state(),'outgoing').at(-1)!;
  f.setModel(async()=>result(draft({intent:'availability',session:{mode:'selected',date:null,occasion:null},observations:[{type:'delegate_check',mealId,checker:'owner',evidence:'owner'}],messages:[answer('Please check the 200 g lentils and tell me if they are available.')]})));
  const count=f.calls.length;await f.runtime.handle(f.receive('', 'owner',{type:'interactive',interactive:{button_reply:{id:menu.choices[0].id,title:'I will'}}}));assert.equal(f.calls.length-count,1);assert.equal((f.state().records[mealId] as Meal).stockChecker,'owner');
});
test('cook sees the shared owner conversation while private saved memories remain scoped',async t=>{
  const f=await fixture(t),{session}=await f.seed(),ws=f.workspace('OWNER_MEAL_DETAILS');ws.put({...ws.get(session.id,'session'),sources:[...session.sources,ws.source.key]});ws.apply({type:'memory',topic:'private preference',value:'SELF_ONLY_MEMORY',category:'preference',audience:'self',basis:'explicit',mealId:null,expiresOn:null,restore:false});await f.persist(ws);f.useSession(session.id,draft({messages:[answer('Kis cheez ki zaroorat hai?','cook')]}));await f.runtime.handle(f.receive('continue','cook'));assert.ok(JSON.stringify(f.calls).includes('OWNER_MEAL_DETAILS'));assert.ok(!JSON.stringify(f.calls).includes('SELF_ONLY_MEMORY'));assert.equal(f.store.events.filter(e=>e.kind==='meal_turn_failure').length,0);
});
test('standalone replies serialize identically on restart without undefined session keys',async t=>{
  const f=await fixture(t);await f.runtime.handle(f.receive('Hello'));const out=recordsOf(f.state(),'outgoing')[0];assert.equal(Object.hasOwn(out,'sessionId'),false);const reopened=new Journal(join(f.root,'events.jsonl'));try{assert.deepEqual(stateOf(reopened,'home:initial'),f.state());}finally{reopened.close();}
});
test('invalid session permissions cannot claim a foreign source or binding',async t=>{
  const f=await fixture(t),{session}=await f.seed();assert.equal(isMealSession(session),true);assert.equal(isMealSession({...session,permissions:[{action:'start_cooking',source:'missing',binding:session.ownerBinding,mealId:null}]}),false);assert.equal(isMealSession({...session,date:'2026-02-30'}),false);
});
test('a delegated cook can provide the recipe but an undelegated cook cannot',async t=>{
  const f=await fixture(t),{session}=await f.seed();const observation={type:'dish',id:null,name:'Lentils',aliases:[],occasions:['dinner'],ingredients:[{name:'lentils',quantity:'200 g'}],method:'Boil until soft.',references:[],yield:4,active:true,complete:true,evidence:'200 g lentils; boil until soft'};
  f.useSession(session.id,draft({intent:'ingredients',session:{mode:'selected',date:null,occasion:null},observations:[observation],messages:[answer('Recipe mil gayi.','cook')]}));await f.runtime.handle(f.receive('continue; 200 g lentils; boil until soft','cook'));assert.equal(recordsOf(f.state(),'dish').length,0);
  const ws=f.workspace('Cook may provide the recipe');ws.put({...ws.get(session.id,'session'),sources:[...session.sources,ws.source.key],permissions:[{action:'cook_recipe',source:ws.source.key,binding:session.ownerBinding,mealId:null}]});await f.persist(ws);
  f.useSession(session.id,draft({intent:'ingredients',session:{mode:'selected',date:null,occasion:null},observations:[observation],messages:[answer('Recipe mil gayi.','cook')]}));await f.runtime.handle(f.receive('continue; 200 g lentils; boil until soft','cook'));assert.equal(recordsOf(f.state(),'dish').length,1);
});
test('background memory rejects transient stock even when extraction proposes it',async t=>{
  const f=await fixture(t),e=f.receive('All ingredients are here today');await f.runtime.handle(e);const count=f.calls.length;
  await f.runtime.learn();assert.equal(f.calls.length,count);f.advance(conversationGapMs+1);
  f.setModel(async(r:any)=>String(r.instructions).startsWith('Consolidate')?result({summary:'Stock reported today.',memories:[{topic:'stock',value:'Always ready',sourceKey:e.key,evidence:'All ingredients are here today',audience:'self',category:'knowledge'}],recipes:[]}):result({approved:false}));await f.runtime.learn();assert.equal(recordsOf(f.state(),'memory').length,0);assert.equal(f.store.events.findLast(e=>e.kind==='conversation_memory_result')?.status,'failed');
});
test('background durable memory is source attributed and never sends a message',async t=>{
  const f=await fixture(t),e=f.receive('For my future meals I always prefer mild food');await f.runtime.handle(e);const outgoing=recordsOf(f.state(),'outgoing').length;f.advance(conversationGapMs+1);
  f.setModel(async(r:any)=>String(r.instructions).startsWith('Consolidate')?result({summary:'Owner prefers mild food.',memories:[{topic:'heat',value:'Prefers mild food',sourceKey:e.key,evidence:'always prefer mild food',audience:'shared',category:'preference'}],recipes:[]}):result({approved:true}));await f.runtime.learn();const m=recordsOf(f.state(),'memory')[0];assert.equal(m.source,e.key);assert.equal(m.audience,'shared');assert.equal(recordsOf(f.state(),'outgoing').length,outgoing);const count=f.calls.length;await f.runtime.learn();assert.equal(f.calls.length,count);
});
test('an unrelated request gets the fixed scope reply with no facts, choices or review',async t=>{
  const f=await fixture(t),source='ok how do i buy skates';
  f.setModel(async()=>result(draft({scope:'unrelated',intent:'answer',observations:[{type:'memory',topic:'skates',value:'Wants skates',category:'preference',audience:'self',basis:'explicit',mealId:null,expiresOn:null,restore:false,evidence:source}],sharedSummary:'Owner wants skates',messages:[{...answer('To buy skates: choose inline, quad or ice skates first…'),choices:[{label:'Inline skates',value:'inline'},{label:'Ice skates',value:'ice'}]}]})));
  await f.runtime.handle(f.receive(source));await f.delivery.drain();
  assert.equal(f.calls.length,1);assert.equal(f.sends.length,1);assert.equal(f.sends[0][2],scopeReplies.en);
  const out=recordsOf(f.state(),'outgoing').at(-1)!;assert.equal(out.choices.length,0);assert.equal(recordsOf(f.state(),'memory').length,0);assert.equal(recordsOf(f.state(),'session').length,0);assert.equal(f.store.events.filter(e=>e.kind==='meal_turn_failure').length,0);
});
test('an unrelated cook request gets the fixed reply in the cook language',async t=>{
  const f=await fixture(t);f.setModel(async()=>result(draft({scope:'unrelated',intent:'answer',messages:[answer('Cricket score 250 hai.','cook')]})));
  await f.runtime.handle(f.receive('cricket ka score kya hai','cook'));await f.delivery.drain();
  assert.equal(f.sends.length,1);assert.equal(f.sends[0][1],'10000000002');assert.equal(f.sends[0][2],scopeReplies.hinglish);
});
test('small talk keeps a short friendly line but drops choices and long answers',async t=>{
  const f=await fixture(t);f.setModel(async()=>result(draft({scope:'small_talk',intent:'answer',messages:[{...answer('I’m well, thanks! What shall we plan for dinner?'),choices:[{label:'Dinner',value:'dinner'}]}]})));
  await f.runtime.handle(f.receive('how are you doing today?'));await f.delivery.drain();
  assert.equal(f.sends.at(-1)[2],'I’m well, thanks! What shall we plan for dinner?');assert.equal(recordsOf(f.state(),'outgoing').at(-1)!.choices.length,0);
  f.setModel(async()=>result(draft({scope:'small_talk',intent:'answer',messages:[answer('Thanks! '+'Here is a long explanation about many things. '.repeat(6))]})));
  await f.runtime.handle(f.receive('thanks'));await f.delivery.drain();
  assert.equal(f.sends.at(-1)[2],greetingReplies.en);assert.equal(f.calls.length,2);
});
test('a mixed request keeps the meal part and adds the fixed scope note',async t=>{
  const f=await fixture(t),source='Dinner for five today and also tell me a joke';
  f.setModel(async()=>result(draft({scope:'mixed',intent:'plan',session:{mode:'new',date:'2026-10-17',occasion:'dinner'},observations:[{type:'meal',date:'2026-10-17',occasion:'dinner',evidence:'Dinner for five today'},{type:'headcount',mealId:'meal:2026-10-17:dinner',count:5,evidence:'Dinner for five today'}],messages:[answer('Dinner for five today. What would you like to make?')]})));
  await f.runtime.handle(f.receive(source));await f.delivery.drain();
  assert.equal(recordsOf(f.state(),'meal')[0].headcount,5);assert.equal(f.sends.at(-1)[2],`Dinner for five today. What would you like to make?\n\n${scopeNotes.en}`);
});
test('a free-standing answer is scope-reviewed and a rejected one becomes the fixed reply',async t=>{
  const f=await fixture(t);f.setModel(async()=>result(draft({scope:'meal',intent:'answer',messages:[answer('Paris is the capital of France.')]})));
  f.setReview(reviewed({approved:false,messagesApproved:false,issues:['Not about household meals.'],clarification:scopeReplies.en}));
  await f.runtime.handle(f.receive('what is the capital of France'));await f.delivery.drain();
  const review=f.calls.find(c=>c.request.text?.format?.name==='household_review');assert.ok(review);assert.ok(JSON.stringify(review.request.input).includes('scopeReply'));
  assert.equal(f.sends.at(-1)[2],scopeReplies.en);
});
test('ordinary meal turns keep working and record the scope prompt version',async t=>{
  const f=await fixture(t),{session,mealId}=await f.seed();
  f.useSession(session.id,draft({intent:'availability',session:{mode:'selected',date:null,occasion:null},observations:[{type:'delegate_check',mealId,checker:'owner',evidence:'I will check'}],messages:[answer('Are the 200 g lentils available?')]}));
  await f.runtime.handle(f.receive('continue; I will check'));await f.delivery.drain();
  assert.equal((f.state().records[mealId] as Meal).stockChecker,'owner');assert.equal(f.sends.at(-1)[2],'Are the 200 g lentils available?');
  assert.ok(f.store.events.filter(e=>e.kind==='model_attempt').every(e=>e.promptVersion===`${householdContract}+${householdScopeVersion}`));
});
test('operator timezone approval is consumed once and cannot undo a later human correction',async t=>{
  const f=await fixture(t),approval=JSON.stringify([{approvalId:'synthetic-approval',home:'home:initial',timezone:'Asia/Kolkata'}]);await applyTimezoneApprovals(f.store,f.roles,approval);
  const ws=f.workspace('Use UTC now');ws.apply({type:'profile',timezone:'UTC'});await f.persist(ws);await applyTimezoneApprovals(f.store,f.roles,approval);assert.equal(profileOf(f.state())!.timezone,'UTC');
});

const menuObservation=(name:string,evidence=name)=>({type:'set_menu',mealId:null,names:[name],evidence});
test('dish-only input asks for occasion and follow-up retains the dish and original source',async t=>{
  const f=await fixture(t);f.setModel(async()=>result(draft({session:{mode:'new',date:'2026-10-17',occasion:null},observations:[menuObservation('Lentil stew')]})));
  const initial=f.receive('Lentil stew');await f.runtime.handle(initial);await f.delivery.drain();
  assert.match(f.sends.at(-1)[2],/Which meal/);assert.equal(recordsOf(f.state(),'meal').length,0);assert.equal(recordsOf(f.state(),'dish').length,0);assert.equal(recordsOf(f.state(),'planning_draft').length,0);assert.ok(windowFor(f.store,f.roles,'home:initial',initial.key!));
  const reopened=new Journal(join(f.root,'events.jsonl'));try{assert.deepEqual(stateOf(reopened,'home:initial'),f.state());}finally{reopened.close();}
  f.setModel(async(r:any)=>{const p=JSON.parse(r.input[0].content);assert.ok(p.currentSession.messages.some((m:any)=>m.text==='Lentil stew'));return result(draft({intent:'plan',session:{mode:'new',date:'2026-10-17',occasion:'dinner'},observations:[menuObservation('Lentil stew'),{type:'meal',date:'2026-10-17',occasion:'dinner',evidence:'Dinner today'},{type:'headcount',mealId:'meal:2026-10-17:dinner',count:2,evidence:'two people'}],messages:[answer('Dinner for two. Will you provide the ingredients?')]}));});
  await f.runtime.handle(f.receive('Dinner today for two people'));await f.delivery.drain();
  assert.deepEqual(f.store.events.filter(e=>e.kind==='meal_turn_failure').map(e=>e.reason),[]);
  const meal=recordsOf(f.state(),'meal')[0];assert.equal(meal.headcount,2);assert.equal(meal.dishIds.length,1);assert.equal(recordsOf(f.state(),'dish')[0].source,initial.key);assert.equal(recordsOf(f.state(),'planning_draft').length,0);assert.equal(f.store.events.filter(e=>e.kind==='meal_turn_failure').length,0);
});
test('invalid or past planning date becomes a draft clarification without inventing a meal',async t=>{
  const f=await fixture(t);for(const date of ['2026-02-30','2026-10-16',null]){
    f.setModel(async()=>result(draft({session:{mode:'new',date,occasion:'dinner'},observations:[menuObservation('Rice')]})));await f.runtime.handle(f.receive('Rice'));
    assert.equal(recordsOf(f.state(),'meal').length,0);assert.match(recordsOf(f.state(),'outgoing').at(-1)!.text,/Which day/);
  }assert.equal(f.store.events.filter(e=>e.kind==='meal_turn_failure').length,0);
});
test('incomplete planning is shared until the time gap and cannot grant cook contact',async t=>{
  const f=await fixture(t);f.setModel(async()=>result(draft({session:{mode:'new',date:'2026-10-17',occasion:null},observations:[menuObservation('PRIVATE_DISH')],permissions:[{action:'start_cooking',evidence:'PRIVATE_DISH'}],messages:[answer(),answer('Shuru kijiye.','cook','start_cooking','PRIVATE_DISH')]})));
  await f.runtime.handle(f.receive('PRIVATE_DISH'));await f.delivery.drain();assert.equal(f.sends.filter(s=>s[1]==='10000000002').length,0);
  f.setModel(async(r:any)=>{assert.ok(JSON.stringify(JSON.parse(r.input[0].content).currentSession).includes('PRIVATE_DISH'));return result(draft({messages:[answer('Kya chahiye?','cook')]}));});await f.runtime.handle(f.receive('What next?','cook'));
  f.advance(conversationGapMs+1);f.setModel(async(r:any)=>{assert.ok(!JSON.stringify(JSON.parse(r.input[0].content).currentSession).includes('PRIVATE_DISH'));return result(draft());});await f.runtime.handle(f.receive('Dinner'));assert.equal(f.store.events.filter(e=>e.kind==='meal_turn_failure').length,0);
});
test('active session transcript and saved state remain available after developer owner-number rotation',async t=>{
  const f=await fixture(t),{session}=await f.seed(),before=f.state();
  const event=f.receive('PRIVATE_OWNER_CONTEXT');f.store.append({kind:'reply_complete',key:event.key});
  const ws=f.workspace();ws.put({...ws.get(session.id,'session'),sources:[...session.sources,event.key!]});await f.persist(ws);const preserved=f.state();f.advance(1000);
  await applyOwnerMaintenance(f.store,f.roles,{approvalId:'rotation',home:'home:initial',ownerBinding:f.roles.active('owner')!.bindingKey,expectedOwner:'10000000001',replacementOwner:'10000000004'},true);
  assert.deepEqual(f.state(),preserved);assert.equal(sessionUsable(f.state(),session.id,'2026-10-17T09:00:01Z'),true);
  f.setModel(async(r:any)=>{assert.ok(JSON.stringify(r.input).includes('PRIVATE_OWNER_CONTEXT'));return result(draft({task:{id:session.id,date:null,occasion:null}}));});
  await f.runtime.handle(f.receive('continue','owner',{from:'10000000004'}));assert.equal(f.store.events.filter(e=>e.kind==='meal_turn_failure').length,0);assert.equal(recordsOf(before,'meal').length,recordsOf(f.state(),'meal').length);
});

test('pure clarification retains all three turns without requiring a meal or draft record',async t=>{
  const f=await fixture(t);let turn=0;
  f.setModel(async(r:any)=>{const p=JSON.parse(r.input[0].content);turn++;
    if(turn===1)return result(draft({messages:[answer('When and for how many people?')]}));
    assert.ok(p.currentSession.messages.some((m:any)=>m.text==='Biryani'));
    assert.ok(p.currentSession.messages.some((m:any)=>m.role==='pimi'&&m.text==='When and for how many people?'));
    if(turn===3)assert.ok(p.currentSession.messages.some((m:any)=>m.text==='Lunch for five'));
    return result(draft({messages:[answer('Biryani for lunch for five. Will you provide the recipe?')]}));
  });
  for(const text of ['Biryani','Lunch for five','Yes, I will provide it']){await f.runtime.handle(f.receive(text));await f.delivery.drain();}
  assert.equal(turn,3);assert.equal(f.calls.length,3);assert.equal(f.store.events.filter(e=>e.kind==='meal_turn_failure').length,0);assert.equal(recordsOf(f.state(),'planning_draft').length,0);
});

test('the provider contract does not offer a cross-person action for the current-speaker reply',async t=>{
  const f=await fixture(t);let checked=false;
  f.setModel(async(r:any)=>{const schema=r.text.format.schema,owner=schema.properties.messages.items.anyOf.find((x:any)=>x.properties.role.enum[0]==='owner');assert.deepEqual(owner.properties.action.enum,['reply']);assert.ok(!schema.properties.observations.items.anyOf.some((x:any)=>x.properties.type.enum[0]==='cooking'));checked=true;return result(draft());});
  await f.runtime.handle(f.receive('What time did the cook say?'));assert.equal(checked,true);assert.equal(f.store.events.filter(e=>e.kind==='meal_turn_failure').length,0);
});

test('schema-bound source references and logical meal aliases complete a single-dish plan atomically',async t=>{
  const f=await fixture(t),first=f.receive('Vegetable pulao');await f.runtime.handle(first);
  const second=f.receive('Lunch today for five people');
  f.setModel(async()=>result(draft({intent:'plan',task:{id:null,date:'2026-10-17',occasion:'lunch'},observations:[{type:'meal',date:'2026-10-17',occasion:'lunch',evidence:second.key},menuObservation('Vegetable pulao',first.key),{type:'headcount',mealId:'meal:2026-10-17:lunch',count:5,evidence:second.key}],messages:[{...answer('Lunch for five. Please provide the recipe.'),mealId:'meal:2026-10-17:lunch'}]})));
  await f.runtime.handle(second);await f.delivery.drain();assert.deepEqual(f.store.events.filter(e=>e.kind==='meal_turn_failure').map(e=>e.reason),[]);
  const meal=recordsOf(f.state(),'meal')[0];assert.equal(meal.headcount,5);assert.equal(meal.dishIds.length,1);assert.equal(recordsOf(f.state(),'outgoing').at(-1)!.mealId,meal.id);
});

test('time boundary is shared between participants, inclusive at two hours and independent of midnight',async t=>{
  const f=await fixture(t),first=f.receive('First');
  f.advance(conversationGapMs-1);const cook=f.receive('Second','cook');
  f.advance(conversationGapMs);const owner=f.receive('Third');
  assert.equal(windowFor(f.store,f.roles,'home:initial',first.key!)!.id,windowFor(f.store,f.roles,'home:initial',owner.key!)!.id);
  f.advance(conversationGapMs+1);const next=f.receive('New window');assert.notEqual(windowFor(f.store,f.roles,'home:initial',next.key!)!.id,windowFor(f.store,f.roles,'home:initial',cook.key!)!.id);
  f.advance(3*60*60*1000+29*60000);const evening=f.receive('Before midnight');f.advance(120000);const morning=f.receive('After midnight','cook');
  assert.equal(windowFor(f.store,f.roles,'home:initial',evening.key!)!.id,windowFor(f.store,f.roles,'home:initial',morning.key!)!.id);
  const windows=conversationWindows(f.store,f.roles,'home:initial');const source=sourceFrom(morning,'After midnight'),ctx=householdContext(f.store,f.roles,f.state(),source);
  assert.equal(ctx.previousSessionSummary!.id,windows.at(-2)!.id);assert.ok(!JSON.stringify(ctx.currentSession).includes('First'));assert.equal(Object.hasOwn(ctx.previousSessionSummary!,'previousSessionSummary'),false);
});

test('more than twenty messages remain in both participants current-session context',async t=>{
  const f=await fixture(t);for(let n=0;n<26;n++){const e=f.receive(`DETAIL_${n}`,n%2?'cook':'owner');f.store.append({kind:'reply_complete',key:e.key});}
  const e=f.receive('What did we decide?');const ctx=householdContext(f.store,f.roles,f.state(),sourceFrom(e,'What did we decide?'));
  assert.ok(JSON.stringify(ctx.currentSession).includes('DETAIL_0'));assert.ok(JSON.stringify(ctx.currentSession).includes('DETAIL_25'));
});

test('owner question reaches cook and a late answer returns once without changing ingredient readiness',async t=>{
  const f=await fixture(t);f.setModel(async()=>result(draft({intent:'relay',messages:[answer('I will ask.'),answer('Kya tamatar hain?','cook','ask_cook','ask whether tomatoes are present')]})));
  await f.runtime.handle(f.receive('Please ask whether tomatoes are present'));await f.delivery.drain();const q=recordsOf(f.state(),'question')[0];assert.ok(q);assert.equal(q.status,'waiting');
  f.advance(conversationGapMs+1);
  f.setModel(async()=>result(draft({answerTo:q.id,messages:[answer('Theek hai.','cook'),answer('The cook says tomatoes are available.','owner','return_answer','Tomatoes are available')]})));
  const e=f.receive('Tomatoes are available','cook');await f.runtime.handle(e);await f.delivery.drain();const sent=f.sends.length;await f.runtime.handle(e);await f.delivery.drain();
  assert.equal(f.sends.length,sent);assert.equal(recordsOf(f.state(),'question')[0].status,'answered');assert.ok(f.sends.some(s=>s[1]==='10000000001'&&s[2].includes('tomatoes are available')));assert.equal(recordsOf(f.state(),'meal').length,0);assert.equal(f.store.events.filter(e=>e.kind==='meal_turn_failure').length,0);
});

test('owner-requested full check assigns the cook and accepts the answer without a second delegation step',async t=>{
  const f=await fixture(t),{session,mealId}=await f.seed();
  f.useSession(session.id,draft({intent:'permission',messages:[answer('I will ask.'),answer('Dal 200 g check kijiye.','cook','ask_ingredients','ask the cook to check')]}));
  await f.runtime.handle(f.receive('continue; ask the cook to check'));await f.delivery.drain();assert.equal((f.state().records[mealId] as Meal).stockChecker,'cook');
  const q=recordsOf(f.state(),'question')[0];f.useSession(session.id,draft({intent:'availability',answerTo:q.id,observations:[{type:'readiness',mealId,state:'ready',shortages:[],evidence:'Everything is available'}],messages:[answer('Theek hai.','cook'),answer('The ingredients are available.','owner','return_answer','Everything is available')]}));
  await f.runtime.handle(f.receive('Everything is available','cook'));await f.delivery.drain();assert.equal((f.state().records[mealId] as Meal).readiness,'ready');assert.equal(f.store.events.filter(e=>e.kind==='meal_turn_failure').length,0);
});

test('late cook completion updates a closed meal and creates the owner return even if omitted by the model',async t=>{
  const f=await fixture(t),{session,mealId}=await f.seed(),ws=f.workspace();ws.put({...ws.get(session.id,'session'),status:'closed'});await f.persist(ws);f.advance(86400000);
  f.useSession(session.id,draft({intent:'completion',observations:[{type:'cooking',mealId,state:'ready',evidence:'Dinner is ready'}],messages:[answer('Shukriya.','cook')]}));
  await f.runtime.handle(f.receive('Dinner is ready','cook'));await f.delivery.drain();assert.equal((f.state().records[mealId] as Meal).cooking,'ready');assert.ok(recordsOf(f.state(),'outgoing').some(o=>(o as SessionOutgoing).action==='report_completion'));assert.equal(f.sends.filter(s=>s[1]==='10000000001').length,0);
  f.advance(86400000+1);const opened=f.receive('Hello again');f.store.append({kind:'reply_complete',key:opened.key});await f.delivery.drain();assert.ok(f.sends.some(s=>s[1]==='10000000001'&&s[2].includes('reports')));assert.equal(f.store.events.filter(e=>e.kind==='meal_turn_failure').length,0);
});

test('owner cannot mark a meal cooked without an actual cook source',async t=>{
  const f=await fixture(t),{session,mealId}=await f.seed();f.useSession(session.id,draft({intent:'completion',observations:[{type:'cooking',mealId,state:'ready',evidence:'Dinner is ready'}]}));await f.runtime.handle(f.receive('Dinner is ready'));assert.equal((f.state().records[mealId] as Meal).cooking,'unknown');assert.ok(f.store.events.some(e=>e.kind==='meal_turn_failure'&&e.reason==='cook_completion_required'));
});

test('repeated unsolicited cooked reports do not create duplicate owner notifications',async t=>{
  const f=await fixture(t),{session,mealId}=await f.seed();
  f.useSession(session.id,draft({intent:'completion',observations:[{type:'cooking',mealId,state:'ready',evidence:'Dinner is ready'}],messages:[answer('Shukriya.','cook'),{...answer('Dinner is ready.','owner','report_completion','Dinner is ready'),mealId}]}));
  await f.runtime.handle(f.receive('Dinner is ready','cook'));await f.delivery.drain();
  await f.runtime.handle(f.receive('Dinner is ready','cook'));await f.delivery.drain();
  assert.equal(f.sends.filter(s=>s[1]==='10000000001').length,1);assert.equal(f.store.events.filter(e=>e.kind==='meal_turn_failure').length,0);
});

test('a session-interpreted yes is not overridden merely because two questions are pending',async t=>{
  const f=await fixture(t);for(const [question,text] of [['tomatoes','Kya tamatar hain?'],['arrival','Aap kab aayenge?']]){
    f.setModel(async()=>result(draft({messages:[answer('I will ask.'),answer(text,'cook','ask_cook',`ask about ${question}`)]})));await f.runtime.handle(f.receive(`Please ask about ${question}`));await f.delivery.drain();
  }
  const qs=recordsOf(f.state(),'question');assert.equal(qs.length,2);
  f.setModel(async()=>result(draft({answerTo:qs[0].id,messages:[answer('Theek hai.','cook'),answer('Tomatoes are present.','owner','return_answer','yes')]})));
  const before=f.sends.length;await f.runtime.handle(f.receive('yes','cook'));await f.delivery.drain();
  assert.equal(recordsOf(f.state(),'question').filter(q=>q.status==='waiting').length,1);assert.equal(f.sends.slice(before).filter(s=>s[1]==='10000000001').length,1);assert.equal(f.store.events.filter(e=>e.kind==='meal_turn_failure').length,0);
});

test('foreground reply does not wait for a slow memory job and a later correction wins',async t=>{
  const f=await fixture(t),ws=f.workspace('Original preference');const saved=ws.apply({type:'memory',topic:'heat',value:'Mild',category:'preference',audience:'shared',basis:'explicit',mealId:null,expiresOn:null,restore:false});await f.persist(ws);
  const e=f.receive('I always prefer mild food');await f.runtime.handle(e);f.advance(conversationGapMs+1);
  let entered!:()=>void,finish!:()=>void;const started=new Promise<void>(r=>entered=r),held=new Promise<void>(r=>finish=r);
  f.setModel(async(r:any)=>{if(r.instructions.startsWith('Consolidate')){entered();await held;return result({summary:'Mild preference discussed.',memories:[{topic:'heat',value:'Mild',sourceKey:e.key,evidence:'always prefer mild food',audience:'shared',category:'preference'}],recipes:[]});}if(r.instructions.startsWith('Verify'))return result({approved:true});return result(draft({intent:'memory',observations:[{type:'update_memory',id:saved.id,value:'Hot',evidence:'I now prefer hot food'}],messages:[answer('Noted—hot food.')]}));});
  const learning=f.runtime.learn();await started;
  try{await Promise.race([f.runtime.handle(f.receive('I now prefer hot food')),new Promise((_,reject)=>setTimeout(()=>reject(Error('foreground waited for background')),1000))]);assert.equal((f.state().records[saved.id] as any).value,'Hot');}finally{finish();}
  await learning;assert.equal((f.state().records[saved.id] as any).value,'Hot');assert.equal(f.store.events.filter(e=>e.kind==='meal_turn_failure').length,0);
});

test('a supplied cook recipe is saved immediately and later consolidation preserves it',async t=>{
  const f=await fixture(t),{session,mealId}=await f.seed(),grant=f.workspace('Cook may supply the recipe');
  grant.put({...grant.get(session.id,'session'),sources:[...session.sources,grant.source.key],permissions:[{action:'cook_recipe',source:grant.source.key,binding:session.ownerBinding,mealId}]});await f.persist(grant);
  f.useSession(session.id,draft({intent:'ingredients',observations:[{type:'dish',id:null,name:'Lentil soup',aliases:[],occasions:['dinner'],ingredients:[{name:'lentils',quantity:'200 g'}],method:'Boil in water.',references:[],yield:2,active:true,complete:true,evidence:'200 g lentils; boil in water'}],messages:[answer('Recipe mil gayi.','cook')]}));
  await f.runtime.handle(f.receive('200 g lentils; boil in water','cook'));const dish=recordsOf(f.state(),'dish')[0];assert.equal(dish.durable,true);
  f.useSession(session.id,draft({intent:'ingredients',observations:[{type:'set_menu',mealId,names:[dish.name],evidence:'Use this recipe for future meals'}],messages:[answer('Noted. I will retain this recipe.')]}));
  const adoption=f.receive('Use this recipe for future meals');await f.runtime.handle(adoption);f.advance(conversationGapMs+1);
  f.setModel(async(r:any)=>r.instructions.startsWith('Consolidate')?result({summary:'The owner adopted the cook recipe.',memories:[],recipes:[{dishId:dish.id,sourceKey:adoption.key,evidence:adoption.key}]}):result({approved:true}));
  await f.runtime.learn();assert.equal((f.state().records[dish.id] as any).durable,true);assert.equal(f.store.events.findLast(e=>e.kind==='conversation_memory_result')?.status,'completed');assert.equal(f.store.events.filter(e=>e.kind==='meal_turn_failure').length,0);
});

async function familiarityExchange(f:Awaited<ReturnType<typeof fixture>>,session:MealSession){
  f.useSession(session.id,draft({intent:'relay',messages:[answer('I will ask the cook.'),answer('Kya aap yeh recipe banana jaanti hain?','cook','ask_cook','ask whether the cook knows this recipe')]}));
  await f.runtime.handle(f.receive('Please ask whether the cook knows this recipe'));await f.delivery.drain();
  const question=recordsOf(f.state(),'question').at(-1)!;
  f.useSession(session.id,draft({intent:'clarify',messages:[{...answer('Kya aapko banana aata hai?','cook'),choices:[{label:'Haan, aata hai',value:'yes'},{label:'Nahi',value:'no'}]}]}));
  await f.runtime.handle(f.receive('How should I make it?','cook'));await f.delivery.drain();
  const followup=recordsOf(f.state(),'outgoing').findLast(o=>o.role==='cook'&&o.choices.length)!;
  const sent=f.store.events.find(e=>e.kind==='coordination_send_result'&&e.key===`${followup.id}:text`)!;
  return {question,followup,followupMessageId:String(sent.messageId)};
}

test('a follow-up button is understood from session context, saves familiarity and returns the answer once',async t=>{
  const f=await fixture(t),{session,mealId}=await f.seed(),x=await familiarityExchange(f,session);
  assert.equal((x.followup as SessionOutgoing).questionId,undefined); // No hard-coded descendant link is required.
  const click=f.receive('','cook',{type:'interactive',context:{id:x.followupMessageId},interactive:{button_reply:{id:x.followup.choices[0].id,title:'Haan, aata hai'}}});let context:any;
  f.setModel(async(r:any)=>{context=JSON.parse(r.input[0].content);return result(draft({intent:'answer',task:{id:session.id,date:null,occasion:null},answerTo:x.question.id,answerSource:click.key,recipe:{ingredientsFinal:true,methodFinal:true},observations:[{type:'recipe_familiarity',taskId:session.id,knows:true,evidence:click.key}],messages:[answer('The cook knows this recipe.','owner','return_answer',click.key),answer('Theek hai, aapko yeh recipe aati hai.','cook')]}));});
  const before=f.calls.length;await f.runtime.handle(click);await f.delivery.drain();
  assert.equal(context.replyContext.selectedOption.value,'yes');assert.equal(context.replyContext.text,x.followup.text);assert.ok(context.currentSession.messages.some((m:any)=>m.text==='How should I make it?'));
  const task=f.state().records[session.id] as MealSession,q=f.state().records[x.question.id] as any;
  assert.equal(task.recipeKnown,true);assert.equal(task.recipeKnowledgeSource,click.key);assert.equal(task.recipeKnowledgeBinding,f.roles.active('cook')!.bindingKey);assert.equal(q.status,'answered');assert.equal(q.answerSource,click.key);assert.equal((f.state().records[mealId] as Meal).readiness,'unknown');assert.equal(f.calls.length-before,2);
  assert.ok(f.sends.some(s=>s[1]==='10000000001'&&s[2]==='The cook knows this recipe.'));const sent=f.sends.length;await f.runtime.handle(click);await f.delivery.drain();assert.equal(f.sends.length,sent);
  const reopened=new Journal(join(f.root,'events.jsonl'));try{assert.deepEqual(stateOf(reopened,'home:initial'),f.state());}finally{reopened.close();}
  assert.equal(f.store.events.filter(e=>e.kind==='meal_turn_failure').length,0);
});

test('the owner can recover an earlier captured cook answer using its actual source',async t=>{
  const f=await fixture(t),{session}=await f.seed(),x=await familiarityExchange(f,session);
  const earlier=f.receive('Yes, I know this recipe','cook');f.store.append({kind:'reply_complete',key:earlier.key});
  const owner=f.receive('What did the cook say?');
  f.useSession(session.id,draft({intent:'answer',answerTo:x.question.id,answerSource:earlier.key,observations:[{type:'recipe_familiarity',taskId:session.id,knows:true,evidence:earlier.key}],messages:[answer('The cook confirmed she knows the recipe.','owner','reply',earlier.key)]}));
  const cookSends=f.sends.filter(s=>s[1]==='10000000002').length;await f.runtime.handle(owner);await f.delivery.drain();
  assert.equal((f.state().records[x.question.id] as any).answerSource,earlier.key);assert.equal((f.state().records[session.id] as MealSession).recipeKnowledgeSource,earlier.key);assert.equal(f.sends.filter(s=>s[1]==='10000000002').length,cookSends);assert.equal(f.store.events.filter(e=>e.kind==='meal_turn_failure').length,0);
});

test('a clear cook report can resolve an unsent request without later asking the answered question',async t=>{
  const f=await fixture(t);f.setModel(async()=>result(draft({messages:[answer('I will ask.'),answer('Kya tamatar hain?','cook','ask_cook','Ask about tomatoes')]})));
  await f.runtime.handle(f.receive('Ask about tomatoes'));const q=recordsOf(f.state(),'question')[0];
  const cook=f.receive('Tomatoes are available','cook');f.setModel(async()=>result(draft({answerTo:q.id,answerSource:cook.key,messages:[answer('Tomatoes are available.','owner','return_answer',cook.key),answer('Shukriya.','cook')]})));
  await f.runtime.handle(cook);await f.delivery.drain();assert.equal((f.state().records[q.id] as any).status,'answered');assert.equal(f.sends.filter(s=>s[1]==='10000000002'&&s[2]==='Kya tamatar hain?').length,0);assert.equal(f.sends.filter(s=>s[1]==='10000000001').length,1);assert.equal(f.store.events.filter(e=>e.kind==='meal_turn_failure').length,0);
});

test('genuine ambiguity stays a model-authored clarification without changing question state',async t=>{
  const f=await fixture(t);for(const item of ['tomatoes','rice']){f.setModel(async()=>result(draft({messages:[answer('I will ask.'),answer(`Kya ${item} hain?`,'cook','ask_cook',`Ask about ${item}`)]})));await f.runtime.handle(f.receive(`Ask about ${item}`));await f.delivery.drain();}
  f.setModel(async()=>result(draft({messages:[answer('Aap tamatar ke liye haan keh rahe hain ya chawal ke liye?','cook')]})));
  const before=f.sends.length;await f.runtime.handle(f.receive('yes','cook'));await f.delivery.drain();assert.equal(recordsOf(f.state(),'question').filter(q=>q.status==='waiting').length,2);assert.equal(f.sends.slice(before).filter(s=>s[1]==='10000000001').length,0);assert.equal(f.store.events.filter(e=>e.kind==='meal_turn_failure').length,0);
});

test('an owner source cannot impersonate the answering cook',async t=>{
  const f=await fixture(t),{session}=await f.seed(),x=await familiarityExchange(f,session),owner=f.receive('Yes, I know this recipe');
  f.useSession(session.id,draft({answerTo:x.question.id,answerSource:owner.key,messages:[answer('The cook knows this recipe.')]}));await f.runtime.handle(owner);
  assert.equal((f.state().records[x.question.id] as any).status,'waiting');assert.ok(f.store.events.some(e=>e.kind==='meal_turn_failure'&&e.reason==='question_answer_source_mismatch'));
});

test('a late follow-up option remains interpretable with its original context',async t=>{
  const f=await fixture(t),{session}=await f.seed(),x=await familiarityExchange(f,session);f.advance(86400000+1);
  const click=f.receive('','cook',{type:'interactive',context:{id:x.followupMessageId},interactive:{button_reply:{id:x.followup.choices[1].id,title:'Nahi'}}});let context:any;
  f.setModel(async(r:any)=>{context=JSON.parse(r.input[0].content);return result(draft({task:{id:session.id,date:null,occasion:null},answerTo:x.question.id,answerSource:click.key,observations:[{type:'recipe_familiarity',taskId:session.id,knows:false,evidence:click.key}],messages:[answer('The cook does not know this recipe.','owner','return_answer',click.key),answer('Theek hai.','cook')]}));});
  await f.runtime.handle(click);assert.equal(context.replyContext.outdated,true);assert.equal(context.replyContext.selectedOption.value,'no');assert.equal((f.state().records[session.id] as MealSession).recipeKnown,false);assert.equal((f.state().records[x.question.id] as any).status,'answered');assert.equal(f.store.events.filter(e=>e.kind==='meal_turn_failure').length,0);
});

test('unsupported recipe familiarity sources and another persons native control are rejected',async t=>{
  const f=await fixture(t),{session}=await f.seed(),x=await familiarityExchange(f,session);
  const calls=f.calls.length;await f.runtime.handle(f.receive('','owner',{type:'interactive',context:{id:x.followupMessageId},interactive:{button_reply:{id:x.followup.choices[0].id,title:'Yes'}}}));
  assert.equal(f.calls.length,calls);assert.equal((f.state().records[x.question.id] as any).status,'waiting');
  const ws=f.workspace('Synthetic forged provenance');ws.put({...ws.get(session.id,'session'),recipeKnown:true,recipeKnowledgeSource:ws.source.key,recipeKnowledgeBinding:f.roles.active('cook')!.bindingKey,sources:[...session.sources,ws.source.key]});
  await assert.rejects(f.persist(ws),/recipe_knowledge_source_mismatch/);
});

test('a supported uncertainty update can replace a previous familiarity claim',async t=>{
  const f=await fixture(t),{session}=await f.seed(),ws=f.workspace();ws.put({...ws.get(session.id,'session'),recipeKnown:true});await f.persist(ws);
  const source=f.receive('I am not sure I know this version','cook');
  f.useSession(session.id,draft({observations:[{type:'recipe_familiarity',taskId:session.id,knows:null,evidence:source.key}],messages:[answer('Kaunsa hissa clear karna hai?','cook')]}));await f.runtime.handle(source);
  const task=f.state().records[session.id] as MealSession;assert.equal(task.recipeKnown,null);assert.equal(task.recipeKnowledgeSource,source.key);assert.equal(f.store.events.filter(e=>e.kind==='meal_turn_failure').length,0);
});

test('owner recovery followed by fresh cook confirmations keeps answered state and responds through both D10 failure shapes',async t=>{
  const f=await fixture(t),{session}=await f.seed(),initial=f.workspace();initial.put({...initial.get(session.id,'session'),methodFinalized:false});await f.persist(initial);
  const x=await familiarityExchange(f,session),earlier=f.receive('I know this recipe','cook');f.store.append({kind:'reply_complete',key:earlier.key});
  f.useSession(session.id,draft({answerTo:x.question.id,answerSource:earlier.key,recipe:{ingredientsFinal:true,methodFinal:false},observations:[{type:'recipe_familiarity',taskId:session.id,knows:true,evidence:earlier.key}],messages:[answer('The cook knows this recipe.')]}));
  await f.runtime.handle(f.receive('What did the cook say?'));await f.delivery.drain();
  const ownerSends=f.sends.filter(s=>s[1]==='10000000001').length;
  for(const malformedReturn of [false,true]){
    const input=f.receive(malformedReturn?'I already answered your question':'I know this recipe','cook');
    const reply='Haan, samajh gayi. Aapko yeh recipe aati hai; maine note kar liya hai.';
    f.setReview(reviewed(malformedReturn?{}:{approved:false,messagesApproved:false,currentReply:'I have sent another notification.',issues:['Owner notification missing.']}));
    f.setModel(async(r:any)=>{
      const packet=JSON.parse(r.input[0].content);
      assert.equal(packet.pendingQuestions.length,0);assert.equal(packet.tasks.find((s:any)=>s.id===session.id).cookKnows,true);
      const outcome=packet.questionOutcomes.find((q:any)=>q.id===x.question.id);assert.equal(outcome.status,'answered');assert.ok(outcome.returnDelivery.some((d:any)=>d.status==='accepted'));
      if(r.text.format.name==='household_recovery'){
        assert.equal(packet.actualOutcome.allProposedActionsOmitted,true);assert.ok(packet.actualOutcome.retainedFacts.some((s:any)=>s.kind==='session'&&s.recipeKnown===true));return result({reply});
      }
      const actions=r.text.format.schema.properties.messages.items.anyOf.flatMap((s:any)=>s.properties.action.enum);assert.ok(!actions.includes('return_answer'));
      assert.deepEqual(r.text.format.schema.properties.answerTo.enum,[null]);
      return result(draft({task:{id:session.id,date:null,occasion:null},answerSource:input.key,recipe:{ingredientsFinal:true,methodFinal:false},observations:[{type:'recipe_familiarity',taskId:session.id,knows:true,evidence:input.key}],messages:[answer('Unreviewed wording','cook'),...(malformedReturn?[answer('Notify again','owner','return_answer',input.key)]:[])]}));
    });
    const calls=f.calls.length;await f.runtime.handle(input);await f.delivery.drain();assert.equal(f.calls.length-calls,3);
    assert.equal(f.sends.at(-1)[2],reply);assert.equal(f.sends.filter(s=>s[1]==='10000000001').length,ownerSends);
    assert.equal(recordsOf(f.state(),'question').find(q=>q.id===x.question.id)!.status,'answered');assert.equal((f.state().records[session.id] as MealSession).recipeKnowledgeSource,input.key);
    assert.equal((f.state().records[session.id] as MealSession).methodFinalized,false);
  }
  assert.deepEqual(f.store.events.filter(e=>e.kind==='meal_turn_failure').map(e=>e.reason),['request_needs_clarification','answer_requires_question']);
});

test('a separately approved recovery reply preserves facts without replaying a rejected contact or calling another model',async t=>{
  const f=await fixture(t),{session,mealId}=await f.seed(),input=f.receive('All ingredients are available');
  const reply='I’ve noted that the ingredients are available. I haven’t asked the cook to start.';
  f.useSession(session.id,draft({observations:[{type:'readiness',mealId,state:'ready',shortages:[],evidence:input.key}],messages:[answer('I told the cook to start.'),answer('Start now','cook','start_cooking',input.key)]}));
  f.setReview(reviewed({currentReply:'I told the cook to start.',recoveryReply:reply}));
  await f.runtime.handle(input);await f.delivery.drain();assert.equal(f.calls.length,2);assert.equal(f.sends.length,1);assert.equal(f.sends[0][2],reply);assert.doesNotMatch(f.sends[0][2],/message to the other person/);
  assert.equal((f.state().records[mealId] as Meal).readiness,'ready');assert.equal((f.state().records[mealId] as Meal).cooking,'unknown');
  assert.equal(f.store.events.findLast(e=>e.kind==='reply_complete')?.replyBasis,'reviewed');
});

test('message rejection can use independently approved recovery wording alongside a new fact',async t=>{
  const f=await fixture(t),{session}=await f.seed(),input=f.receive('I know this recipe','cook');
  f.useSession(session.id,draft({observations:[{type:'recipe_familiarity',taskId:session.id,knows:true,evidence:input.key}],messages:[answer('Candidate','cook')]}));
  f.setReview(reviewed({approved:false,messagesApproved:false,currentReply:'Unapproved ordinary wording',recoveryReply:'Haan, aapki baat note kar li hai.'}));
  await f.runtime.handle(input);await f.delivery.drain();assert.equal(f.calls.length,2);assert.equal(f.sends.at(-1)[2],'Haan, aapki baat note kar li hai.');assert.equal((f.state().records[session.id] as MealSession).recipeKnown,true);assert.equal(f.store.events.filter(e=>e.kind==='meal_turn_failure').length,0);
});

test('uncertain model and expired deadline queue one holding reply and do not retry inline or replay the input',async t=>{
  for(const mode of ['uncertain','deadline'])await t.test(mode,async t=>{
    const f=await fixture(t);if(mode==='deadline')f.runtime.deadlineMs=5;
    f.setModel(async()=>{if(mode==='deadline'){await new Promise(r=>setTimeout(r,25));return result(draft());}return {status:'unknown',text:'',output:[],durationMs:1};});
    const input=f.receive('A kitchen question');await f.runtime.handle(input);await f.delivery.drain();const calls=f.calls.length;assert.ok(calls<=1);assert.equal(f.sends.length,1);assert.equal(f.sends[0][2],holdingText.en);assert.equal(deferredTurns(f.store).length,1);assert.equal(deferredTurns(f.store)[0].status,'queued');
    await f.runtime.handle(input);await f.delivery.drain();assert.equal(f.calls.length,calls);assert.equal(f.sends.length,1);
  });
});

test('exhausted foreground allowance reports retained progress without an extra recovery call',async t=>{
  const f=await fixture(t),{session}=await f.seed(),x=await familiarityExchange(f,session),input=f.receive('I know the recipe','cook');let drafts=0;
  f.setModel(async()=>result(draft({task:{id:session.id,date:null,occasion:null},answerTo:x.question.id,answerSource:input.key,observations:[{type:'recipe_familiarity',taskId:session.id,knows:true,evidence:input.key}],messages:[answer('Noted','cook'),...(drafts++?[answer('The cook knows it','owner','return_answer',input.key)]:[])]})));
  f.setReview(reviewed({approved:false,messagesApproved:false,currentReply:'Ordinary candidate',issues:['Message needs revision.']}));
  const count=f.calls.length;await f.runtime.handle(input);await f.delivery.drain();assert.equal(f.calls.length-count,3);assert.equal((f.state().records[session.id] as MealSession).recipeKnown,true);assert.match(f.sends.at(-1)[2],/note kar li hai/);assert.doesNotMatch(f.sends.at(-1)[2],/dobara/);assert.equal(recordsOf(f.state(),'question').find(q=>q.id===x.question.id)!.status,'waiting');
});

test('a newer input during contextual recovery suppresses the stale reply and its staged facts',async t=>{
  const f=await fixture(t),{session}=await f.seed(),input=f.receive('I know the recipe','cook');
  f.setReview(reviewed({approved:false,messagesApproved:false}));
  f.setModel(async(r:any)=>{if(r.text.format.name==='household_recovery'){f.receive('Actually I do not know this version','cook');return result({reply:'Old acknowledgement'});}return result(draft({task:{id:session.id,date:null,occasion:null},observations:[{type:'recipe_familiarity',taskId:session.id,knows:true,evidence:input.key}],messages:[answer('Candidate','cook')]}));});
  await f.runtime.handle(input);assert.equal(recordsOf(f.state(),'outgoing').length,0);assert.equal((f.state().records[session.id] as MealSession).recipeKnown,null);
});

test('post-commit bookkeeping failure does not create a contradictory recovery or duplicate reply',async t=>{
  const f=await fixture(t),input=f.receive('A kitchen greeting');f.setModel(async()=>result(draft({messages:[answer('What would you like to plan?')]})));
  const append=f.store.append.bind(f.store);let fail=true;
  f.store.append=((row:any)=>{if(row.kind==='reply_complete'&&row.key===input.key&&fail){fail=false;throw Error('bookkeeping_fixture');}return append(row);}) as typeof f.store.append;
  await f.runtime.handle(input);await f.delivery.drain();assert.equal(f.sends.length,1);assert.equal(f.sends[0][2],'What would you like to plan?');assert.equal(f.calls.length,1);assert.equal(f.store.events.filter(e=>e.kind==='meal_turn_failure').length,0);
});

test('invalid recovery output cannot leak a backend code or execute a rejected action',async t=>{
  const f=await fixture(t),{session,mealId}=await f.seed(),input=f.receive('All ingredients are available');
  f.setModel(async(r:any)=>r.text.format.name==='household_recovery'?result({reply:'owner_permission_required'}):result(draft({task:{id:session.id,date:null,occasion:null},observations:[{type:'readiness',mealId,state:'ready',shortages:[],evidence:input.key}],messages:[answer('Sent'),answer('Start','cook','start_cooking',input.key)]})));
  await f.runtime.handle(input);await f.delivery.drain();assert.equal(f.sends.length,1);assert.match(f.sends[0][2],/saved your update/);assert.doesNotMatch(f.sends[0][2],/owner_permission_required|Sent/);assert.equal((f.state().records[mealId] as Meal).cooking,'unknown');
});

test('complete two-way relay flow returns owner choices and cook blockers without extra inform prompts or recipe grants',async t=>{
  const f=await fixture(t),{session,mealId}=await f.seed();
  const send=async(text:string,role:string,body:any)=>{const e=f.receive(text,role);f.useSession(session.id,draft(body(e)));const before=f.calls.length;await f.runtime.handle(e);await f.delivery.drain();assert.ok(f.calls.length-before<=2);return e;};
  await send('Ask cook to make the side dish','owner',(e:any)=>({messages:[answer('I will ask.'),answer('Kya aap side dish bana sakti hain?','cook','ask_cook',e.key)]}));
  let q=recordsOf(f.state(),'question').at(-1)!;
  await send('Yes I can make it','cook',(e:any)=>({answerTo:q.id,answerSource:e.key,messages:[answer('The cook can make it.','owner','return_answer',e.key),answer('Theek hai.','cook')]}));
  assert.equal(f.sends.filter(s=>s[1]==='10000000001').at(-1)[2],'The cook can make it.');
  await send('Onion is unavailable; what should I use?','cook',(e:any)=>({messages:[answer('I will ask the owner.','cook'),{...answer('Cook reports no onion. What should she use?','owner','ask_owner_menu',e.key),choices:[{label:'Without onion',value:'without_onion'},{label:'Substitute',value:'substitute'}]}]}));
  q=recordsOf(f.state(),'question').at(-1)!;assert.equal(q.requesterRole,'cook');
  const out=f.state().records[q.outgoingId] as any,sent=f.store.events.find(e=>e.kind==='coordination_send_result'&&e.key===`${out.id}:text`)!;
  const click=f.receive('','owner',{type:'interactive',context:{id:sent.messageId},interactive:{button_reply:{id:out.choices[0].id,title:'Without onion'}}});
  f.useSession(session.id,draft({answerTo:q.id,answerSource:click.key,messages:[answer('Bina onion ke banaiye.','cook','return_answer',click.key),answer('I’m passing your decision to the cook.')]}));
  await f.runtime.handle(click);await f.delivery.drain();assert.equal(f.sends.filter(s=>s[1]==='10000000002').at(-1)[2],'Bina onion ke banaiye.');
  await send('The side dish is ready','cook',(e:any)=>({observations:[{type:'cooking',mealId,state:'ready',evidence:e.key}],messages:[answer('The side dish is ready.','owner','report_completion',e.key),answer('Shukriya.','cook')]}));
  await send('Inform cook that noodles replace rice','owner',(e:any)=>({intent:'relay',messages:[answer('Noodles rice ki jagah banane hain.','cook','inform',e.key),answer('I’m passing that on.')]}));
  assert.ok((f.state().records[session.id] as MealSession).permissions.every(p=>p.action==='inform'));
  await send('Noodles are missing, ask owner what to do','cook',(e:any)=>({messages:[answer('Cook reports no noodles. What should she do?','owner','ask_owner_menu',e.key),answer('Owner se poochh rahi hoon.','cook')]}));
  q=recordsOf(f.state(),'question').at(-1)!;
  await send('I will order them; tell cook to receive the order','owner',(e:any)=>({answerTo:q.id,answerSource:e.key,messages:[answer('Owner order kar rahe hain, receive kar lijiye.','cook','return_answer',e.key),answer('I’m telling the cook.')]}));
  assert.equal(recordsOf(f.state(),'question').filter(q=>q.status==='waiting').length,0);assert.equal(f.store.events.filter(e=>e.kind==='meal_turn_failure').length,0);
  assert.ok(f.sends.some(s=>s[1]==='10000000001'&&s[2].includes('no noodles')));
  f.advance(conversationGapMs+1);const later=f.receive('A later meal question');
  const context=householdContext(f.store,f.roles,f.state(),sourceFrom(later,'A later meal question'));
  assert.ok(context.previousSessionSummary?.questions.some(q=>q.requesterRole==='cook'&&q.returnDelivery.some(p=>p.status==='accepted')));
});

test('an explicit legacy recipe relay derives its grant once while an invalid completion category is repaired before deduplication',async t=>{
  const f=await fixture(t),{session,mealId}=await f.seed(),e=f.receive('Tell cook to omit onion');
  f.useSession(session.id,draft({intent:'relay',messages:[answer('I’m telling the cook.'),answer('Onion mat daaliye.','cook','relay_recipe',e.key)]}));await f.runtime.handle(e);await f.delivery.drain();
  assert.ok((f.state().records[session.id] as MealSession).permissions.some(p=>p.action==='relay_recipe'));assert.ok(f.sends.some(s=>s[1]==='10000000002'));
  const ready=f.receive('Ready','cook');f.useSession(session.id,draft({observations:[{type:'cooking',mealId,state:'ready',evidence:ready.key}],messages:[answer('Ready.','owner','report_completion',ready.key),answer('Theek hai.','cook')]}));await f.runtime.handle(ready);await f.delivery.drain();
  const missing=f.receive('Rice is missing for the next dish','cook');let count=0;
  f.setModel(async()=>result(draft({task:{id:session.id,date:null,occasion:null},messages:[answer('Rice is unavailable.','owner',count++?'inform':'report_completion',missing.key),answer('Owner ko bata rahi hoon.','cook')]})));
  await f.runtime.handle(missing);await f.delivery.drain();assert.equal(count,2);assert.ok(f.sends.some(s=>s[1]==='10000000001'&&s[2]==='Rice is unavailable.'));assert.equal(f.store.events.filter(e=>e.kind==='meal_turn_failure').length,0);
});

test('deferred review resumes the saved interpretation and sends once without another human prompt',async t=>{
  const f=await fixture(t),{session}=await f.seed(),e=f.receive('Tell cook the order arrives in five minutes');let drafts=0,reviews=0;
  f.setModel(async()=>{drafts++;return result(draft({task:{id:session.id,date:null,occasion:null},messages:[answer('Order paanch minute mein aayega.','cook','inform',e.key),answer('I’m telling the cook.')]}));});
  f.setReview(async()=>++reviews===1?{status:'unknown',text:'',output:[],durationMs:1}:result(reviewed()));
  await f.runtime.handle(e);await f.delivery.drain();assert.equal(f.sends[0][2],holdingText.en);const job=deferredTurns(f.store)[0];assert.equal(job.status,'queued');assert.equal(f.runtime.deadlineMs,30000);
  await Promise.all([f.runtime.tick(),f.runtime.continuations.tick()]);await f.delivery.drain();assert.equal(drafts,1);assert.equal(reviews,2);assert.equal(deferredRequests(f.store,job.id),1);assert.equal(deferredTurns(f.store)[0].status,'completed');assert.equal(f.sends.filter(s=>s[1]==='10000000002').length,1);
  await f.runtime.tick();await f.runtime.handle(e);await f.delivery.drain();assert.equal(f.sends.length,3);assert.equal(drafts,1);
});

test('two background attempts share the original minute and at most three physical requests',async t=>{
  const f=await fixture(t),{session}=await f.seed(),e=f.receive('Tell cook to receive the delivery');let drafts=0,reviews=0;
  f.setModel(async(r:any)=>{if(++drafts===1)return {status:'unknown',text:'',output:[],durationMs:1};assert.equal(r.maxHttpAttempts,1);return result(draft({task:{id:session.id,date:null,occasion:null},messages:[answer('Delivery receive kar lijiye.','cook','inform',e.key),answer('I’m telling the cook.')]}));});
  f.setReview(async(r:any)=>{assert.equal(r.maxHttpAttempts,1);return ++reviews===1?{status:'unknown',text:'',output:[],durationMs:1}:result(reviewed());});
  await f.runtime.handle(e);await f.delivery.drain();const original=deferredTurns(f.store)[0];
  await f.runtime.tick();assert.equal(deferredTurns(f.store)[0].attempts,1);assert.equal(deferredRequests(f.store,original.id),2);
  f.advance(20000);await f.runtime.tick();await f.delivery.drain();const done=deferredTurns(f.store)[0];assert.equal(done.status,'completed');assert.equal(done.attempts,2);assert.equal(done.expiresAt,original.expiresAt);assert.equal(deferredRequests(f.store,done.id),3);assert.equal(drafts,2);assert.equal(f.sends.filter(s=>s[1]==='10000000002').length,1);
});

test('exhausted or expired continuation gives one localized apology without restarting or repeating holding messages',async t=>{
  for(const expires of [false,true])await t.test(expires?'expiry':'attempts',async t=>{
    const f=await fixture(t);f.setModel(async()=>({status:'unknown',text:'',output:[],durationMs:1}));await f.runtime.handle(f.receive('A kitchen request','cook'));await f.delivery.drain();const job=deferredTurns(f.store)[0];
    if(expires)f.advance(60001);else{await f.runtime.tick();await f.runtime.tick();}
    await f.runtime.tick();await f.delivery.drain();const calls=f.calls.length;assert.equal(deferredTurns(f.store)[0].status,'failed');assert.equal(f.sends.length,2);assert.equal(f.sends[0][2],holdingText.hinglish);assert.equal(f.sends[1][2],finalFailureText.hinglish);assert.ok(deferredRequests(f.store,job.id)<=2);
    await f.runtime.tick();await f.delivery.drain();assert.equal(f.calls.length,calls);assert.equal(f.sends.length,2);
  });
});

test('new messages run during background inference; only explicit corrections supersede the pending task',async t=>{
  for(const replace of [false,true])await t.test(replace?'correction':'unrelated',async t=>{
    const f=await fixture(t),{session}=await f.seed(),original=f.receive('Tell cook about the delivery');let reviews=0,release!:()=>void,started!:()=>void;
    const waiting=new Promise<void>(r=>release=r),ready=new Promise<void>(r=>started=r);
    f.setModel(async(r:any)=>{const p=JSON.parse(r.input[0].content);return result(p.incoming.source===original.key?draft({task:{id:session.id,date:null,occasion:null},messages:[answer('Delivery aa rahi hai.','cook','inform',original.key),answer('I’m telling the cook.')]}):draft({scope:replace?'meal':'small_talk',supersedes:replace?p.pendingContinuations.map((j:any)=>j.id):[],messages:[answer(replace?'I will use your newer instruction.':'Hello!')]}));});
    f.setReview(async(r:any)=>{if(JSON.parse(r.input[0].content).incoming.source!==original.key)return result(reviewed());if(++reviews===1)return {status:'unknown',text:'',output:[],durationMs:1};started();await waiting;return result(reviewed());});
    await f.runtime.handle(original);await f.delivery.drain();const running=f.runtime.tick();await ready;
    try{await Promise.race([f.runtime.handle(f.receive(replace?'Do not send my previous request':'Hello')),new Promise((_,reject)=>setTimeout(()=>reject(Error('foreground blocked')),1000))]);}finally{release();}
    await running;await f.delivery.drain();assert.equal(deferredTurns(f.store)[0].status,replace?'superseded':'completed');assert.equal(f.sends.filter(s=>s[1]==='10000000002').length,replace?0:1);
  });
});

test('restart preserves deferred claims and does not refill the provider request budget',async t=>{
  const f=await fixture(t);f.setModel(async()=>({status:'unknown',text:'',output:[],durationMs:1}));await f.runtime.handle(f.receive('A kitchen question'));await f.delivery.drain();const job=deferredTurns(f.store)[0];
  await f.store.append({kind:'household_continuation_state',key:`${job.id}:attempt:1`,householdId:job.home,jobId:job.id,status:'running',attempts:1});
  await f.store.append({kind:'household_continuation_request',key:`${job.id}:request:1`,householdId:job.home,jobId:job.id});
  const reopened=new Journal(join(f.root,'events.jsonl'));try{
    const roles=new ParticipantRoles(reopened,()=>config,()=>f.roles.now());let calls=0;const runtime=new MealRuntime(reopened,roles,()=>azure,f.runtime.voice,{householdLed:true,model:async(_c,r)=>{calls++;return result(r.text?.format?.name==='household_review'?reviewed():draft({messages:[answer('What would you like to plan?')]}));}});runtime.debounceMs=0;
    await runtime.tick();assert.equal(deferredTurns(reopened)[0].attempts,2);assert.equal(deferredTurns(reopened)[0].status,'completed');assert.ok(calls<=2);assert.ok(deferredRequests(reopened,job.id)<=3);
  }finally{reopened.close();}
});

test('background transport enforces one physical request and never sends its local limit to Azure',async()=>{
  let requests=0;
  const response=await callAgent(azure,{model:azure.deployment,instructions:'Synthetic',input:[],max_output_tokens:50,reasoning:{effort:'low'},store:false,maxHttpAttempts:1},async(_url,options)=>{
    requests++;assert.ok(!String(options?.body).includes('maxHttpAttempts'));return new Response('{}',{status:503});
  });assert.equal(requests,1);assert.equal(response.httpAttempts,1);assert.equal(response.status,'unknown');
});

test('a deferred native choice is reserved once, resumes its own choice and suppresses an obsolete unsent holding message',async t=>{
  const f=await fixture(t),{session}=await f.seed(),x=await familiarityExchange(f,session);
  const raw={type:'interactive',context:{id:x.followupMessageId},interactive:{button_reply:{id:x.followup.choices[0].id,title:'Yes'}}};
  const input=f.receive('','cook',raw);let reviews=0;
  f.useSession(session.id,draft({answerTo:x.question.id,answerSource:input.key,messages:[answer('The cook knows it.','owner','return_answer',input.key),answer('Theek hai.','cook')]}));
  f.setReview(async()=>++reviews===1?{status:'unknown',text:'',output:[],durationMs:1}:result(reviewed()));
  await f.runtime.handle(input);await f.runtime.tick();await f.delivery.drain();assert.equal(deferredTurns(f.store)[0].status,'completed');assert.equal(f.sends.filter(s=>s[2]===holdingText.hinglish).length,0);
  const calls=f.calls.length;await f.runtime.handle(f.receive('','cook',raw));assert.equal(f.calls.length,calls);assert.equal(f.store.events.findLast(e=>e.kind==='meal_turn_failure')?.reason,'choice_no_longer_current');
});

test('revoking contact also blocks an unsent inform authorized directly from the owner request',async t=>{
  const f=await fixture(t),{session}=await f.seed(),e=f.receive('Inform cook of the meal change');
  f.useSession(session.id,draft({messages:[answer('I will inform the cook.'),answer('Meal badal gaya hai.','cook','inform',e.key)]}));await f.runtime.handle(e);
  const pause=f.receive('Do not contact the cook');f.useSession(session.id,draft({permissions:[{action:'pause_contact',evidence:pause.key}],messages:[answer('I won’t contact the cook.')]}));await f.runtime.handle(pause);await f.delivery.drain();assert.equal(f.sends.filter(s=>s[1]==='10000000002').length,0);
});

test('a completed continuation never retries an uncertain WhatsApp send',async t=>{
  const f=await fixture(t),{session}=await f.seed(),e=f.receive('Tell cook to receive the order');let reviews=0,attempts=0;
  f.useSession(session.id,draft({messages:[answer('I will inform the cook.'),answer('Order receive kar lijiye.','cook','inform',e.key)]}));f.setReview(async()=>++reviews===1?{status:'unknown',text:'',output:[],durationMs:1}:result(reviewed()));
  await f.runtime.handle(e);await f.delivery.drain();await f.runtime.tick();
  const original=f.delivery.adapters.text;f.delivery.adapters.text=async(...args)=>{if(args[1]==='10000000002'){attempts++;return {status:'unknown',reason:'network_error'};}return original(...args);};
  await f.delivery.drain();await f.runtime.tick();await f.delivery.drain();assert.equal(attempts,1);assert.equal(deferredTurns(f.store)[0].status,'completed');assert.equal(reviews,2);
});

test('a correction that also defers holds the older result until the correction resolves',async t=>{
  const f=await fixture(t),{session}=await f.seed(),original=f.receive('Tell cook the old instruction');let release!:()=>void,started!:()=>void;
  const waiting=new Promise<void>(r=>release=r),ready=new Promise<void>(r=>started=r),reviews=new Map<string,number>();
  f.setModel(async(r:any)=>{const p=JSON.parse(r.input[0].content);return result(p.incoming.source===original.key?draft({task:{id:session.id,date:null,occasion:null},messages:[answer('Old instruction.','cook','inform',original.key),answer('I will pass it on.')]}):draft({supersedes:p.pendingContinuations.map((j:any)=>j.id),messages:[answer('I will not send the previous instruction.')]}));});
  f.setReview(async(r:any)=>{const key=JSON.parse(r.input[0].content).incoming.source,n=(reviews.get(key)||0)+1;reviews.set(key,n);if(n===1)return {status:'unknown',text:'',output:[],durationMs:1};if(key===original.key){started();await waiting;}return result(reviewed());});
  await f.runtime.handle(original);await f.delivery.drain();const running=f.runtime.tick();await ready;
  try{await f.runtime.handle(f.receive('Do not send the previous instruction'));}finally{release();}
  await running;await f.delivery.drain();assert.equal(f.sends.filter(s=>s[1]==='10000000002').length,0);assert.equal(deferredTurns(f.store).length,2);
  await f.runtime.tick();await f.delivery.drain();assert.deepEqual(deferredTurns(f.store).map(j=>j.status),['superseded','completed']);assert.equal(f.sends.filter(s=>s[1]==='10000000002').length,0);
});

test('a forgotten deferred source is suppressed before any retry',async t=>{
  const f=await fixture(t);f.setModel(async()=>({status:'unknown',text:'',output:[],durationMs:1}));await f.runtime.handle(f.receive('A private food preference'));await f.delivery.drain();const job=deferredTurns(f.store)[0],ws=f.workspace('Forget the earlier preference');
  ws.put({id:'memory:forgotten',kind:'memory',version:0,source:'',updatedAt:'',topic:'preference',value:'',category:'preference',audience:'self',binding:job.binding,basis:'explicit',mealId:null,expiresOn:null,status:'forgotten',support:[job.sourceKey]});await f.persist(ws);
  const calls=f.calls.length;await f.runtime.tick();assert.equal(deferredTurns(f.store)[0].status,'superseded');assert.equal(f.calls.length,calls);
});

const recipeObservation=(name:string,evidence:string,id:string|null=null)=>({type:'dish',id,name,aliases:[],occasions:['lunch'],ingredients:[{name,quantity:'200 g'},{name:'salt',quantity:'to taste'}],method:`Cook ${name} using the supplied ingredients.`,references:[],yield:2,active:true,complete:true,evidence});


test('D12 malformed ID and complete-recipe outputs are repaired before review without asking the owner to confirm again',async t=>{
  for(const problem of ['aliases','complete_without_ingredients','missing_selection','save_and_contact'])await t.test(problem,async t=>{
    const f=await fixture(t),input=f.receive('Save rice, greens and lentil stew for lunch today');let calls=0;
    const menu={type:'set_menu',mealId:null,names:['Rice','Greens','Lentil stew'],evidence:input.key};
    f.setModel(async(r:any)=>{calls++;if(calls===1){
      const operations=problem==='aliases'?[{type:'select_dish',mealId:'meal:2026-10-17:lunch',dishIds:['new_dish:rice','new_dish:greens'],evidence:input.key}]:problem==='complete_without_ingredients'?[{...recipeObservation('Rice',input.key!),ingredients:[]}]:problem==='missing_selection'?[{...recipeObservation('Rice',input.key!),ingredients:[],method:'',complete:false}]:[menu];
      return result(draft({intent:'plan',task:{id:null,date:'2026-10-17',occasion:'lunch'},observations:operations,messages:[answer('Saved.'),...(problem==='save_and_contact'?[answer('Start lunch.','cook','inform',input.key)]:[])]}));
    }assert.ok(JSON.parse(r.input[0].content).feedback.issue);return result(draft({intent:'plan',task:{id:null,date:'2026-10-17',occasion:'lunch'},observations:[menu],messages:[answer('Saved the menu. Which recipe source should I use?')]}));});
    await f.runtime.handle(input);await f.delivery.drain();assert.equal(calls,2);assert.equal(f.calls.length,2);assert.equal(recordsOf(f.state(),'meal')[0].dishIds.length,3);assert.equal(f.sends.length,1);assert.equal(f.sends[0][1],'10000000001');assert.equal(f.store.events.filter(e=>e.kind==='meal_turn_failure').length,0);
  });
});

test('menu identity is atomic, alias-aware and scoped; existing recipes and retired records are preserved',async t=>{
  const f=await fixture(t),{session,mealId}=await f.seed(),ws=f.workspace('Saved recipes');
  const rice=ws.apply({...recipeObservation('Rice',ws.source.key),aliases:['Steamed rice']});const retired=ws.apply(recipeObservation('Retired curry',ws.source.key));ws.apply({type:'retire_dish',id:retired.id});await f.persist(ws);
  const select=f.workspace('Rice and a new side');select.apply({type:'set_menu',mealId,taskId:session.id,names:['Rice','Steamed rice','New side']});await f.persist(select);
  const menu=f.state().records[mealId] as Meal;assert.equal(menu.dishIds.length,2);assert.equal(menu.dishIds[0],rice.id);assert.deepEqual(f.state().records[rice.id],ws.state.records[rice.id]);
  const repeat=f.workspace('Same menu');repeat.apply({type:'set_menu',mealId,taskId:session.id,names:['Rice','New side']});assert.equal(repeat.changed.size,0);
  const bad=f.workspace('Invalid menu');const before=structuredClone(bad.state);assert.throws(()=>bad.apply({type:'set_menu',mealId,taskId:session.id,names:['Another new side','Retired curry']}),/retired_dish/);assert.deepEqual(bad.state,before);assert.equal(bad.changed.size,0);
  const cook=f.receive('Replace menu','cook'),foreign=new MealWorkspace(f.state(),sourceFrom(cook,'Replace menu'));assert.throws(()=>foreign.apply({type:'set_menu',mealId,taskId:session.id,names:['Other dish']}),/owner_authority/);
});

type HouseholdFixture=Awaited<ReturnType<typeof fixture>>;
function ownerTap(f:HouseholdFixture,value:string){
  const out=recordsOf(f.state(),'outgoing').findLast(o=>o.role==='owner'&&o.choices.some(c=>c.value===value))!;
  assert.ok(out,`No offered control for ${value}`);
  const choice=out.choices.find(c=>c.value===value)!,sent=f.store.events.find(e=>e.kind==='coordination_send_result'&&e.key===`${out.id}:text`&&e.status==='accepted');assert.ok(sent);
  return f.receive('','owner',{type:'interactive',context:{id:sent.messageId},interactive:{button_reply:{id:choice.id,title:choice.label}}});
}
async function guidedMeal(f:HouseholdFixture,names:string[],items:{name:string;quantity:string}[],stock:'ready'|'missing'='ready'){
  const input=f.receive('Dinner today with this complete ingredient list; stock has been checked.');
  f.setModel(async()=>result(draft({intent:'ingredients',task:{id:null,date:'2026-10-17',occasion:'dinner'},observations:[
    {type:'set_menu',mealId:null,names,evidence:input.key},{type:'ingredient_list',mealId:null,items,complete:true,evidence:input.key},
    {type:'readiness',mealId:'meal:2026-10-17:dinner',state:stock,shortages:stock==='missing'?[items[0].name]:[],evidence:input.key}
  ],messages:[answer('Noted.')]})));
  await f.runtime.handle(input);await f.delivery.drain();const task=recordsOf(f.state(),'session').at(-1)!;
  return {taskId:task.id,mealId:task.mealIds[0]};
}





test('recipe choices and ingredient confirmations retain source and immutable variants across restart',async t=>{
  const f=await fixture(t),{taskId,mealId}=await guidedMeal(f,['Soup'],[{name:'lentils',quantity:'200 g'}]),method=f.receive('Simmer 200 g lentils until tender.');
  f.useSession(taskId,draft({intent:'ingredients',observations:[{...recipeObservation('Soup',method.key!),ingredients:[{name:'lentils',quantity:'200 g'}],method:'Simmer until tender.'}],messages:[answer('Noted.')]}));await f.runtime.handle(method);await f.delivery.drain();
  const state=f.state(),task=state.records[taskId] as MealSession,dish=state.records[(state.records[mealId] as Meal).dishIds[0]] as Dish;
  assert.ok(dish.variantOf);assert.equal(task.recipeChoices?.[0].source,method.key);assert.equal(isMealSession({...task,recipeChoices:[{...task.recipeChoices![0],binding:task.cookBinding}]}),false);
  const bad=f.workspace('Synthetic forged recipe edit');bad.put({...dish,method:'Overwrite the old recipe.'});await assert.rejects(f.persist(bad),/immutable/);
  const missing=f.workspace('Synthetic unrelated recipe reference');missing.put({...task,recipeChoices:[{...task.recipeChoices![0],dishId:'dish:absent'}]});await assert.rejects(f.persist(missing),/invalid_meal_session/);
  const reopened=new Journal(join(f.root,'events.jsonl'));try{assert.deepEqual(stateOf(reopened,'home:initial'),state);assert.equal(flowBasis(state,task),flowBasis(stateOf(reopened,'home:initial'),task));assert.equal(recipeDeliveryBasis(state,task),recipeDeliveryBasis(stateOf(reopened,'home:initial'),task));}finally{reopened.close();}
});



test('an explicit standalone new recipe saves another line without overwriting its earlier method',async t=>{
  const f=await fixture(t),catalog=f.workspace('Original soup method');const original=catalog.apply(recipeObservation('Soup',catalog.source.key)) as Dish;await f.persist(catalog);
  const changed=f.receive('Save a new soup recipe using the same amounts; steam instead of boiling.');
  f.setModel(async()=>result(draft({intent:'memory',observations:[{...recipeObservation('Soup',changed.key!,original.id),method:'Steam until soft.'}],messages:[answer('Saved the new recipe separately.')]})));
  await f.runtime.handle(changed);await f.delivery.drain();assert.deepEqual(f.store.events.filter(e=>e.kind==='meal_turn_failure').map(e=>e.reason),[]);assert.deepEqual(f.state().records[original.id],original);
  const variant=recordsOf(f.state(),'dish').find(d=>d.variantOf===original.id)!;assert.equal(variant.method,'Steam until soft.');assert.equal(variant.recipeNumber,2);assert.equal(savedRecipes(f.state(),original).length,2);
});




const flowObservation=(step:string,action:string,resumeWhen:string|null,evidence:string,note='Owner-directed task navigation')=>({type:'flow_control',step,action,resumeWhen,evidence,note});





test('flow controls are owner-bound, survive restart, and cannot waive cooking prerequisites',async t=>{
  const f=await fixture(t),{taskId,mealId}=await guidedMeal(f,['Soup'],[{name:'lentils',quantity:'200 g'}],'missing');
  const pause=f.receive('Pause the recipe until the ingredients arrive.');f.useSession(taskId,draft({intent:'plan',observations:[flowObservation('recipe','pause','ingredients_available',pause.key!)],messages:[answer('We can return when the ingredients are available.')]}));await f.runtime.handle(pause);await f.delivery.drain();
  const task=f.state().records[taskId] as MealSession,saved=structuredClone(f.state());assert.equal(isMealSession(task),true);assert.equal(isMealSession({...task,flowControls:[{...task.flowControls![0],binding:task.cookBinding}]}),false);
  const reopened=new Journal(join(f.root,'events.jsonl'));try{assert.deepEqual(stateOf(reopened,'home:initial'),saved);assert.equal(flowHeld(stateOf(reopened,'home:initial').records[taskId] as MealSession),true);}finally{reopened.close();}
  const cook=f.receive('Resume it.','cook');f.useSession(taskId,draft({observations:[flowObservation('recipe','resume',null,cook.key!)],messages:[answer('Resumed.','cook')]}));await f.runtime.handle(cook);assert.equal(flowHeld(f.state().records[taskId] as MealSession),true);
  const fake=f.workspace('Bad control provenance');fake.put({...task,flowControls:[{...task.flowControls![0],source:cook.key!}],sources:[...task.sources,cook.key!]});await assert.rejects(f.persist(fake),/flow_control_source_mismatch/);
  const order=f.receive('The order is placed.');f.useSession(taskId,draft({intent:'plan',observations:[{type:'procurement',mealId,state:'ordered',evidence:order.key}],messages:[answer('Ordered; the ingredients are still on their way.')]}));await f.runtime.handle(order);assert.equal(flowHeld(f.state().records[taskId] as MealSession),true);
  const resume=f.receive('Let us do the recipe now anyway.');f.useSession(taskId,draft({intent:'plan',observations:[flowObservation('recipe','resume',null,resume.key!)],messages:[answer('Sure, we can discuss the recipe now.')]}));await f.runtime.handle(resume);await f.delivery.drain();
  assert.equal(flowHeld(f.state().records[taskId] as MealSession),false);assert.equal(handoffReady(f.state(),f.state().records[taskId] as MealSession,true),false);assert.equal((f.state().records[mealId] as Meal).readiness,'missing');assert.equal(recordsOf(f.state(),'outgoing').filter(o=>o.role==='cook'&&(o as SessionOutgoing).handoff).length,0);
});


test('stock-check and availability hold conditions resolve only on their own reports',async t=>{
  for(const condition of ['stock_checked','ingredients_available'])await t.test(condition,async t=>{
    const f=await fixture(t),{taskId,mealId}=await guidedMeal(f,['Soup'],[{name:'lentils',quantity:'200 g'}],'missing');
    const pause=f.receive('We will return to the recipe after the agreed stock check.');f.useSession(taskId,draft({intent:'plan',observations:[flowObservation('recipe','pause',condition,pause.key!)],messages:[answer('Okay—we can return after the stock update.')]}));await f.runtime.handle(pause);
    const checked=f.receive('I checked again; lentils are still missing.');f.useSession(taskId,draft({intent:'availability',nextStep:'availability',observations:[{type:'readiness',mealId,state:'missing',shortages:['lentils'],evidence:checked.key}],messages:[answer('Noted—the lentils are still missing.')]}));await f.runtime.handle(checked);await f.delivery.drain();
    assert.equal(flowHeld(f.state().records[taskId] as MealSession),condition==='ingredients_available');assert.equal((f.state().records[mealId] as Meal).readiness,'missing');
    const ready=f.receive('The ingredients have now arrived and are available.');f.useSession(taskId,draft({intent:'availability',nextStep:'recipe_source',observations:[{type:'readiness',mealId,state:'ready',shortages:[],evidence:ready.key},{type:'procurement',mealId,state:'arrived',evidence:ready.key}],messages:[answer('Everything is available. Which recipe should we use?')]}));await f.runtime.handle(ready);await f.delivery.drain();
    assert.equal(flowHeld(f.state().records[taskId] as MealSession),false);assert.equal((f.state().records[mealId] as Meal).readiness,'ready');assert.equal((f.state().records[mealId] as Meal).procurement,'arrived');assert.equal(f.sends.filter(s=>s[1]==='10000000002').length,0);
  });
});

test('a held task cannot hide an instruction under inform, and actual cook completion does not backfill recipe facts',async t=>{
  const f=await fixture(t),{taskId,mealId}=await guidedMeal(f,['Soup'],[{name:'lentils',quantity:'200 g'}]);
  const pause=f.receive('Wait before final instructions.');f.useSession(taskId,draft({intent:'plan',observations:[flowObservation('recipe','pause','owner_request',pause.key!)],messages:[answer('I will wait for your update.')]}));await f.runtime.handle(pause);await f.delivery.drain();
  const input=f.receive('What is the status?');f.useSession(taskId,draft({intent:'plan',messages:[answer('I sent it.'),answer('Start preparing.','cook','inform',input.key)]}));f.setReview(reviewed({cookHandoffs:[{index:1,kind:'start'}],recoveryReply:'The recipe discussion is on hold until your update.'}));await f.runtime.handle(input);await f.delivery.drain();f.setReview(reviewed());
  assert.equal(f.sends.filter(s=>s[1]==='10000000002').length,0);assert.equal(f.sends.at(-1)[2],'The recipe discussion is on hold until your update.');assert.equal(flowHeld(f.state().records[taskId] as MealSession),true);
  const ready=f.receive('The soup is already cooked.','cook');f.useSession(taskId,draft({intent:'completion',observations:[{type:'cooking',mealId,state:'ready',evidence:ready.key}],messages:[answer('The cook reports the soup is ready.','owner','report_completion',ready.key),answer('Thank you.','cook')]}));await f.runtime.handle(ready);await f.delivery.drain();
  const task=f.state().records[taskId] as MealSession;assert.equal(flowHeld(task),false);assert.equal((f.state().records[mealId] as Meal).cooking,'ready');assert.equal(task.methodFinalized,false);assert.deepEqual(task.recipeChoices,[]);
});

test('flow control does not reopen the deferred historical-date boundary',async t=>{
  const f=await fixture(t),{taskId}=await guidedMeal(f,['Soup'],[{name:'lentils',quantity:'200 g'}]);
  const pause=f.receive('Recipe later.');f.useSession(taskId,draft({intent:'plan',observations:[flowObservation('recipe','pause','owner_request',pause.key!)],messages:[answer('We can return when you are ready.')]}));await f.runtime.handle(pause);const task=structuredClone(f.state().records[taskId]);
  f.advance(86400000);const resume=f.receive('Resume the old recipe task.');f.useSession(taskId,draft({intent:'plan',observations:[flowObservation('recipe','resume',null,resume.key!)],messages:[answer('Resumed.')]}));await f.runtime.handle(resume);
  assert.deepEqual(f.state().records[taskId],task);assert.ok(f.store.events.some(e=>e.kind==='meal_turn_failure'&&e.reason==='historical_request_cannot_restart'));
});

test('rejected flow observations cannot change task controls or replace a genuine clarification',async t=>{
  const f=await fixture(t),{taskId,mealId}=await guidedMeal(f,['Soup'],[{name:'lentils',quantity:'200 g'}]);
  const before=structuredClone(f.state().records[mealId]),input=f.receive('Maybe later.');
  f.useSession(taskId,draft({intent:'plan',observations:[flowObservation('recipe','pause','order_reported',input.key!)],messages:[answer('I will wait for the order.')]}));
  f.setReview(reviewed({approved:false,factsApproved:false,actionsApproved:false,messagesApproved:false,clarification:'Which part would you like to leave for later?'}));
  await f.runtime.handle(input);await f.delivery.drain();assert.equal(flowHeld(f.state().records[taskId] as MealSession),false);assert.deepEqual(f.state().records[mealId],before);assert.equal(f.sends.at(-1)[2],'Which part would you like to leave for later?');
});

test('a newer owner direction can supersede an unfinished pause without the deferred request restoring it',async t=>{
  const f=await fixture(t),{taskId}=await guidedMeal(f,['Soup'],[{name:'lentils',quantity:'200 g'}]);
  const pause=f.receive('Leave the recipe for later.');f.useSession(taskId,draft({intent:'plan',observations:[flowObservation('recipe','pause','owner_request',pause.key!)],messages:[answer('I will hold the recipe discussion.')]}));
  f.setReview(async()=>({status:'unknown',text:'',output:[],durationMs:1}));await f.runtime.handle(pause);await f.delivery.drain();
  const job=deferredTurns(f.store).at(-1)!;assert.equal(job.status,'queued');assert.equal(flowHeld(f.state().records[taskId] as MealSession),false);
  const resume=f.receive('Actually, continue with the recipe now.');f.setReview(reviewed());
  f.useSession(taskId,draft({intent:'plan',nextStep:'recipe_source',supersedes:[job.id],observations:[flowObservation('recipe','resume',null,resume.key!)],messages:[answer('Of course—which recipe source should we use?')]}));
  await f.runtime.handle(resume);await f.delivery.drain();const count=f.calls.length;await f.runtime.tick();
  assert.equal(deferredTurns(f.store).find(j=>j.id===job.id)!.status,'superseded');assert.equal(f.calls.length,count);assert.equal(flowHeld(f.state().records[taskId] as MealSession),false);
});

test('a source-reading continuation cannot grant or resume owner conversation controls',async t=>{
  for(const lane of ['proposal','review'])await t.test(lane,async t=>{
    const f=await fixture(t),{taskId,mealId}=await guidedMeal(f,['Soup'],[{name:'lentils',quantity:'200 g'}]);
    const pause=f.receive('Keep final recipe work on hold.');f.useSession(taskId,draft({intent:'plan',observations:[flowObservation('recipe','pause','owner_request',pause.key!)],messages:[answer('I will keep that on hold.')]}));await f.runtime.handle(pause);await f.delivery.drain();
    const request=f.receive('Look up a source for later.');f.useSession(taskId,draft({intent:'plan',permissions:[{action:'search_recipe',evidence:request.key}],research:{operation:'search',input:'lentil soup recipe',evidence:request.key},messages:[answer('I will look up the source and keep the meal on hold.')]}));await f.runtime.handle(request);await f.delivery.drain();
    const job=recordsOf(f.state(),'source_job').at(-1)!,ws=new MealWorkspace(f.state(),sourceFrom(request,'Look up a source for later.'));ws.put({...job,status:'completed',result:{coverage:'complete',text:'A source description.'}});await f.persist(ws);
    f.setReview(reviewed({factRepairs:lane==='review'?[flowObservation('recipe','resume',null,request.key!)]:[]}));
    f.setModel(async(r:any)=>r.text.format.name==='household_recovery'?result({reply:'The source did not change the held plan.'}):result(draft({intent:'plan',task:{id:taskId,date:null,occasion:null},observations:lane==='proposal'?[flowObservation('recipe','resume',null,request.key!)]:[],messages:[answer('The source result is ready.')]})));
    await f.runtime.tick();await f.delivery.drain();assert.equal(flowHeld(f.state().records[taskId] as MealSession),true);assert.equal((f.state().records[mealId] as Meal).cooking,'unknown');assert.ok(f.store.events.some(e=>e.kind==='meal_turn_failure'&&e.reason==='source_cannot_grant_actions'));
  });
});

test('a hold on one meal does not block another meal or resolve from the other meal order',async t=>{
  const f=await fixture(t),a=await guidedMeal(f,['Soup'],[{name:'lentils',quantity:'200 g'}],'missing');
  const pause=f.receive('Recipe for this meal after its order.');f.useSession(a.taskId,draft({intent:'plan',observations:[flowObservation('recipe','pause','order_reported',pause.key!)],messages:[answer('I will wait for this meal’s order report.')]}));await f.runtime.handle(pause);await f.delivery.drain();
  const b=await guidedMeal(f,['Rice'],[{name:'rice',quantity:'100 g'}],'missing');assert.notEqual(a.taskId,b.taskId);assert.equal(flowHeld(f.state().records[b.taskId] as MealSession),false);assert.match(f.sends.at(-1)[2],/recipe for Rice/);
  const order=f.receive('The rice order is placed.');f.useSession(b.taskId,draft({intent:'plan',nextStep:'recipe_source',observations:[{type:'procurement',mealId:b.mealId,state:'ordered',evidence:order.key}],messages:[answer('Rice is ordered. Which recipe source would you like?')]}));await f.runtime.handle(order);await f.delivery.drain();
  assert.equal(flowHeld(f.state().records[a.taskId] as MealSession),true);assert.equal((f.state().records[a.mealId] as Meal).procurement,'needed');assert.equal((f.state().records[b.mealId] as Meal).procurement,'ordered');
});

// Owner-led recipe flow (owner direction, 12 November 2026).
async function menuTurn(f:HouseholdFixture,names:string[]){
  const input=f.receive(`${names.join(' and ')} for dinner today.`);
  f.setModel(async()=>result(draft({intent:'plan',task:{id:null,date:'2026-10-17',occasion:'dinner'},observations:[{type:'set_menu',mealId:null,names,evidence:input.key}],messages:[answer(`Noted: ${names.join(' and ')} for dinner. What ingredients will you use?`)]})));
  await f.runtime.handle(input);await f.delivery.drain();
  const task=recordsOf(f.state(),'session').at(-1)!;return {taskId:task.id,mealId:task.mealIds[0]};
}
const flowOf=(f:HouseholdFixture,taskId:string)=>(f.state().records[taskId] as MealSession).recipeFlow;
const toCook=(f:HouseholdFixture)=>f.sends.filter(s=>s[1]==='10000000002');
const lastOwner=(f:HouseholdFixture)=>f.sends.filter(s=>s[1]==='10000000001').at(-1);
const labels=(send:any)=>(send?.[3]||[]).map((c:any)=>c.title);
async function tap(f:HouseholdFixture,value:string){const e=ownerTap(f,value);await f.runtime.handle(e);await f.delivery.drain();}
async function say(f:HouseholdFixture,text:string){const e=f.receive(text);await f.runtime.handle(e);await f.delivery.drain();}
const noFailures=(f:HouseholdFixture)=>assert.deepEqual(f.store.events.filter(e=>e.kind==='meal_turn_failure').map(e=>e.reason),[]);
const libraryRecipe=(name:string,url:string,steps:string[],items:string[]):LibraryRecipe=>({name,cuisine:null,servings:2,ingredients:items.map(i=>({item:i,quantity:'1',unit:'cup'})),steps,source:{channel:'Fixture kitchen',title:name,url}});

test('after the menu Pimi asks who provides the recipe with three buttons and drops the model question',async t=>{
  const f=await fixture(t);const {taskId}=await menuTurn(f,['Dal']);
  const sent=lastOwner(f);
  assert.match(sent[2],/^Noted: Dal for dinner\.\n\nWho will provide the recipe for Dal\?$/);assert.doesNotMatch(sent[2],/ingredients/);
  assert.deepEqual(labels(sent),['Ask cook','I’ll provide it','Recipe library']);
  assert.equal(ownerGuidance(f.state(),f.state().records[taskId] as MealSession).step,'recipe_source');assert.equal(toCook(f).length,0);noFailures(f);
});

test('ask cook: one Approve & send, the cook is told to use their own recipe and the flow completes',async t=>{
  const f=await fixture(t);const {taskId}=await menuTurn(f,['Dal']);const calls=f.calls.length;
  await tap(f,'rflow:cook');
  assert.match(lastOwner(f)[2],/The cook will make Dal for dinner on Sat 17 Oct using their own recipe\. Shall I send this to the cook\?/);assert.deepEqual(labels(lastOwner(f)),['Approve & send']);assert.equal(toCook(f).length,0);
  await tap(f,'rflow:send');
  assert.equal(toCook(f).length,1);assert.match(toCook(f)[0][2],/Fri|Sat/);assert.match(toCook(f)[0][2],/Dal apni recipe se banaiye\./);
  assert.match(lastOwner(f)[2],/^Done ✅ The cook has been notified to make Dal for dinner on Sat 17 Oct using their own recipe\.$/);assert.ok(!Array.isArray(lastOwner(f)[3]),'the retry button is shown only on a failed delivery');
  assert.ok(flowOf(f,taskId)?.sentAt);assert.equal(ownerGuidance(f.state(),f.state().records[taskId] as MealSession).step,'complete');
  assert.equal(f.calls.length,calls,'button turns make no model calls');noFailures(f);
});

test('I will provide it: steps, then ingredients, availability hold, then only the steps reach the cook',async t=>{
  const f=await fixture(t);const {taskId}=await menuTurn(f,['Dal']);const calls=f.calls.length;
  await tap(f,'rflow:owner');assert.match(lastOwner(f)[2],/^Please send the recipe steps for Dal in one message\.$/);
  await say(f,'1. Wash the dal. 2. Pressure cook with turmeric. 3. Add tadka.');
  assert.match(lastOwner(f)[2],/^Use this as the recipe steps\?\n\n1\. Wash the dal\./);assert.deepEqual(labels(lastOwner(f)),['Use these','Not the recipe']);assert.equal(flowOf(f,taskId)?.steps,null);
  await tap(f,'rflow:use');
  assert.match(lastOwner(f)[2],/^Got the steps\. Now please send the ingredient list in one message\.$/);
  await say(f,'Toor dal 1 cup, turmeric 1 tsp, ghee 2 tbsp');
  assert.match(lastOwner(f)[2],/^Use this as the ingredient list\?/);await tap(f,'rflow:use');
  assert.match(lastOwner(f)[2],/Ingredients for Dal:\nToor dal 1 cup, turmeric 1 tsp, ghee 2 tbsp\n\nAre all of these available\?/);assert.deepEqual(labels(lastOwner(f)),['All available','Something missing']);
  await tap(f,'rflow:missing');assert.match(lastOwner(f)[2],/^Okay, I’ll hold here\. Let me know once everything is available\.$/);assert.deepEqual(labels(lastOwner(f)),['All available']);
  assert.equal(toCook(f).length,0);
  await tap(f,'rflow:ready');
  assert.match(lastOwner(f)[2],/^Everything is available\. Can I send the recipe steps for Dal to the cook\?$/);assert.doesNotMatch(lastOwner(f)[2],/turmeric/);assert.deepEqual(labels(lastOwner(f)),['Approve & send']);
  await tap(f,'rflow:send');
  assert.equal(toCook(f).length,1);const cook=toCook(f)[0][2];
  assert.match(cook,/Dal in steps se banaiye:\n\n1\. Wash the dal\. 2\. Pressure cook with turmeric\. 3\. Add tadka\./);assert.doesNotMatch(cook,/ghee|1 cup/);
  assert.match(lastOwner(f)[2],/^Done ✅ The cook has been sent the recipe steps for Dal for dinner on Sat 17 Oct\.$/);
  const flow=flowOf(f,taskId)!;assert.equal(flow.source,'owner');assert.equal(flow.stock,'ready');assert.ok(flow.sentAt);
  assert.equal(f.calls.length,calls,'flow turns make no model calls');noFailures(f);
});

test('recipe library with several matches: the owner picks one, sees its steps and ingredients, and the cook gets steps only',async t=>{
  setRecipeLibraryForTests([libraryRecipe('Dal tadka','https://example.com/dal-tadka',['Boil dal.','Temper with cumin.'],['toor dal','cumin']),libraryRecipe('Dal fry','https://example.com/dal-fry',['Fry onions.','Add cooked dal.'],['moong dal','onion'])]);t.after(()=>setRecipeLibraryForTests(undefined));
  const f=await fixture(t);const {taskId}=await menuTurn(f,['Dal']);
  await tap(f,'rflow:library');
  assert.match(lastOwner(f)[2],/^I found these recipes for Dal in the recipe library\. Which one should we use\?$/);assert.deepEqual(labels(lastOwner(f)).sort(),['Dal fry','Dal tadka']);
  const fry=recordsOf(f.state(),'outgoing').findLast(o=>o.role==='owner'&&o.choices.some(c=>c.label==='Dal fry'))!.choices.find(c=>c.label==='Dal fry')!.value;
  await tap(f,fry);
  const owner=f.sends.filter(s=>s[1]==='10000000001').slice(-2);
  assert.match(owner[0][2],/^📖 Recipe for Dal fry \(recipe library\):\n\n1\. Fry onions\.\n2\. Add cooked dal\.$/);
  assert.match(owner[1][2],/Ingredients for Dal:\n• moong dal — 1 cup\n• onion — 1 cup\n\nAre all of these available\?/);assert.deepEqual(labels(owner[1]),['All available','Something missing']);
  await tap(f,'rflow:ready');assert.match(lastOwner(f)[2],/Can I send the recipe steps for Dal to the cook\?/);assert.doesNotMatch(lastOwner(f)[2],/Fry onions/);
  await tap(f,'rflow:send');
  const cook=toCook(f).at(-1)[2];assert.match(cook,/1\. Fry onions\.\n2\. Add cooked dal\./);assert.doesNotMatch(cook,/moong dal — |onion — /);
  assert.equal(flowOf(f,taskId)?.recipe,'Dal fry');noFailures(f);
});

test('recipe library with one match shows its steps straight away; no match re-offers the three sources',async t=>{
  setRecipeLibraryForTests([libraryRecipe('Paneer butter masala','https://example.com/pbm',['Make gravy.','Add paneer.'],['paneer'])]);t.after(()=>setRecipeLibraryForTests(undefined));
  const f=await fixture(t);await menuTurn(f,['Paneer butter masala']);
  await tap(f,'rflow:library');
  const owner=f.sends.filter(s=>s[1]==='10000000001').slice(-2);  assert.match(owner[0][2],/Recipe for Paneer butter masala/);assert.match(owner[1][2],/• paneer — 1 cup/);
  const g=await fixture(t);await menuTurn(g,['Biryani']);
  await tap(g,'rflow:library');
  assert.match(lastOwner(g)[2],/^I couldn't find Biryani in the recipe library\. Who will provide the recipe for Biryani\?$/);assert.deepEqual(labels(lastOwner(g)),['Ask cook','I’ll provide it','Recipe library']);
  noFailures(f);noFailures(g);
});

test('an old flow button repeats the current question without changing the flow',async t=>{
  const f=await fixture(t);const {taskId}=await menuTurn(f,['Dal']);
  const old=recordsOf(f.state(),'outgoing').findLast(o=>o.role==='owner'&&o.choices.some(c=>c.value==='rflow:library'))!;
  await tap(f,'rflow:cook');const before=structuredClone(flowOf(f,taskId));
  const choice=old.choices.find(c=>c.value==='rflow:library')!,sent=f.store.events.find(e=>e.kind==='coordination_send_result'&&e.key===`${old.id}:text`)!;
  const e=f.receive('','owner',{type:'interactive',context:{id:sent.messageId},interactive:{button_reply:{id:choice.id,title:choice.label}}});await f.runtime.handle(e);await f.delivery.drain();
  assert.match(lastOwner(f)[2],/^That option is no longer current\.\n\nThe cook will make Dal/);assert.deepEqual(flowOf(f,taskId),before);assert.equal(toCook(f).length,0);noFailures(f);
});

test('overlong owner steps are refused with a request for a shorter version',async t=>{
  const f=await fixture(t);const {taskId}=await menuTurn(f,['Dal']);
  await tap(f,'rflow:owner');await say(f,'Stir. '.repeat(400));
  assert.match(lastOwner(f)[2],/too long/);assert.equal(flowOf(f,taskId)?.steps,null);
  await say(f,'Boil and temper.');assert.match(lastOwner(f)[2],/Use this as the recipe steps/);await tap(f,'rflow:use');assert.match(lastOwner(f)[2],/ingredient list/);noFailures(f);
});

test('the recipe flow is validated on the session record',()=>{
  const base={id:'session:x',kind:'session',version:1,source:'',updatedAt:'',date:'2026-10-17',occasion:'dinner',status:'open',ownerBinding:'owner:initial',cookBinding:null,mealIds:[],sources:[],permissions:[],recipeKnown:null,recipeFinalized:false,methodFinalized:false};
  const flow={source:'owner',steps:'Boil.',ingredients:null,options:[],recipe:null,stock:null,sentAt:null,notFound:false};
  assert.equal(isMealSession({...base,recipeFlow:flow}),true);
  assert.equal(isMealSession({...base,recipeFlow:{...flow,source:'friend'}}),false);
  assert.equal(isMealSession({...base,recipeFlow:{...flow,options:['a','b','c','d']}}),false);
});


test('a fresh household can answer the timezone question inside a meal message without looping',async t=>{
  const f=await fixture(t);const ws=f.workspace('Reset timezone');ws.put({...profileOf(ws.state)!,timezone:'UTC',timezoneConfirmed:false});await f.persist(ws);
  const input=f.receive('My timezone is India (Asia/Kolkata), dinner today Biryani at 8pm');
  const profile={type:'profile',timezone:'Asia/Kolkata',householdSize:null,stockChecker:null,proactive:false,learning:true,occasions:[],evidence:input.key};
  f.setModel(async()=>result(draft({intent:'plan',task:{id:null,date:'2026-10-17',occasion:'dinner'},observations:[profile,{type:'set_menu',mealId:null,names:['Biryani'],evidence:input.key}],messages:[answer('Noted: Biryani for dinner.')]})));
  await f.runtime.handle(input);await f.delivery.drain();
  noFailures(f);const saved=profileOf(f.state())!;assert.equal(saved.timezone,'Asia/Kolkata');assert.equal(saved.timezoneConfirmed,true);assert.equal(saved.learning,true);
  assert.ok(recordsOf(f.state(),'session').some(s=>s.date==='2026-10-17'));
  // Once confirmed, settings changes inside a meal message are still refused.
  const later=f.receive('Dinner tomorrow Dal, and use UTC');
  f.setModel(async()=>result(draft({intent:'plan',task:{id:null,date:'2026-10-18',occasion:'dinner'},observations:[{...profile,timezone:'UTC',evidence:later.key},{type:'set_menu',mealId:null,names:['Dal'],evidence:later.key}],messages:[answer('Noted: Dal.')]})));
  await f.runtime.handle(later);await f.delivery.drain();
  assert.equal(profileOf(f.state())!.timezone,'Asia/Kolkata');
});

test('a typed message that is not the recipe is confirmed first and then handled normally',async t=>{
  const f=await fixture(t);const {taskId}=await menuTurn(f,['Dal']);
  await tap(f,'rflow:owner');
  await say(f,'Lunch tomorrow: Rajma');
  assert.match(lastOwner(f)[2],/^Use this as the recipe steps\?\n\nLunch tomorrow: Rajma$/);assert.equal(flowOf(f,taskId)?.steps,null);
  const calls=f.calls.length;
  f.setModel(async()=>result(draft({messages:[answer('Sure, which day should the Rajma be for?')]})));
  await tap(f,'rflow:not_recipe');
  assert.equal(f.calls.length,calls+1,'the message gets a normal reply');assert.ok(JSON.stringify(f.calls.at(-1).request).includes('Lunch tomorrow: Rajma'));
  const owner=f.sends.filter(s=>s[1]==='10000000001').slice(-2);
  assert.match(owner[0][2],/which day should the Rajma be for/);assert.match(owner[1][2],/^Please send the recipe steps for Dal in one message\.$/);
  const flow=flowOf(f,taskId)!;assert.equal(flow.steps,null);assert.equal(flow.draft,null);
  await say(f,'Boil dal. Temper.');assert.match(lastOwner(f)[2],/Use this as the recipe steps\?\n\nBoil dal\. Temper\./);
  await tap(f,'rflow:use');assert.equal(flowOf(f,taskId)?.steps,'Boil dal. Temper.');assert.equal(toCook(f).length,0);noFailures(f);
});

test('typed messages at a button step get a normal reply and the flow buttons keep working',async t=>{
  const f=await fixture(t);const {taskId}=await menuTurn(f,['Dal']);
  await tap(f,'rflow:cook');const before=structuredClone(flowOf(f,taskId));const calls=f.calls.length;
  f.setModel(async()=>result(draft({messages:[answer('Noted, I will keep that in mind.')]})));
  await say(f,'Also, we have guests on Sunday');
  assert.equal(f.calls.length,calls+1);assert.match(lastOwner(f)[2],/keep that in mind/);assert.doesNotMatch(lastOwner(f)[2],/choose one of the options/);
  assert.deepEqual(flowOf(f,taskId),before);
  await tap(f,'rflow:send');assert.equal(toCook(f).length,1);assert.ok(flowOf(f,taskId)?.sentAt);noFailures(f);
});

test('Approve & send without an active cook explains it and sends nothing',async t=>{
  const f=await fixture(t);
  // A household whose cook is not connected: no active cook binding.
  const active=f.roles.active.bind(f.roles);(f.roles as any).active=(role:string,...rest:any[])=>role==='cook'?undefined:(active as any)(role,...rest);
  const ws=f.workspace('No cook yet');ws.put({...profileOf(ws.state)!,cookBinding:null});await f.persist(ws);
  const {taskId}=await menuTurn(f,['Dal']);
  await tap(f,'rflow:cook');await tap(f,'rflow:send');
  assert.match(lastOwner(f)[2],/^No cook is connected yet, so I can’t send this\. Once the cook is connected, tap Approve & send again\.\n\nThe cook will make Dal/);
  assert.deepEqual(labels(lastOwner(f)),['Approve & send']);assert.equal(toCook(f).length,0);assert.equal(flowOf(f,taskId)?.sentAt,null);noFailures(f);
});

test('a failed cook delivery tells the owner and offers Approve & send again',async t=>{
  const f=await fixture(t);const {taskId}=await menuTurn(f,['Dal']);
  await tap(f,'rflow:cook');
  const adapters=(f.delivery as any).adapters,text=adapters.text;
  adapters.text=async(...args:any[])=>args[1]==='10000000002'?{status:'failed',reason:'meta_error'}:text(...args);
  await tap(f,'rflow:send');
  assert.match(lastOwner(f)[2],/couldn’t confirm delivery/);assert.deepEqual(labels(lastOwner(f)),['Approve & send']);
  const first=flowOf(f,taskId)!.cookMessageId;assert.ok(first);
  adapters.text=text;const before=toCook(f).length;
  await tap(f,'rflow:send');
  assert.equal(toCook(f).length,before+1);assert.match(toCook(f).at(-1)[2],/Dal apni recipe se banaiye/);assert.match(lastOwner(f)[2],/^Done ✅/);
  const flow=flowOf(f,taskId)!;assert.ok(flow.sentAt);assert.notEqual(flow.cookMessageId,first);
  // Tapping the old retry button again does not send twice.
  const old=recordsOf(f.state(),'outgoing').filter(o=>o.role==='owner'&&o.choicesOnFailure)[0],choice=old.choices[0],sent=f.store.events.find(e=>e.kind==='coordination_send_result'&&e.key===`${old.id}:text`)!;
  await f.runtime.handle(f.receive('','owner',{type:'interactive',context:{id:sent.messageId},interactive:{button_reply:{id:choice.id,title:choice.label}}}));await f.delivery.drain();
  assert.equal(toCook(f).length,before+1);assert.match(lastOwner(f)[2],/no longer current/);noFailures(f);
});

test('a timezone the owner did not name is not saved from a meal message',async t=>{
  const f=await fixture(t);const ws=f.workspace('Reset timezone');ws.put({...profileOf(ws.state)!,timezone:'UTC',timezoneConfirmed:false});await f.persist(ws);
  const input=f.receive('Dinner today Biryani at 8pm');
  f.setModel(async()=>result(draft({intent:'plan',task:{id:null,date:'2026-10-17',occasion:'dinner'},observations:[{type:'profile',timezone:'Asia/Kolkata',householdSize:null,stockChecker:null,proactive:false,learning:true,occasions:[],evidence:input.key},{type:'set_menu',mealId:null,names:['Biryani'],evidence:input.key}],messages:[answer('Noted: Biryani for dinner.')]})));
  await f.runtime.handle(input);await f.delivery.drain();
  const saved=profileOf(f.state())!;assert.equal(saved.timezoneConfirmed,false);assert.equal(saved.timezone,'UTC');
});
