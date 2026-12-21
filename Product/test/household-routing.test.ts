import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {TestContext} from 'node:test';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Journal} from '../src/journal.ts';
import {ParticipantRoles} from '../src/participants.ts';
import {TrialHouseholds} from '../src/trial-households.ts';
import {HouseholdRouting} from '../src/household-routing.ts';
import {Receiver} from '../src/webhook.ts';
import {MealDelivery} from '../src/meal-delivery.ts';
import type {VoiceReply} from '../src/voice-reply.ts';
import {blankMember,blankProfile} from '../src/meal-domain.ts';
import {sendAudio} from '../src/meta.ts';

const owner='10000000001',cook='10000000002',otherOwner='10000000003',home='home:trial:second';
const config={accessToken:'fixture',appSecret:'fixture',verifyToken:'fixture',phoneNumberId:'10001',wabaId:'10002',graphVersion:'v25.0',allowedSenders:[owner]};
async function fixture(t:TestContext){
  const root=mkdtempSync(join(tmpdir(),'pimi-routing-')),file=join(root,'events.jsonl');let store=new Journal(file),now=Math.floor(Date.now()/1000)*1000;
  t.after(()=>{store.close();rmSync(root,{recursive:true,force:true});});
  let roles=new ParticipantRoles(store,()=>config,()=>now);await roles.initialize();await roles.bindCook(cook,true);
  const enrollment={home,owner:otherOwner,cook,cookIsTest:true,shareCook:true,label:'Household 2'};
  await new TrialHouseholds(store,roles).createMeal(enrollment);
  const sent:{choices:{id:string;title:string}[];to:string;text:string;replyTo?:string;id:string}[]=[];
  const send:ConstructorParameters<typeof HouseholdRouting>[2]=async(_c,to,text,choices,_f,replyTo)=>{const id=`prompt-${sent.length}`;sent.push({to,text,choices,replyTo,id});return {status:'accepted',messageId:id};};
  let router=new HouseholdRouting(store,roles,send),receiver=new Receiver(store,()=>roles.configuration(),undefined,undefined,undefined,roles);
  receiver.routeIncoming=m=>router.route(m);
  let serial=0;
  const message=(from=cook,extra:Record<string,unknown>={})=>({id:`input-${++serial}`,from,timestamp:String(now/1000),type:'text',text:{body:'A kitchen update'},...extra});
  const ingest=(m:ReturnType<typeof message>)=>receiver.ingest({object:'whatsapp_business_account',entry:[{id:config.wabaId,changes:[{field:'messages',value:{metadata:{phone_number_id:config.phoneNumberId},messages:[m]}}]}]});
  const choose=(index=0,option=1,extra:Record<string,unknown>={})=>message(cook,{type:'interactive',context:{id:sent[index].id},interactive:{button_reply:{id:sent[index].choices[option].id}},...extra});
  const restart=()=>{store.close();store=new Journal(file);roles=new ParticipantRoles(store,()=>config,()=>now);router=new HouseholdRouting(store,roles,send);receiver=new Receiver(store,()=>roles.configuration(),undefined,undefined,undefined,roles);receiver.routeIncoming=m=>router.route(m);};
  return {get store(){return store;},get roles(){return roles;},get router(){return router;},get receiver(){return receiver;},enrollment,sent,ingest,message,choose,restart,advance:(ms:number)=>{now+=ms;}};
}

test('shared membership is explicit, preserves the first home, and never permits an owner identity to be shared',async t=>{
  const f=await fixture(t);assert.equal(f.roles.active('owner')!.identity,owner);assert.equal(f.roles.active('owner',home)!.identity,otherOwner);
  assert.equal(f.roles.resolve(cook),undefined);assert.equal(f.roles.resolve(cook,home)?.role,'cook');
  const homes=new TrialHouseholds(f.store,f.roles);
  await assert.rejects(homes.createMeal({...f.enrollment,home:'home:trial:third',owner:'10000000004',shareCook:false}));
  await assert.rejects(homes.createMeal({...f.enrollment,home:'home:trial:third',owner:'10000000004',cook:owner}));
  assert.equal((await homes.createMeal(f.enrollment)).alreadyReady,true);
  assert.equal(f.roles.bindings().length,4);
});

