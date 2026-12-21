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
import {threadProgress,threadContext,threadPolicy,threadReviewIssues,linkedMessages} from '../src/coordination-threads.ts';
import {ThreadSupervisor} from '../src/thread-supervisor.ts';
import {Coordinator} from '../src/coordinator.ts';
import {VoiceReply} from '../src/voice-reply.ts';
import {AzureReply} from '../src/ai-reply.ts';
import type {RuntimeConfig} from '../src/config.ts';
import type {AgentRequest,AgentResult} from '../src/agent-model.ts';

const checks={requestsTracked:true,responsesMatched:true,returnObligationsHandled:true,closureSupported:true,issues:[]};
const goalChecks={handoffSufficient:true,extrasHandled:true,purchaseStateAccurate:true,participantsInformed:true,repetitionAppropriate:true,currentWorkRelevant:true,responseConcise:true,issues:[]};
const owner='10000000001',cook='10000000002';
const azure={enabled:true,endpoint:'https://fixture.openai.azure.com/openai/v1/',deployment:'fixture',apiKey:'fixture'};
const result=(text:string,output:Record<string,unknown>[]=[]):AgentResult=>({status:'completed',text,output,durationMs:1});
const approved=(r:AgentRequest)=>result(JSON.stringify({verdict:'approve',repairTarget:'messages',issues:[],conversationChecks:goalChecks,threadChecks:checks,
  cookContactChecks:{cookContactUseful:true,ownerScopeSettled:true,cookMessageConcise:true,ownerStockAuthorityRespected:true,silenceOrDeferralAppropriate:true,issues:[]},
  messageChecks:JSON.parse(String(r.input[0].content)).proposedMessages.map((m:MessageDraft)=>({messageId:m.id,recipientRole:m.recipientRole,languageCorrect:true,directAddressCorrect:true,meaningPreserved:true,confirmationAppropriate:true,issues:[]}))}));

async function fixture(t:TestContext){
  const root=mkdtempSync(join(tmpdir(),'pimi-threads-')),store=new Journal(join(root,'events.jsonl'));t.after(()=>{store.close();rmSync(root,{recursive:true,force:true});});
  let now=Math.floor(Date.now()/1000)*1000,serial=0;
  const config:RuntimeConfig={accessToken:'fixture',appSecret:'fixture',verifyToken:'fixture',phoneNumberId:'10001',wabaId:'10002',graphVersion:'v25.0',allowedSenders:[owner]};
  const roles=new ParticipantRoles(store,()=>config,()=>now);await roles.initialize();await roles.bindCook(cook,true);
  await new Kitchen(store,roles,()=>azure).initialize(initialHousehold,defaultRules,[{id:'B01',kind:'meal',version:1,name:'Poha',category:'breakfast',status:'enabled',evidence:'fixture'},
    {id:'L01',kind:'meal',version:1,name:'Dal',category:'lunch',status:'enabled',evidence:'fixture'}]);await initializeAgent(store,roles,initialHousehold);
  const state=()=>agentState(store.events,initialHousehold)!;
  const work=(role:'owner'|'cook',text:string,extra:Record<string,unknown>={})=>{const id=`wamid.thread${++serial}`,message={id,from:role==='owner'?owner:cook,type:'text',text:{body:text},timestamp:String(now/1000),...extra};
    const event=store.append({kind:'message_received',key:`10001:${id}`,phoneNumberId:'10001',message,...roles.stamp(message)});
    return {event,evidence:[{messageKey:event.key!,quote:text}],ws:new AgentWorkspace(state(),event,[{key:event.key!,role,text,at:event.at,status:'current'}],roles,new Date(now).toISOString())};};
  for(const role of ['owner','cook'] as const){const w=work(role,'Hello');store.append({kind:'reply_complete',key:w.event.key});}
  const save=async(w:ReturnType<typeof work>)=>{w.ws.validateBundle();const id=`review-${++serial}`;await store.append({kind:'coordination_review',key:id,householdId:initialHousehold,status:'approved',stateRevision:w.ws.before.revision,draftHash:agentHash(w.ws.changesArray),threadPolicy,verdict:{verdict:'approve',issues:[],threadChecks:checks}});
    await commitAgent(store,w.ws.before,w.ws.changesArray,`commit-${serial}`,{reviewId:id,threadPolicy});if(!store.has('reply_complete',w.event.key!))await store.append({kind:'reply_complete',key:w.event.key});};
  const deliver=async(message:MessageDraft,parts=message.recipientRole==='cook'?['text','audio']:['text'])=>{
    for(const part of parts){const old=store.events.find(e=>e.kind==='coordination_send_result'&&e.key===`${message.id}:${part}`),providerId=old?.messageId||`out-${++serial}`;if(!old){await store.append({kind:'coordination_send_attempt',key:`${message.id}:${part}`});await store.append({kind:'coordination_send_result',key:`${message.id}:${part}`,status:'accepted',messageId:providerId});}
      await store.append({kind:'message_status',key:`status-${serial}`,status:{id:providerId,status:'delivered'}});}
    await store.append({kind:'coordination_delivery',key:message.id,householdId:initialHousehold,status:parts.length===(message.recipientRole==='cook'?2:1)?'accepted':'incomplete'});
  };
  const progress=(id:string)=>threadProgress(state().records.find(r=>r.id===id)!,state().records,store.events,localDate(new Date(now).toISOString(),'Asia/Kolkata'),{owner:roles.active('owner')?.bindingKey,cook:roles.active('cook')?.bindingKey});
  const voice=new VoiceReply(store,()=>({enabled:false,apiKey:'fixture',voiceId:'fixture',voiceName:'fixture',sttModel:'fixture',ttsModel:'fixture'}),()=>config,new AzureReply(store,()=>azure));
  return {root,store,state,roles,work,save,deliver,progress,voice,advance:(ms:number)=>{now+=ms;},today:()=>localDate(new Date(now).toISOString(),'Asia/Kolkata')};
}
async function ask(f:Awaited<ReturnType<typeof fixture>>,role:'owner'|'cook'='owner',expiresOn:string|null=null){
  const w=f.work(role,'Please ask the other person for today’s arrival time.');
  const message=w.ws.draft(role==='owner'?'cook':'owner','A naturally worded timing question.',null,[],'notification',{replyTo:null,request:{threadId:null,goal:'Find the arrival time and inform the requester',expiresOn}});
  const thread=w.ws.records.find(r=>r.id===(message.threadLinks as any[])[0].threadId)!;await f.save(w);return {thread,message};
}

