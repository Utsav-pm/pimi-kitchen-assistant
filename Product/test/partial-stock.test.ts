import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {TestContext} from 'node:test';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Journal} from '../src/journal.ts';
import {ParticipantRoles} from '../src/participants.ts';
import {Kitchen} from '../src/kitchen.ts';
import {defaultRules,initialHousehold,localDate,addDays} from '../src/households.ts';
import {initializeAgent,agentState,commitAgent,agentHash} from '../src/agent-state.ts';
import type {AgentRecord,MessageDraft} from '../src/agent-state.ts';
import {AgentWorkspace} from '../src/agent-tools.ts';
import {threadPolicy} from '../src/coordination-threads.ts';
import {Coordinator} from '../src/coordinator.ts';
import {VoiceReply} from '../src/voice-reply.ts';
import {AzureReply} from '../src/ai-reply.ts';
import type {RuntimeConfig} from '../src/config.ts';
import type {AgentRequest,AgentResult} from '../src/agent-model.ts';

const azure={enabled:true,endpoint:'https://fixture.openai.azure.com/openai/v1/',deployment:'fixture',apiKey:'fixture'};
const result=(text:string,output:Record<string,unknown>[]=[]):AgentResult=>({status:'completed',text,output,durationMs:1});
const threadChecks={requestsTracked:true,responsesMatched:true,returnObligationsHandled:true,closureSupported:true,issues:[]};
const approve=(r:AgentRequest)=>result(JSON.stringify({verdict:'approve',repairTarget:'messages',issues:[],threadChecks,
  conversationChecks:{handoffSufficient:true,extrasHandled:true,purchaseStateAccurate:true,participantsInformed:true,repetitionAppropriate:true,currentWorkRelevant:true,responseConcise:true,issues:[]},
  cookContactChecks:{cookContactUseful:true,ownerScopeSettled:true,cookMessageConcise:true,ownerStockAuthorityRespected:true,silenceOrDeferralAppropriate:true,issues:[]},
  messageChecks:JSON.parse(String(r.input[0].content)).proposedMessages.map((m:MessageDraft)=>({messageId:m.id,recipientRole:m.recipientRole,languageCorrect:true,directAddressCorrect:true,meaningPreserved:true,confirmationAppropriate:true,issues:[]}))}));
