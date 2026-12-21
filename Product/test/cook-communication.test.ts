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
import {initializeAgent,agentState,agentHash,commitAgent} from '../src/agent-state.ts';
import type {AgentRecord,MessageDraft} from '../src/agent-state.ts';
import {AgentWorkspace} from '../src/agent-tools.ts';
import {ownerStockDecision,effectiveShopping,cookContactIssues,cookCommunicationPolicy,cookTaskContactAllowed,cookReviewState} from '../src/cook-communication.ts';
import {threadProgress,threadPolicy} from '../src/coordination-threads.ts';
import {ThreadSupervisor} from '../src/thread-supervisor.ts';
import {Coordinator} from '../src/coordinator.ts';
import {VoiceReply} from '../src/voice-reply.ts';
import {AzureReply} from '../src/ai-reply.ts';
import type {RuntimeConfig} from '../src/config.ts';
import type {AgentRequest,AgentResult} from '../src/agent-model.ts';
const contactChecks={cookContactUseful:true,ownerScopeSettled:true,cookMessageConcise:true,ownerStockAuthorityRespected:true,silenceOrDeferralAppropriate:true,issues:[]};
const threadChecks={requestsTracked:true,responsesMatched:true,returnObligationsHandled:true,closureSupported:true,issues:[]};
const goalChecks={handoffSufficient:true,extrasHandled:true,purchaseStateAccurate:true,participantsInformed:true,repetitionAppropriate:true,currentWorkRelevant:true,responseConcise:true,issues:[]};
const azure={enabled:true,endpoint:'https://fixture.openai.azure.com/openai/v1/',deployment:'fixture',apiKey:'fixture'};
const result=(text:string,output:Record<string,unknown>[]=[]):AgentResult=>({status:'completed',text,output,durationMs:1});
async function fixture(t:TestContext){
  const root=mkdtempSync(join(tmpdir(),'pimi-cook-policy-')),store=new Journal(join(root,'events.jsonl'));t.after(()=>{store.close();rmSync(root,{recursive:true,force:true});});
  const now=Math.floor(Date.now()/1000)*1000,config:RuntimeConfig={accessToken:'fixture',appSecret:'fixture',verifyToken:'fixture',phoneNumberId:'10001',wabaId:'10002',graphVersion:'v25.0',allowedSenders:['10000000001']};
  const roles=new ParticipantRoles(store,()=>config,()=>now);await roles.initialize();await roles.bindCook('10000000002',true);
  await new Kitchen(store,roles,()=>azure).initialize(initialHousehold,defaultRules,[['D1','Chilli paneer'],['D2','Veg fried rice'],['D3','Egg fried rice']].map(([id,name])=>({id,name,kind:'meal' as const,category:'dinner' as const,status:'enabled' as const,version:1,evidence:'fixture'})));await initializeAgent(store,roles,initialHousehold);
  let serial=0;const state=()=>agentState(store.events,initialHousehold)!;
  const work=(role:'owner'|'cook',text:string)=>{const id=`source-${++serial}`,message={id,from:role==='owner'?'10000000001':'10000000002',type:'text',text:{body:text},timestamp:String(now/1000)};
    const event=store.append({kind:'message_received',key:`10001:${id}`,phoneNumberId:'10001',message,...roles.stamp(message)});return {event,evidence:[{messageKey:event.key!,quote:text}],ws:new AgentWorkspace(state(),event,[{key:event.key!,role,text,at:event.at,status:'current'}],roles,new Date(now).toISOString())};};
  const save=async(w:ReturnType<typeof work>)=>{w.ws.validateBundle();const id=`review-${++serial}`;await store.append({kind:'coordination_review',key:id,householdId:initialHousehold,status:'approved',stateRevision:w.ws.before.revision,draftHash:agentHash(w.ws.changesArray),threadPolicy,cookCommunicationPolicy,
    verdict:{verdict:'approve',issues:[],threadChecks,cookContactChecks:contactChecks}});await commitAgent(store,w.ws.before,w.ws.changesArray,`commit-${serial}`,{reviewId:id,threadPolicy,cookCommunicationPolicy});await store.append({kind:'reply_complete',key:w.event.key});};
  for(const role of ['owner','cook'] as const){const w=work(role,'Hi');await save(w);}
  const delivered=async(m:MessageDraft)=>{for(const part of m.recipientRole==='cook'?['text','audio']:['text']){const id=`delivered-${++serial}`;await store.append({kind:'coordination_send_result',key:`${m.id}:${part}`,status:'accepted',messageId:id});await store.append({kind:'message_status',key:id,status:{id,status:'delivered'}});}await store.append({kind:'coordination_delivery',key:m.id,householdId:initialHousehold,status:'accepted'});};
  const phase=(id:string)=>threadProgress(state().records.find(r=>r.id===id)!,state().records,store.events,localDate(new Date(now).toISOString(),'Asia/Kolkata'),{owner:roles.active('owner')?.bindingKey,cook:roles.active('cook')?.bindingKey});
  async function seed(stage:'stock_pending'|'shopping_ready'|'ordered'){
    const o=work('owner','Chilli paneer and veg fried rice tomorrow. Paneer 200 g, rice 300 g, veggies 100 g. Complete list.');
    const start=await o.ws.execute('start_task',{goal:'Coordinate dinner',date:addDays(localDate(new Date(now).toISOString(),'Asia/Kolkata'),1),categories:['dinner'],mealIds:['D1','D2'],evidence:o.evidence});const taskId=(start.task as AgentRecord).id;
    await o.ws.execute('set_task_ingredients',{taskId,mode:'replace',items:[{name:'paneer',quantity:'200 g',evidence:o.evidence},{name:'rice',quantity:'300 g',evidence:o.evidence},{name:'veggies',quantity:'100 g',evidence:o.evidence}],confirmed:true,catalogAction:'save_usual',evidence:o.evidence});
    const handoff=o.ws.draft('cook','The dinner and stock request.',taskId,[],'stock_check',{replyTo:null,request:{threadId:null,goal:'Report stock and other needs',expiresOn:null}});const stockThread=o.ws.records.find(r=>r.kind==='thread')!.id;await save(o);await delivered(handoff);
    if(stage==='stock_pending')return {taskId,stockThread,orderThread:''};
    const c=work('cook','Rice is available. Paneer and veggies are missing. No extras, checking complete.');
    await c.ws.execute('report_stock',{taskId,items:[{name:'rice',quantity:'',state:'available',evidence:c.evidence}],checkComplete:true,evidence:c.evidence});await c.ws.execute('record_additional_purchases',{taskId,status:'none',evidence:c.evidence});await c.ws.execute('prepare_shopping',{taskId,ownerAcceptsCurrentStock:false,evidence:c.evidence});
    await c.ws.execute('record_thread_response',{threadId:stockThread,relation:'complete',summary:'Rice is available; paneer and veggies need buying.',evidence:c.evidence});
    const list=c.ws.draft('owner','The purchase list and order question.',taskId,[],'shopping',{replyTo:stockThread,request:{threadId:null,goal:'Report actual ordering to cook',expiresOn:null}});const orderThread=c.ws.records.filter(r=>r.kind==='thread').at(-1)!.id;await save(c);await delivered(list);
    if(stage==='ordered'){const w=work('owner','Everything needed is ordered.');await w.ws.execute('record_order',{taskId,all:true,itemNames:[],evidence:w.evidence});await w.ws.execute('record_thread_response',{threadId:orderThread,relation:'complete',summary:'All purchases ordered.',evidence:w.evidence});const m=w.ws.draft('cook','The purchase update.',taskId,[],'order_update',{replyTo:orderThread,request:null});await save(w);await delivered(m);}
    return {taskId,stockThread,orderThread};
  }
  return {store,roles,state,work,save,delivered,phase,seed,voice:new VoiceReply(store,()=>({enabled:false,apiKey:'fixture',voiceId:'fixture',voiceName:'fixture',sttModel:'fixture',ttsModel:'fixture'}),()=>config,new AzureReply(store,()=>azure))};
}