test('a standalone bidirectional question closes only when its answer reaches the original requester',async t=>{
  for(const role of ['owner','cook'] as const)await t.test(role,async t=>{
    const f=await fixture(t),q=await ask(f,role);assert.equal(f.state().records.filter(r=>r.kind==='task').length,0);await f.deliver(q.message);
    assert.equal(f.progress(q.thread.id).phase,'awaiting_answer');const w=f.work(role==='owner'?'cook':'owner','5 pm');
    assert.equal((await w.ws.execute('record_thread_response',{threadId:q.thread.id,relation:'complete',summary:'Arrival is at 5 pm today.',evidence:w.evidence})).ok,true);
    const reply=w.ws.draft(role,'A natural answer to the requester.',null,[],'notification',{replyTo:q.thread.id,request:null});await f.save(w);
    assert.equal(f.progress(q.thread.id).phase,'relay_pending');
    await f.store.append({kind:'coordination_send_result',key:`${reply.id}:text`,status:'accepted',messageId:'not-yet-delivered'});
    assert.notEqual(f.progress(q.thread.id).phase,'resolved');await f.deliver(reply);assert.equal(f.progress(q.thread.id).phase,'resolved');
  });
});

test('supervisor recovers a processed-but-unlinked reply using only the conversational coordinator',async t=>{
  const f=await fixture(t),q=await ask(f);await f.deliver(q.message);const answer=f.work('cook','5 pm');await f.store.append({kind:'reply_complete',key:answer.event.key});
  let rounds=0;const model=async(_c:unknown,r:AgentRequest)=>{
    if(r.instructions.startsWith('You are Pimi\'s independent'))return approved(r);
    const brief=JSON.parse(String(r.input[0].content));assert.ok(brief.coordinationThreads.some((x:any)=>x.id===q.thread.id));
    if(rounds++===0)return result('',[{type:'function_call',name:'record_thread_response',call_id:'answer',arguments:JSON.stringify({threadId:q.thread.id,relation:'complete',summary:'Arrival is at 5 pm today.',evidence:answer.evidence})}]);
    if(rounds===2)return result('',[{type:'function_call',name:'propose_message',call_id:'relay',arguments:JSON.stringify({recipientRole:'owner',taskId:null,purpose:'notification',text:'She plans to arrive at 5 pm today.',buttons:[],coordination:{replyTo:q.thread.id,request:null}})}]);
    return result(JSON.stringify({goal:'Return the arrival answer',message:'',taskId:null,waitingOn:'none'}));
  };
  const supervisor=new ThreadSupervisor(f.store,f.roles,new Coordinator(f.store,f.roles,()=>azure,f.voice,model));await supervisor.tick();
  const replies=linkedMessages(f.state().records,q.thread.id,'answer',1);assert.equal(replies.length,1);assert.equal(replies[0].recipientRole,'owner');
  assert.equal(f.progress(q.thread.id).phase,'relay_pending');const calls=rounds;await supervisor.tick();assert.equal(rounds,calls);
  await f.deliver(replies[0]);await supervisor.tick();assert.equal(f.progress(q.thread.id).phase,'resolved');
  assert.equal(f.store.events.filter(e=>e.kind==='thread_supervisor_attempt').length,1);
});