async function fixture(t:TestContext){
  const root=mkdtempSync(join(tmpdir(),'pimi-partial-stock-')),store=new Journal(join(root,'events.jsonl'));t.after(()=>{store.close();rmSync(root,{recursive:true,force:true});});
  let now=Math.floor(Date.now()/1000)*1000,serial=0;
  const config:RuntimeConfig={accessToken:'fixture',appSecret:'fixture',verifyToken:'fixture',phoneNumberId:'10001',wabaId:'10002',graphVersion:'v25.0',allowedSenders:['10000000001']};
  const roles=new ParticipantRoles(store,()=>config,()=>now);await roles.initialize();await roles.bindCook('10000000002',true);
  await new Kitchen(store,roles,()=>azure).initialize(initialHousehold,defaultRules,[{id:'D1',kind:'meal',version:1,name:'Palak paneer and beetroot roti',category:'dinner',status:'enabled',evidence:'fixture'}]);await initializeAgent(store,roles,initialHousehold);
  const state=()=>agentState(store.events,initialHousehold)!;
  const work=(role:'owner'|'cook',text:string)=>{const id=`wamid.partial${++serial}`,message={id,from:role==='owner'?'10000000001':'10000000002',type:'text',text:{body:text},timestamp:String(now/1000)};
    const event=store.append({kind:'message_received',key:`10001:${id}`,phoneNumberId:'10001',message,...roles.stamp(message)});
    const sources=store.events.filter(e=>e.kind==='message_received'&&e.participantBinding===event.participantBinding).map(e=>({key:e.key!,role,text:(e.message as any).text.body,at:e.at,status:'current'}));
    const ws=new AgentWorkspace(state(),event,sources,roles,new Date(now).toISOString());return {event,ws,evidence:[{messageKey:ws.sourceRef(event.key!),quote:text}]};};
  const save=async(w:ReturnType<typeof work>)=>{w.ws.validateBundle();const reviewId=`seed-${++serial}`;await store.append({kind:'coordination_review',key:reviewId,householdId:initialHousehold,status:'approved',stateRevision:w.ws.before.revision,draftHash:agentHash(w.ws.changesArray),threadPolicy,verdict:{verdict:'approve',issues:[],threadChecks}});await commitAgent(store,w.ws.before,w.ws.changesArray,`${reviewId}-commit`,{reviewId,threadPolicy});await store.append({kind:'reply_complete',key:w.event.key});};
  const hello=work('cook','Hi');await save(hello);
  async function seed(date:string){const w=work('owner','Palak paneer and beetroot roti; palak, paneer, beetroot. Full list.');
    const started=await w.ws.execute('start_task',{goal:'Coordinate this dinner',date,categories:['dinner'],mealIds:['D1'],evidence:w.evidence});const taskId=(started.task as AgentRecord).id;
    await w.ws.execute('set_task_ingredients',{taskId,mode:'replace',items:['palak','paneer','beetroot'].map(name=>({name,quantity:'',evidence:w.evidence})),confirmed:true,catalogAction:'save_usual',evidence:w.evidence});
    const m=w.ws.draft('cook','Please check these ingredients and any extras.',taskId,[],'stock_check',{replyTo:null,request:{threadId:null,goal:'Report stock and extras',expiresOn:null}});const threadId=(m.threadLinks as any[])[0].threadId;await save(w);return {taskId,threadId};}
  const today=localDate(new Date(now).toISOString(),'Asia/Kolkata'),old=await seed(addDays(today,-2)),current=await seed(today);
  const voice=new VoiceReply(store,()=>({enabled:false,apiKey:'fixture',voiceId:'fixture',voiceName:'fixture',sttModel:'fixture',ttsModel:'fixture'}),()=>config,new AzureReply(store,()=>azure));
  return {store,roles,state,work,save,old,current,voice,advance:(ms:number)=>{now+=ms;}};
}
function partial(w:ReturnType<Awaited<ReturnType<typeof fixture>>['work']>,taskId:string,threadId:string|null=null){return {taskId,threadId,stock:[],extras:[{name:'garam masala',quantity:'',evidence:w.evidence}],extrasAnswer:'reported',summary:'The plan is acknowledged and garam masala is missing; remaining stock is not yet clear.',ownerMessage:'Garam masala is missing. I am still checking the remaining ingredients.',cookQuestion:'Kya palak, paneer aur beetroot ghar mein hain?',evidence:w.evidence};}

test('one reviewed partial unit preserves the clear need and returns it to owner without final-shopping completion',async t=>{
  const f=await fixture(t),w=f.work('cook','Yeh theek hai aur garam masala khatam hai.'),old=agentHash(f.state().records.find(r=>r.id===f.old.threadId));
  const update=await w.ws.execute('record_partial_stock_update',partial(w,f.current.taskId));assert.equal(update.ok,true);
  const need=w.ws.records.find(r=>r.kind==='need')!;assert.equal(need.name,'garam masala');assert.equal(need.quantity,'');assert.equal(need.evidence[0].messageKey,w.event.key);
  assert.equal((update.task as AgentRecord).stockComplete,false);assert.deepEqual((update.task as AgentRecord).shopping,[]);
  const messages=w.ws.changesArray.filter(r=>r.kind==='message');assert.equal(messages.length,2);
  const owner=messages.find(m=>m.recipientRole==='owner')!;assert.equal(owner.purpose,'notification');assert.equal((owner.threadLinks as any[])[0].threadId,f.current.threadId);
  const cook=messages.find(m=>m.recipientRole==='cook')!;assert.equal(cook.speakerRelation,'current_speaker');assert.equal(cook.contextThreadId,f.current.threadId);assert.equal(cook.threadLinks,undefined);
  await f.save(w);assert.equal(agentHash(f.state().records.find(r=>r.id===f.old.threadId)),old);
});

test('partial tool rejects wrong task/thread and invalid source or amount without retaining speculative mutations',async t=>{
  const f=await fixture(t),w=f.work('cook','Garam masala khatam hai.'),before=agentHash(w.ws.records);
  assert.equal((await w.ws.execute('record_partial_stock_update',partial(w,f.current.taskId,f.old.threadId))).error,'thread_task_mismatch');
  const bad=partial(w,f.current.taskId);bad.extras[0].quantity='5 kg';assert.equal((await w.ws.execute('record_partial_stock_update',bad)).ok,false);assert.equal(agentHash(w.ws.records),before);
  assert.equal((await w.ws.execute('record_partial_stock_update',{...partial(w,f.current.taskId),evidence:[{messageKey:'@999',quote:'Garam masala'}]})).ok,false);assert.equal(agentHash(w.ws.records),before);
});