test('ambiguous cook input waits without entering a household, then one explicit choice assigns the original source once',async t=>{
  const f=await fixture(t),m=f.message();await f.ingest(m);await f.ingest(m);
  assert.equal(f.store.events.filter(e=>e.kind==='household_route_input').length,1);assert.equal(f.store.pending().length,0);
  await Promise.all([f.router.tick(),f.router.tick()]);assert.equal(f.sent.length,1);assert.deepEqual(f.sent[0].choices.map(c=>c.title),['Household 1','Household 2']);
  assert.equal(f.sent[0].replyTo,m.id);
  await f.ingest(f.choose());const e=f.store.events.find(e=>e.kind==='message_received')!;
  assert.equal(e.householdId,home);assert.equal((e.message as any).id,m.id);assert.equal(f.roles.isCurrent(e),true);
  await f.ingest(f.choose(0,0));await f.router.tick();assert.equal(f.store.events.filter(e=>e.kind==='message_received').length,1);assert.equal(f.sent.length,1);
  assert.equal(f.store.events.find(e=>e.kind==='message_received')!.householdId,home);
});

test('routing choices survive restart but cannot be forged, forwarded or moved to another recipient',async t=>{
  const f=await fixture(t);await f.ingest(f.message());await f.router.tick();f.restart();
  await f.ingest(f.choose(0,1,{from:otherOwner}));await f.ingest(f.choose(0,1,{context:{id:'foreign'}}));
  await f.ingest(f.choose(0,1,{interactive:{button_reply:{id:'pimi-home:forged'}}}));assert.equal(f.store.pending().length,0);
  await f.ingest(f.choose());assert.equal(f.store.pending().length,1);assert.equal(f.store.pending()[0].householdId,home);
  f.restart();await f.ingest(f.choose());await f.router.tick();assert.equal(f.store.pending().length,1);assert.equal(f.sent.length,1);
});

test('a quote routes only from an accepted outgoing message to this cook and its still-current binding',async t=>{
  const f=await fixture(t),b=f.roles.active('cook',home)!;
  f.store.append({kind:'coordination_send_attempt',key:'out:text',householdId:home,participantBinding:b.bindingKey,recipient:cook,phoneNumberId:config.phoneNumberId});
  f.store.append({kind:'coordination_send_result',key:'out:text',status:'accepted',messageId:'sent-in-second-home'});
  await f.ingest(f.message(cook,{context:{id:'sent-in-second-home'}}));
  assert.equal(f.store.pending()[0].householdId,home);assert.equal(f.store.events.filter(e=>e.kind==='household_route_input').length,0);
  await f.ingest(f.message(owner,{context:{id:'sent-in-second-home'}}));assert.equal(f.store.pending()[1].householdId,'home:initial');
  f.store.append({kind:'coordination_send_attempt',key:'private:text',householdId:home,participantBinding:f.roles.active('owner',home)!.bindingKey,recipient:otherOwner,phoneNumberId:config.phoneNumberId});
  f.store.append({kind:'coordination_send_result',key:'private:text',status:'accepted',messageId:'private-owner-message'});
  await f.ingest(f.message(cook,{context:{id:'private-owner-message'}}));assert.equal(f.store.events.filter(e=>e.kind==='household_route_input').length,1);
});