test('partial and corrected answers retain versions; repeated unchanged answers do not create another relay',async t=>{
  const f=await fixture(t),q=await ask(f);await f.deliver(q.message);
  const partial=f.work('cook','I will confirm the exact time later.');await partial.ws.execute('record_thread_response',{threadId:q.thread.id,relation:'partial',summary:'Exact time is still pending.',evidence:partial.evidence});
  const p=partial.ws.draft('owner','She will confirm the time.',null,[],'notification',{replyTo:q.thread.id,request:null});await f.save(partial);await f.deliver(p);assert.equal(f.progress(q.thread.id).phase,'awaiting_answer');
  const full=f.work('cook','5 pm');await full.ws.execute('record_thread_response',{threadId:q.thread.id,relation:'complete',summary:'Arrival at 5 pm.',evidence:full.evidence});
  const final=full.ws.draft('owner','Arrival is now confirmed.',null,[],'notification',{replyTo:q.thread.id,request:null});await f.save(full);await f.deliver(final);assert.equal(f.progress(q.thread.id).phase,'resolved');
  const correction=f.work('cook','Correction, 6 pm.');await correction.ws.execute('record_thread_response',{threadId:q.thread.id,relation:'complete',summary:'Arrival changed to 6 pm.',evidence:correction.evidence});await f.save(correction);assert.equal(f.progress(q.thread.id).phase,'answer_ready');
  const unchanged=f.work('cook','Yes, 6 pm.');await unchanged.ws.execute('record_thread_response',{threadId:q.thread.id,relation:'unchanged',summary:'Same arrival time.',evidence:unchanged.evidence});await f.save(unchanged);
  assert.equal((f.state().records.find(r=>r.id===q.thread.id)!.answers as any[]).length,3);assert.equal(linkedMessages(f.state().records,q.thread.id,'answer',2)[0].id,final.id);
});

test('unrelated and ambiguous replies are assessed without false closure or repeated supervisor calls',async t=>{
  const f=await fixture(t),q=await ask(f);await f.deliver(q.message);
  const unrelated=f.work('cook','Mustard oil is finished.');await unrelated.ws.execute('record_thread_response',{threadId:q.thread.id,relation:'unrelated',summary:'Separate kitchen shortage, not an arrival answer.',evidence:unrelated.evidence});await f.save(unrelated);
  let calls=0;const supervisor=new ThreadSupervisor(f.store,f.roles,{handle:async()=>{calls++;}});await supervisor.tick();assert.equal(calls,0);
  const unclear=f.work('cook','Yes.');await unclear.ws.execute('record_thread_response',{threadId:q.thread.id,relation:'ambiguous',summary:'No time was supplied.',evidence:unclear.evidence});await f.save(unclear);await supervisor.tick();assert.equal(calls,0);assert.equal(f.progress(q.thread.id).phase,'needs_clarification');
  assert.equal((f.state().records.find(r=>r.id===q.thread.id)!.answers as any[]).length,0);
});