test('linked amendment preserves old order history, retained dishes and corrected purchases without premature cook instructions',async t=>{
  const f=await fixture(t),seed=await f.seed('ordered'),original=structuredClone(f.state().records.find(r=>r.id===seed.taskId)!);
  const w=f.work('owner','I forgot to order veggies. Keep chilli paneer; I am deciding what rice dish to use.');
  const amended=await w.ws.execute('amend_task',{baseTaskId:seed.taskId,mealIds:['D1','D2'],settled:false,summary:'Owner choosing the rice replacement.',evidence:w.evidence});assert.equal(amended.ok,true);const taskId=(amended.task as AgentRecord).id;
  assert.equal((await w.ws.execute('correct_order_report',{taskId,notOrderedItemNames:['veggies'],reason:'Owner corrected the report.',evidence:w.evidence})).ok,true);
  assert.equal((await w.ws.execute('correct_order_report',{taskId,notOrderedItemNames:['veggies'],reason:'Repeated correction.',evidence:w.evidence})).alreadyRecorded,true);
  assert.throws(()=>w.ws.draft('cook','A premature complete change.',taskId,[],'notification'),/settle_owner_plan/);await f.save(w);
  const parent=f.state().records.find(r=>r.id===seed.taskId)!;assert.deepEqual(parent.orderReports,original.orderReports);assert.deepEqual(parent.shopping,original.shopping);assert.equal(effectiveShopping(parent).find(i=>i.name==='veggies').state,'needed');
  const change=f.work('owner','Keep chilli paneer and use egg fried rice. Remove veggies, add eggs. Rest stays the same and all ingredients are available. No stock check needed.');
  const reused=await change.ws.execute('amend_task',{baseTaskId:seed.taskId,mealIds:['D1','D3'],settled:true,summary:'Only the rice component changes.',evidence:change.evidence});assert.equal((reused.task as AgentRecord).id,taskId);
  await change.ws.execute('set_task_ingredients',{taskId,mode:'remove',items:[{name:'veggies',quantity:'',evidence:change.evidence}],confirmed:false,catalogAction:'once',evidence:change.evidence});
  await change.ws.execute('set_task_ingredients',{taskId,mode:'append',items:[{name:'eggs',quantity:'',evidence:change.evidence}],confirmed:true,catalogAction:'once',evidence:change.evidence});
  const decision=await change.ws.execute('record_owner_stock_decision',{taskId,decision:'all_available',summary:'Owner confirms availability and waives checking.',evidence:change.evidence});assert.equal(decision.ok,true);
  const current=change.ws.records.find(r=>r.id===taskId)!;assert.deepEqual(current.mealIds,['D1','D3']);assert.deepEqual((current.items as any[]).map(i=>i.name),['paneer','rice','eggs']);assert.equal(current.stockComplete,false);assert.equal((current.shopping as any[]).every(i=>i.state==='available'),true);
  assert.equal((current.priorPurchases as any[]).find(i=>i.name==='paneer').state,'ordered');assert.equal((current.priorPurchases as any[]).find(i=>i.name==='veggies').state,'needed');
  assert.throws(()=>change.ws.draft('cook','Check stock again.',taskId,[],'stock_check',{replyTo:null,request:{threadId:null,goal:'Stock again',expiresOn:null}}),/owner_waived/);
  change.ws.draft('cook','A brief final rice substitution, keeping the other dish.',taskId,[],'notification',{replyTo:null,request:null});await f.save(change);
  assert.deepEqual(f.state().records.find(r=>r.id===seed.taskId)!.mealIds,original.mealIds);assert.equal(f.state().records.filter(r=>r.kind==='recipe').length,1);assert.equal(f.phase(seed.stockThread).phase,'resolved');
});