test('expiry, member replacement and paused processing cannot send or assign stale routing work',async t=>{
  const f=await fixture(t);f.router.workEnabled=()=>false;await f.ingest(f.message());await f.router.tick();assert.equal(f.sent.length,0);
  f.router.workEnabled=()=>true;await f.router.tick();assert.equal(f.sent.length,1);
  assert.equal(f.roles.pendingHouseholdSelection(cook),true);
  await f.roles.bindCook('10000000004',true,home);await f.ingest(f.choose());assert.equal(f.store.pending().length,0);
  assert.equal(f.roles.pendingHouseholdSelection(cook),false);await f.router.tick();assert.equal(f.store.events.filter(e=>e.kind==='household_route_expired').length,1);
  const g=await fixture(t);await g.ingest(g.message());g.advance(24*60*60*1000);await g.router.tick();assert.equal(g.sent.length,0);assert.equal(g.store.pending().length,0);
});

test('unknown or interrupted routing sends do not retry or permit selection',async t=>{
  const f=await fixture(t);await f.ingest(f.message());let calls=0;
  const router=new HouseholdRouting(f.store,f.roles,async()=>{calls++;return {status:'unknown',reason:'timeout'};});
  await router.tick();await router.tick();assert.equal(calls,1);
  f.restart();await f.router.tick();assert.equal(f.sent.length,0);
  const input=f.store.events.find(e=>e.kind==='household_route_input')!;
  await f.ingest(f.message(cook,{type:'interactive',context:{id:'not-accepted'},interactive:{button_reply:{id:(input.options as any[])[0].id}}}));assert.equal(f.store.pending().length,0);
});

test('unassigned audio retains original attachment and timestamp, and simultaneous owners stay independently routed',async t=>{
  const f=await fixture(t),audio=f.message(cook,{type:'audio',audio:{id:'original-audio',sha256:'fixture'}});
  await f.ingest(audio);await Promise.all([f.ingest(f.message(owner)),f.ingest(f.message(otherOwner))]);
  assert.deepEqual(f.store.pending().map(e=>e.householdId),['home:initial',home]);await f.router.tick();await f.ingest(f.choose());
  const assigned=f.store.pending().find(e=>(e.message as any).id===audio.id)!;assert.deepEqual(assigned.message,audio);assert.equal(assigned.householdId,home);
});

test('shared-cook delivery labels are in both the transported text and its durable send record',async t=>{
  const f=await fixture(t);await f.ingest(f.message());await f.router.tick();await f.ingest(f.choose());
  const e=f.store.pending()[0];f.store.append({kind:'reply_complete',key:e.key});const b=f.roles.active('cook',home)!;
  const member={...blankMember(b.bindingKey,'cook'),version:1,textLanguage:'en' as const,confirmed:true};
  f.store.append({kind:'meal_commit',key:'setup',householdId:home,revision:1,records:[{...blankProfile(),version:1},member,{id:'out',kind:'outgoing',version:1,source:e.key,updatedAt:e.at,binding:b.bindingKey,role:'cook',mealId:null,mealVersion:null,topic:'answer',text:'Your update is saved.',speech:'',choices:[],reaction:null,replyTo:(e.message as any).id,intent:'fixture',preferenceVersion:1}]});
  const texts:string[]=[];const send=async(_c:unknown,_to:string,text:string)=>{texts.push(text);return {status:'accepted' as const,messageId:'labelled'};};
  const delivery=new MealDelivery(f.store,f.roles,{} as VoiceReply,{text:send,choices:send,reaction:send,audio:send});await delivery.drain();
  assert.deepEqual(texts,['[Household 2]\nYour update is saved.']);assert.equal(f.store.events.find(e=>e.kind==='coordination_send_attempt'&&e.key==='out:text')?.text,texts[0]);
});

test('shared-cook audio can quote its own household-labelled text without changing the media',async()=>{
  let payload:any;
  const fetcher:typeof fetch=async(_url,options)=>{payload=JSON.parse(String(options?.body));return new Response(JSON.stringify({messages:[{id:'audio-receipt'}]}),{status:200,headers:{'content-type':'application/json'}});};
  const result=await sendAudio(config,cook,'prepared-audio',fetcher,'household-text-receipt');
  assert.equal(result.status,'accepted');assert.deepEqual(payload.context,{message_id:'household-text-receipt'});assert.deepEqual(payload.audio,{id:'prepared-audio',voice:true});
});