test('cook meal choices, stock handoff and order completion form linked obligations in both directions',async t=>{
  const f=await fixture(t),request=f.work('cook','What should I make for breakfast and lunch tomorrow?'),date=addDays(f.today(),1);
  const started=await request.ws.execute('start_task',{goal:'Coordinate both meals',date,categories:['breakfast','lunch'],mealIds:[],evidence:request.evidence});const task=(started.task as AgentRecord).id;
  const menu1=request.ws.draft('owner','Breakfast choices.',task,[{title:'Poha',action:'select_meal',targetId:task,value:'B01'}],'meal_choices',{replyTo:null,request:{threadId:null,goal:'Choose breakfast and inform cook',expiresOn:date}});
  const menu2=request.ws.draft('owner','Lunch choices.',task,[{title:'Dal',action:'select_meal',targetId:task,value:'L01'}],'meal_choices',{replyTo:null,request:{threadId:null,goal:'Choose lunch and inform cook',expiresOn:date}});
  const mealThread=request.ws.records.find(r=>r.kind==='thread')!;assert.equal(request.ws.records.filter(r=>r.kind==='thread').length,1);await f.save(request);await f.deliver(menu1);await f.deliver(menu2);
  const ownerTurn=f.work('owner','Poha and dal. Rice 100 g and lentils 50 g. Complete list.');
  await ownerTurn.ws.execute('update_task',{taskId:task,mealIds:['B01','L01'],status:'active',waitingOn:'cook',note:'Selections supplied.',evidence:ownerTurn.evidence});
  await ownerTurn.ws.execute('set_task_ingredients',{taskId:task,mode:'replace',items:[{name:'rice',quantity:'100 g',evidence:ownerTurn.evidence},{name:'lentils',quantity:'50 g',evidence:ownerTurn.evidence}],confirmed:true,catalogAction:'save_usual',evidence:ownerTurn.evidence});
  await ownerTurn.ws.execute('record_thread_response',{threadId:mealThread.id,relation:'complete',summary:'Poha and dal selected with the ingredient list.',evidence:ownerTurn.evidence});
  const handoff=ownerTurn.ws.draft('cook','Selected meals and ingredient stock request.',task,[],'stock_check',{replyTo:mealThread.id,request:{threadId:null,goal:'Report stock and other purchases to owner',expiresOn:date}});
  const stockThread=ownerTurn.ws.records.find(r=>r.kind==='thread'&&r.id!==mealThread.id)!;await f.save(ownerTurn);await f.deliver(handoff);assert.equal(f.progress(mealThread.id).phase,'resolved');assert.equal(f.progress(stockThread.id).phase,'awaiting_answer');
  const stock=f.work('cook','All ingredients are missing, no other purchases. Checking complete.');
  await stock.ws.execute('record_additional_purchases',{taskId:task,status:'none',evidence:stock.evidence});await stock.ws.execute('report_stock',{taskId:task,items:[],checkComplete:true,evidence:stock.evidence});await stock.ws.execute('prepare_shopping',{taskId:task,ownerAcceptsCurrentStock:false,evidence:stock.evidence});
  await stock.ws.execute('record_thread_response',{threadId:stockThread.id,relation:'complete',summary:'Both ingredients need buying; no extras.',evidence:stock.evidence});
  const shopping=stock.ws.draft('owner','The shopping proposal and request for order progress.',task,[],'shopping',{replyTo:stockThread.id,request:{threadId:null,goal:'Report the actual order so the cook knows',expiresOn:date}});
  const orderThread=stock.ws.records.find(r=>r.kind==='thread'&&![mealThread.id,stockThread.id].includes(r.id))!;await f.save(stock);await f.deliver(shopping);assert.equal(f.progress(stockThread.id).phase,'resolved');
  const order=f.work('owner','Everything is ordered.');await order.ws.execute('record_order',{taskId:task,all:true,itemNames:[],evidence:order.evidence});await order.ws.execute('record_thread_response',{threadId:orderThread.id,relation:'complete',summary:'All required purchases are ordered.',evidence:order.evidence});
  const notice=order.ws.draft('cook','A contextual order completion update.',task,[],'order_update',{replyTo:orderThread.id,request:null});await f.save(order);await f.deliver(notice);
  assert.equal(f.progress(orderThread.id).phase,'resolved');assert.equal(f.state().records.find(r=>r.id===task)!.status,'completed');
});