test('owner stock waiver is version bound, cancels the actual request, and never fabricates cook verification',async t=>{
  const f=await fixture(t),seed=await f.seed('stock_pending'),w=f.work('owner','I know all the ingredients are available. No stock check.');
  const decision=await w.ws.execute('record_owner_stock_decision',{taskId:seed.taskId,decision:'all_available',summary:'Owner accepts availability.',evidence:w.evidence});assert.equal(decision.ok,true);await f.save(w);
  const task=f.state().records.find(r=>r.id===seed.taskId)!;assert.equal(task.stockComplete,false);assert.deepEqual(task.stock,[]);assert.equal(ownerStockDecision(task).reportedBy,'owner');assert.equal(f.phase(seed.stockThread).phase,'cancelled');
  assert.equal((task.additionalPurchasesCheck as any).status,'waived_by_owner');assert.equal(task.additionalPurchases,undefined);
  const same=f.work('owner','The same list is confirmed.');await same.ws.execute('set_task_ingredients',{taskId:seed.taskId,mode:'confirm',items:[],confirmed:true,catalogAction:'keep',evidence:same.evidence});
  const confirmed=same.ws.records.find(r=>r.id===seed.taskId)!;assert.ok((confirmed.shopping as any[]).length);assert.ok((confirmed.shopping as any[]).every(i=>i.state==='available'));assert.equal(confirmed.waitingOn,'none');await f.save(same);
  const change=f.work('owner','Add carrot 1. Complete list.');await change.ws.execute('set_task_ingredients',{taskId:seed.taskId,mode:'append',items:[{name:'carrot',quantity:'1',evidence:change.evidence}],confirmed:true,catalogAction:'once',evidence:change.evidence});
  const changed=change.ws.records.find(r=>r.id===seed.taskId)!;assert.equal(ownerStockDecision(changed),null);assert.equal(cookTaskContactAllowed(changed,'stock_check'),true);
  const c=f.work('cook','Skip all checks.');assert.equal((await c.ws.execute('record_owner_stock_decision',{taskId:seed.taskId,decision:'all_available',summary:'Cook cannot issue owner waiver.',evidence:c.evidence})).ok,false);
});