test('closed owner window does not discard a reviewed need or fabricate a successful owner send',async t=>{
  const f=await fixture(t);f.advance(25*60*60*1000);const w=f.work('cook','Garam masala khatam hai.');
  const update=await w.ws.execute('record_partial_stock_update',{...partial(w,f.current.taskId),cookQuestion:null});assert.equal(update.ok,true);assert.equal(update.ownerDeliveryBlocked,true);assert.equal(update.ownerMessageId,null);
  await f.save(w);assert.equal(f.state().records.filter(r=>r.kind==='need').length,1);assert.equal((f.state().records.find(r=>r.id===f.current.threadId)!.answers as any[]).length,1);
});

test('an unchanged repair preserves an already staged partial answer and its return version',async t=>{
  const f=await fixture(t),w=f.work('cook','Garam masala khatam hai.');
  await w.ws.execute('record_partial_stock_update',partial(w,f.current.taskId));
  const again=await w.ws.execute('record_thread_response',{threadId:f.current.threadId,relation:'unchanged',summary:'Already captured this partial answer.',evidence:w.evidence});
  assert.equal(again.ok,true);assert.equal(again.alreadyAssessed,true);assert.equal((w.ws.records.find(r=>r.id===f.current.threadId)!.answers as any[]).length,1);w.ws.validateBundle();
  const revised=await w.ws.execute('record_partial_stock_update',{...partial(w,f.current.taskId),ownerMessage:'Garam masala needs restocking; other stock is still being clarified.'});assert.equal(revised.ok,true);
  assert.equal(w.ws.changesArray.filter(r=>r.kind==='message'&&r.recipientRole==='owner').length,1);
  assert.equal(w.ws.changesArray.find(r=>r.kind==='message'&&r.recipientRole==='owner')!.text,'Garam masala needs restocking; other stock is still being clarified.');
});

test('reserved completion steps finish a small reviewed partial update instead of exhausting all tool rounds',async t=>{
  const f=await fixture(t),w=f.work('cook','Yeh theek hai aur garam masala khatam hai.');let rounds=0,sawReserve=false;
  const model=async(_c:unknown,r:AgentRequest)=>{
    if(r.instructions.startsWith('You are Pimi\'s independent')){const data=JSON.parse(String(r.input[0].content));const direct=data.proposedMessages.find((m:any)=>m.recipientRole==='cook');assert.equal(direct.speakerRelation,'current_speaker');return approve(r);}
    const reserve=r.input.some(i=>i.role==='user'&&String(i.content).includes('"finishMode":"reviewed_partial"'));
    if(!reserve){rounds++;return rounds===1?result('',[{type:'function_call',name:'record_need',call_id:'initial-need',arguments:JSON.stringify({id:null,name:'garam masala',quantity:'',status:'needed',evidence:w.evidence})}]):result('',[{type:'function_call',name:'get_context',call_id:`read-${rounds}`,arguments:JSON.stringify({domain:'tasks',query:''})}]);}
    assert.equal(r.tools?.some(t=>t.name==='prepare_shopping'),false);sawReserve=true;
    if(rounds++===8)return result('',[{type:'function_call',name:'record_partial_stock_update',call_id:'partial',arguments:JSON.stringify(partial(w,f.current.taskId))}]);
    return result(JSON.stringify({goal:'Preserve shortage and clarify remaining stock',message:'',taskId:f.current.taskId,waitingOn:'cook',replyDecision:{mode:'reply',reason:'Clarification is already staged.'}}));
  };
  const agent=new Coordinator(f.store,f.roles,()=>azure,f.voice,model);await agent.handle(w.event);
  assert.equal(sawReserve,true);assert.ok(f.store.events.some(e=>e.kind==='coordination_partial_finish'));assert.ok(f.store.has('reply_complete',w.event.key!));assert.equal(f.state().records.filter(r=>r.kind==='need').length,1);
});