test('closed recipient windows retain an answer and resume only through the coordinator when the window opens',async t=>{
  const f=await fixture(t),q=await ask(f);await f.deliver(q.message);f.advance(25*60*60*1000);
  const reply=f.work('cook','5 pm tomorrow.');await reply.ws.execute('record_thread_response',{threadId:q.thread.id,relation:'complete',summary:'Arrival tomorrow at 5 pm.',evidence:reply.evidence});await f.save(reply);
  let calls=0;const supervisor=new ThreadSupervisor(f.store,f.roles,{handle:async()=>{calls++;}});await supervisor.tick();assert.equal(calls,0);
  assert.ok(f.store.events.some(e=>e.kind==='coordination_thread_progress'&&e.reason==='requester_window_closed'));
  const opened=f.work('owner','Any update?');await f.save(opened);await supervisor.tick();assert.equal(calls,1);await supervisor.tick();assert.equal(calls,1);
});

test('partial delivery is not resolved and is not blindly replayed by the supervisor',async t=>{
  const f=await fixture(t),q=await ask(f,'cook');await f.deliver(q.message);const response=f.work('owner','5 pm');await response.ws.execute('record_thread_response',{threadId:q.thread.id,relation:'complete',summary:'Arrival at 5 pm.',evidence:response.evidence});
  const relay=response.ws.draft('cook','A return answer.',null,[],'notification',{replyTo:q.thread.id,request:null});await f.save(response);await f.deliver(relay,['text']);
  let calls=0;await new ThreadSupervisor(f.store,f.roles,{handle:async()=>{calls++;}}).tick();assert.equal(calls,0);assert.equal(f.progress(q.thread.id).phase,'relay_blocked');
});

test('expiry, cancellation and replaced bindings cannot close or retarget an old thread',async t=>{
  const f=await fixture(t),q=await ask(f,'owner',f.today());await f.deliver(q.message);f.advance(24*60*60*1000);assert.equal(f.progress(q.thread.id).phase,'expired');
  const late=f.work('cook','5 pm');assert.equal((await late.ws.execute('record_thread_response',{threadId:q.thread.id,relation:'complete',summary:'A late answer.',evidence:late.evidence})).ok,false);await f.save(late);
  const fresh=await ask(f);const cancel=f.work('owner','Cancel that question.');await cancel.ws.execute('cancel_thread',{threadId:fresh.thread.id,evidence:cancel.evidence});await f.save(cancel);assert.equal(f.progress(fresh.thread.id).phase,'cancelled');
  const replacement=await ask(f);await f.roles.bindCook('10000000003',true);assert.equal(f.progress(replacement.thread.id).reason,'participant_binding_changed');
  const context=threadContext(f.state().records,f.store.events,initialHousehold,'cook',f.today(),{owner:f.roles.active('owner')?.bindingKey,cook:f.roles.active('cook')?.bindingKey});assert.equal(context.some(x=>x.id===replacement.thread.id),false);
});

test('historical thread review cannot be represented by generic approval',()=>{
  assert.ok(threadReviewIssues({}).length);assert.equal(threadReviewIssues({threadChecks:checks}).length,0);
  assert.ok(threadReviewIssues({threadChecks:{...checks,returnObligationsHandled:false}}).length);
});

test('a new question cannot reuse a completed answer or silently extend the old request scope',async t=>{
  const f=await fixture(t),q=await ask(f,'owner',f.today());await f.deliver(q.message);
  const answered=f.work('cook','5 pm');await answered.ws.execute('record_thread_response',{threadId:q.thread.id,relation:'complete',summary:'Arrival at 5 pm.',evidence:answered.evidence});
  const reply=answered.ws.draft('owner','She will arrive at 5 pm.',null,[],'notification',{replyTo:q.thread.id,request:null});await f.save(answered);await f.deliver(reply);
  const next=f.work('owner','Ask about tomorrow morning instead.');
  const bad=await next.ws.execute('propose_message',{recipientRole:'cook',taskId:null,purpose:'notification',text:'Can you come tomorrow morning?',buttons:[],coordination:{replyTo:null,request:{threadId:q.thread.id,goal:'Confirm tomorrow morning',expiresOn:addDays(f.today(),1)}}});
  assert.equal(bad.ok,false);assert.equal(bad.error,'thread_already_answered_start_new_request');assert.equal(next.ws.changesArray.length,0);
  const good=await next.ws.execute('propose_message',{recipientRole:'cook',taskId:null,purpose:'notification',text:'Can you come tomorrow morning?',buttons:[],coordination:{replyTo:null,request:{threadId:null,goal:'Confirm tomorrow morning',expiresOn:addDays(f.today(),1)}}});
  assert.equal(good.ok,true);await f.save(next);assert.equal(f.state().records.filter(r=>r.kind==='thread').length,2);
  const newer=f.state().records.filter(r=>r.kind==='thread').at(-1)!;assert.notEqual(f.progress(newer.id).phase,'resolved');
});