test('partial cook returns can be deferred without supervisor spam; a completed newer answer still reaches cook',async t=>{
  const f=await fixture(t),seed=await f.seed('shopping_ready'),w=f.work('owner','I will decide and order later.');
  await w.ws.execute('record_thread_response',{threadId:seed.orderThread,relation:'partial',summary:'Owner has not ordered yet.',evidence:w.evidence});
  assert.equal((await w.ws.execute('set_cook_update_disposition',{threadId:seed.orderThread,disposition:'defer',reason:'No cook action until owner orders.',evidence:w.evidence})).ok,true);await f.save(w);
  assert.equal(f.phase(seed.orderThread).phase,'deferred');let calls=0;const supervisor=new ThreadSupervisor(f.store,f.roles,{handle:async()=>{calls++;}});await supervisor.tick();await supervisor.tick();assert.equal(calls,0);
  const full=f.work('owner','Everything is ordered now.');await full.ws.execute('record_order',{taskId:seed.taskId,all:true,itemNames:[],evidence:full.evidence});await full.ws.execute('record_thread_response',{threadId:seed.orderThread,relation:'complete',summary:'All purchases ordered.',evidence:full.evidence});
  const m=full.ws.draft('cook','A useful completed-order update.',seed.taskId,[],'order_update',{replyTo:seed.orderThread,request:null});await f.save(full);await f.delivered(m);assert.equal(f.phase(seed.orderThread).phase,'resolved');
});

test('cook deferral cannot suppress an answer owed to the owner or an already completed answer',async t=>{
  const f=await fixture(t),seed=await f.seed('stock_pending'),w=f.work('cook','I have partly checked.');await w.ws.execute('record_thread_response',{threadId:seed.stockThread,relation:'partial',summary:'Partial stock update.',evidence:w.evidence});await f.save(w);
  const owner=f.work('owner','Wait.');assert.equal((await owner.ws.execute('set_cook_update_disposition',{threadId:seed.stockThread,disposition:'defer',reason:'Wrong direction.',evidence:owner.evidence})).ok,false);
});

test('cook stock update retains a brief acknowledgement and the owner return without an editing pass',async t=>{
  const f=await fixture(t),seed=await f.seed('stock_pending'),input=f.work('cook','All ingredients are available. No extras, checking complete.');let step=0;
  const model=async(_c:unknown,r:AgentRequest)=>{
    if(r.instructions.startsWith('You are Pimi\'s independent')){const data=JSON.parse(String(r.input[0].content));assert.equal(data.replyDecision.mode,'silent');return result(JSON.stringify({verdict:'approve',repairTarget:'messages',issues:[],conversationChecks:goalChecks,threadChecks,cookContactChecks:contactChecks,
      messageChecks:data.proposedMessages.map((m:any)=>({messageId:m.id,recipientRole:m.recipientRole,languageCorrect:true,directAddressCorrect:true,meaningPreserved:true,confirmationAppropriate:true,issues:[]}))}));}
    if(step++===0)return result('',[
      {type:'function_call',name:'report_stock',call_id:'stock',arguments:JSON.stringify({taskId:seed.taskId,items:['paneer','rice','veggies'].map(name=>({name,quantity:'',state:'available',evidence:input.evidence})),checkComplete:true,evidence:input.evidence})},
      {type:'function_call',name:'record_additional_purchases',call_id:'extras',arguments:JSON.stringify({taskId:seed.taskId,status:'none',evidence:input.evidence})},
      {type:'function_call',name:'record_thread_response',call_id:'record',arguments:JSON.stringify({threadId:seed.stockThread,relation:'complete',summary:'All ingredients available; no extras.',evidence:input.evidence})}]);
    if(step===2)return result('',[{type:'function_call',name:'propose_message',call_id:'owner',arguments:JSON.stringify({recipientRole:'owner',taskId:seed.taskId,purpose:'notification',text:'The cook reports everything is available.',buttons:[],coordination:{replyTo:seed.stockThread,request:null}})}]);
    return result(JSON.stringify({goal:'Return stock report',message:'Theek hai, shukriya.',taskId:seed.taskId,waitingOn:'none',replyDecision:{mode:'reply',reason:'Acknowledge the report and return its answer to owner.'}}));
  };
  const before=f.state().records.filter(r=>r.kind==='message'&&r.recipientRole==='cook').length;
  const agent=new Coordinator(f.store,f.roles,()=>azure,f.voice,model);
  await agent.handle(input.event);
  assert.equal(f.state().records.filter(r=>r.kind==='message'&&r.recipientRole==='cook').length,before+1);assert.equal(f.store.has('reply_complete',input.event.key!),true);
  assert.equal(f.state().records.findLast(r=>r.kind==='message'&&r.recipientRole==='cook')?.text,'Theek hai, shukriya.');
  assert.ok(f.state().records.some(r=>r.kind==='message'&&r.recipientRole==='owner'&&r.sourceKey===input.event.key));
  assert.ok(!f.store.events.some(e=>e.kind==='model_attempt'&&['cook_instruction_edit','coordination_reviewer'].includes(String(e.purpose))));
});