test('a failed response stays visibly blocked without an automatic repeat model attempt',async t=>{
  const f=await fixture(t),q=await ask(f);await f.deliver(q.message);const failed=f.work('cook','5 pm');await f.store.append({kind:'reply_skipped',key:failed.event.key,reason:'coordinator_requires_review'});
  let calls=0;await new ThreadSupervisor(f.store,f.roles,{handle:async()=>{calls++;}}).tick();assert.equal(calls,0);assert.equal(f.progress(q.thread.id).reason,'response_processing_failed');
  const fresh=f.work('cook','I confirm 5 pm.');await fresh.ws.execute('record_thread_response',{threadId:q.thread.id,relation:'complete',summary:'Arrival at 5 pm.',evidence:fresh.evidence});await f.save(fresh);assert.equal(f.progress(q.thread.id).phase,'answer_ready');
});

test('quoted replies target the correct open thread and cannot be assigned to another question',async t=>{
  const f=await fixture(t),a=await ask(f),b=await ask(f);await f.deliver(a.message);await f.deliver(b.message);
  const provider=f.store.events.find(e=>e.kind==='coordination_send_result'&&e.key===`${b.message.id}:text`)!.messageId;
  const reply=f.work('cook','5 pm',{context:{id:provider}});const context=reply.ws.context('threads') as any[];
  assert.equal(context.find(x=>x.id===b.thread.id).quoted,true);assert.equal(context.find(x=>x.id===a.thread.id).quoted,false);
  const wrong=await reply.ws.execute('record_thread_response',{threadId:a.thread.id,relation:'complete',summary:'Arrival at 5 pm.',evidence:reply.evidence});assert.equal(wrong.error,'quoted_reply_targets_different_thread');
  assert.equal((await reply.ws.execute('record_thread_response',{threadId:b.thread.id,relation:'complete',summary:'Arrival at 5 pm.',evidence:reply.evidence})).ok,true);
});

test('old unresolved threads survive the context cap and exact-ID retrieval can reach older history',async t=>{
  const f=await fixture(t),q=await ask(f),records=[...f.state().records];
  for(let i=0;i<50;i++)records.push({...q.thread,id:`historical-${i}`,status:'cancelled',answers:[{version:1,complete:true,summary:'Historical answer.',sourceKeys:[],at:'2000-01-01'}]});
  const bindings={owner:f.roles.active('owner')?.bindingKey,cook:f.roles.active('cook')?.bindingKey};
  const current=threadContext(records,f.store.events,initialHousehold,'owner',f.today(),bindings);assert.equal(current.length,30);assert.equal(current[0].id,q.thread.id);
  assert.equal(threadContext(records,f.store.events,initialHousehold,'owner',f.today(),bindings,undefined,'historical-49')[0].id,'historical-49');
});

test('review can refine an uncommitted answer without overwriting a committed source interpretation',async t=>{
  const f=await fixture(t),q=await ask(f),w=f.work('cook','5 pm');
  await w.ws.execute('record_thread_response',{threadId:q.thread.id,relation:'complete',summary:'An imprecise staged summary.',evidence:w.evidence});
  await w.ws.execute('record_thread_response',{threadId:q.thread.id,relation:'complete',summary:'Cook arrives at 5 pm.',evidence:w.evidence});
  const thread=w.ws.records.find(r=>r.id===q.thread.id)!;assert.equal((thread.answers as any[]).length,1);assert.equal((thread.answers as any[])[0].version,1);await f.save(w);
  const replay=new AgentWorkspace(f.state(),w.event,[{key:w.event.key!,role:'cook',text:'5 pm',at:w.event.at,status:'current'}],f.roles,new Date(f.roles.now()).toISOString());
  const result=await replay.execute('record_thread_response',{threadId:q.thread.id,relation:'complete',summary:'Cannot rewrite committed history.',evidence:w.evidence});assert.equal(result.alreadyAssessed,true);assert.equal(replay.changesArray.length,0);
});