test('historical contact receipts need complete checks to count as approved',()=>{
  assert.ok(cookContactIssues({}).length);assert.equal(cookContactIssues({cookContactChecks:contactChecks}).length,0);
  assert.ok(cookContactIssues({cookContactChecks:{...contactChecks,ownerScopeSettled:false}}).length);
});

test('review projection distinguishes current owner availability and corrected orders from untouched historical reports',async t=>{
  const f=await fixture(t),seed=await f.seed('ordered'),w=f.work('owner','Veggies were not ordered.');await w.ws.execute('correct_order_report',{taskId:seed.taskId,notOrderedItemNames:['veggies'],reason:'Corrected report.',evidence:w.evidence});await f.save(w);
  const snapshot=agentHash(f.state().records),view=cookReviewState(f.state().records).find(r=>r.id===seed.taskId) as any;
  assert.equal(view.shopping.find((i:any)=>i.name==='veggies').state,'needed');assert.equal(view.orderedItems.includes('veggies'),false);assert.ok(view.historicalOrderReports.length);
  assert.equal('stockComplete' in view,false);assert.equal(view.stockResolution.cookVerified,true);assert.equal(agentHash(f.state().records),snapshot);
});

test('a revised cook draft replaces the earlier same-turn instruction even when its purpose label changes',async t=>{
  const f=await fixture(t),seed=await f.seed('stock_pending'),w=f.work('owner','Use the settled plan.');
  const first=w.ws.draft('cook','An earlier staged correction.',seed.taskId,[],'urgent_correction',{replyTo:null,request:null});
  const second=w.ws.draft('cook','The revised useful instruction.',seed.taskId,[],'notification',{replyTo:null,request:null});
  assert.equal(w.ws.changesArray.filter(r=>r.kind==='message'&&r.recipientRole==='cook').length,1);assert.equal(w.ws.records.some(r=>r.id===first.id),false);assert.ok(w.ws.records.some(r=>r.id===second.id));w.ws.validateBundle();
});

test('later cook observations update individual items after an owner claim without forcing a full stock check',async t=>{
  const f=await fixture(t),seed=await f.seed('stock_pending'),owner=f.work('owner','All ingredients are available, skip checking.');
  await owner.ws.execute('record_owner_stock_decision',{taskId:seed.taskId,decision:'all_available',summary:'Owner availability claim.',evidence:owner.evidence});await f.save(owner);
  const cook=f.work('cook','Actually paneer is missing.');await cook.ws.execute('report_stock',{taskId:seed.taskId,items:[{name:'paneer',quantity:'',state:'needed',evidence:cook.evidence}],checkComplete:false,evidence:cook.evidence});
  const shopping=await cook.ws.execute('prepare_shopping',{taskId:seed.taskId,ownerAcceptsCurrentStock:false,evidence:cook.evidence});assert.equal(shopping.ok,true);
  assert.equal((shopping.task as any).shopping.find((i:any)=>i.name==='paneer').state,'needed');assert.equal((shopping.task as any).shopping.find((i:any)=>i.name==='rice').state,'available');await f.save(cook);
  const updated=f.work('owner','I found the paneer; every ingredient is available now.');await updated.ws.execute('record_owner_stock_decision',{taskId:seed.taskId,decision:'all_available',summary:'Fresh owner observation.',evidence:updated.evidence});
  assert.ok((updated.ws.records.find(r=>r.id===seed.taskId)!.shopping as any[]).every(i=>i.state==='available'));
});
