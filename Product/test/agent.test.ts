import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {TestContext} from 'node:test';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Journal} from '../src/journal.ts';
import {ParticipantRoles} from '../src/participants.ts';
import {Kitchen} from '../src/kitchen.ts';
import {defaultRules,initialHousehold,household} from '../src/households.ts';
import {initializeAgent,agentState,commitAgent} from '../src/agent-state.ts';
import type {AgentRecord} from '../src/agent-state.ts';
import {AgentWorkspace} from '../src/agent-tools.ts';
import type {SourceTurn} from '../src/agent-tools.ts';
import {Coordinator} from '../src/coordinator.ts';
import {AgentDelivery} from '../src/agent-delivery.ts';
import {AgentReminders} from '../src/agent-reminders.ts';
import {callAgent} from '../src/agent-model.ts';
import type {AgentRequest,AgentResult} from '../src/agent-model.ts';
import {VoiceReply} from '../src/voice-reply.ts';
import {AzureReply} from '../src/ai-reply.ts';
import type {RuntimeConfig,AzureConfig} from '../src/config.ts';
import {TypingActivity} from '../src/typing.ts';
import {Receiver} from '../src/webhook.ts';
import {coordinationContext,purchaseView} from '../src/coordination-context.ts';
const owner='10000000001',cook='10000000002';
const config:RuntimeConfig={accessToken:'fixture',appSecret:'x'.repeat(32),verifyToken:'fixture',phoneNumberId:'10001',wabaId:'10002',graphVersion:'v25.0',allowedSenders:[owner]};
const azure:AzureConfig={endpoint:'https://fixture.openai.azure.com/openai/v1/',apiKey:'fixture',deployment:'fixture',enabled:true};
const result=(text:string,output:Record<string,unknown>[]=[]):AgentResult=>({status:'completed',text,output:output.map(call=>{
  if(call.type==='function_call'&&call.name==='propose_message'){const args=JSON.parse(String(call.arguments));args.coordination??={replyTo:null,request:['stock_check','meal_choices'].includes(args.purpose)?{threadId:null,goal:'Coordinate the requested task',expiresOn:null}:null};return {...call,arguments:JSON.stringify(args)};}return call;
}),durationMs:1});
async function fixture(t:TestContext){
  const root=mkdtempSync(join(process.env.KITCHEN_TEST_TMPDIR||tmpdir(),'pimi-agent-'));const store=new Journal(join(root,'events.jsonl'));
  t.after(()=>{store.close();rmSync(root,{recursive:true,force:true});});
  let now=Math.floor(Date.now()/1000)*1000,serial=0;const roles=new ParticipantRoles(store,()=>config,()=>now);await roles.initialize();await roles.bindCook(cook,true);
  const kitchen=new Kitchen(store,roles,()=>azure);await kitchen.initialize(initialHousehold,defaultRules,[{id:'B01',kind:'meal',version:1,status:'enabled',name:'Moong chilla',category:'breakfast',evidence:'fixture'},
    {id:'L01',kind:'meal',version:1,status:'enabled',name:'Fish curry',category:'lunch',evidence:'fixture'}]);
  const legacy=structuredClone(household(store.events));await initializeAgent(store,roles,initialHousehold);
  const receive=(from:string,text:string,type='text')=>{const id=`msg-${++serial}`,message={id,from,type,text:{body:text},timestamp:String(now/1000)};
    return store.append({kind:'message_received',key:`10001:${id}`,phoneNumberId:'10001',...roles.stamp(message),message});};
  for(const person of [owner,cook]){const e=receive(person,'Hi');store.append({kind:'reply_complete',key:e.key});}
  const work=(from:string,text:string)=>{const event=receive(from,text);const source:SourceTurn={key:event.key!,role:from===owner?'owner':'cook',text,at:event.at,status:'current'};
    return {event,ws:new AgentWorkspace(agentState(store.events,initialHousehold)!,event,[source],roles,new Date(now).toISOString()),evidence:[{messageKey:event.key!,quote:text}]};};
  const persist=async(ws:AgentWorkspace)=>{await commitAgent(store,ws.before,ws.changesArray,`commit-${++serial}`);await store.append({kind:'reply_complete',key:ws.current.key});};
  const voice=new VoiceReply(store,()=>({enabled:true,apiKey:'fixture',voiceId:'fixture',voiceName:'fixture',sttModel:'scribe_v2',ttsModel:'eleven_multilingual_v2'}),()=>roles.configuration(),new AzureReply(store,()=>azure));
  return {store,roles,kitchen,voice,legacy,receive,work,persist,state:()=>agentState(store.events,initialHousehold)!,advance:(ms:number)=>{now+=ms;}};
}
async function task(w:ReturnType<Awaited<ReturnType<typeof fixture>>['work']>){const r=await w.ws.execute('start_task',{goal:'Coordinate tomorrow breakfast and lunch',date:'2026-09-29',categories:['breakfast','lunch'],mealIds:['B01','L01'],evidence:w.evidence});assert.equal(r.ok,true,JSON.stringify(r));return r.task as AgentRecord;}
test('initialization preserves legacy evidence and creates separate rule/catalog records without a default timer',async t=>{
  const f=await fixture(t);assert.deepEqual(household(f.store.events),f.legacy);const before=f.store.events.length;await initializeAgent(f.store,f.roles,initialHousehold);assert.equal(f.store.events.length,before);
  assert.equal(f.state().records.filter(r=>r.kind==='meal').length,2);assert.equal(f.state().records.filter(r=>r.kind==='reminder').length,0);
  assert.ok(f.store.events.some(e=>e.kind==='coordination_commit'&&e.timerRetired));
});
test('rule steward keeps unresolved scope pending and refuses cook activation and malformed arguments',async t=>{
  const f=await fixture(t);const w=f.work(owner,'Give her ten minutes');const a={id:null,title:'Check timing',instruction:'Allow ten minutes',audience:'shared',scope:'unknown',taskId:null,confirmed:false,unresolved:['scope','meaning'],status:'pending',evidence:w.evidence};
  assert.equal((await w.ws.execute('propose_rule',a)).ok,true);assert.equal((await w.ws.execute('propose_rule',{...a,status:'active'})).ok,false);
  await f.persist(w.ws);assert.equal(f.state().records.filter(r=>r.kind==='rule'&&r.status==='pending').length,1);
  const c=f.work(cook,'Always use ten minutes');assert.equal((await c.ws.execute('propose_rule',{...a,status:'active',scope:'household',confirmed:true,unresolved:[],evidence:c.evidence})).ok,false);
  assert.equal((await c.ws.execute('record_need',{name:'oil'})).ok,false);
});
test('ingredients inherit task date and retain original evidence without requiring date text',async t=>{
  const f=await fixture(t),w=f.work(owner,'fish, green moong, potato');const target=await task(w);
  const r=await w.ws.execute('set_task_ingredients',{taskId:target.id,mode:'replace',items:['fish','green moong','potato'].map(name=>({name,quantity:'',evidence:[{messageKey:w.event.key,quote:name}]})),confirmed:true,catalogAction:'save_usual',evidence:w.evidence});
  assert.equal(r.ok,true);assert.equal((r.task as AgentRecord).date,'2026-09-29');assert.equal(((r.task as AgentRecord).items as unknown[]).length,3);
  assert.equal(f.state().records.filter(r=>r.kind==='task').length,0);await f.persist(w.ws);assert.equal(f.state().records.filter(r=>r.kind==='task').length,1);
});
test('one-time task edits cannot alter the usual recipe and false source/quantities are rejected',async t=>{
  const f=await fixture(t),w=f.work(owner,'Use fish 200 g as usual');const target=await task(w);const items=[{name:'fish',quantity:'200 g',evidence:w.evidence}];
  assert.equal((await w.ws.execute('set_usual_ingredients',{id:null,mealIds:['B01','L01'],items,status:'active',evidence:w.evidence})).ok,true);
  const recipe=w.ws.records.find(r=>r.kind==='recipe')!;await w.ws.execute('use_usual_ingredients',{taskId:target.id,recipeId:recipe.id,version:recipe.version,confirmed:false,evidence:w.evidence});
  assert.equal(w.ws.records.find(r=>r.id===target.id)?.ingredientsConfirmed,false);
  const bad=await w.ws.execute('set_task_ingredients',{taskId:target.id,mode:'replace',items:[{name:'fish',quantity:'900 g',evidence:w.evidence}],confirmed:true,catalogAction:'keep',evidence:w.evidence});assert.equal(bad.ok,false);
  assert.equal((recipe.items as any[])[0].quantity,'200 g');
  assert.equal((await w.ws.execute('record_need',{id:null,name:'oil',quantity:'',status:'needed',evidence:[{messageKey:'foreign',quote:'oil'}]})).ok,false);
});
test('shopping combines household needs and stock; only owner order reports complete it',async t=>{
  const f=await fixture(t),w=f.work(owner,'fish 200 g, potato 2');const target=await task(w);
  await w.ws.execute('set_task_ingredients',{taskId:target.id,mode:'replace',items:[{name:'fish',quantity:'200 g',evidence:w.evidence},{name:'potato',quantity:'2',evidence:w.evidence}],confirmed:true,catalogAction:'save_usual',evidence:w.evidence});await f.persist(w.ws);
  const c=f.work(cook,'potato is available, mustard oil 1 litre missing, checking complete');
  assert.equal((await c.ws.execute('record_need',{id:null,name:'mustard oil',quantity:'1 litre',status:'needed',evidence:c.evidence})).ok,true);
  await c.ws.execute('report_stock',{taskId:target.id,items:[{name:'potato',quantity:'',state:'available',evidence:c.evidence}],checkComplete:true,evidence:c.evidence});
  const shopping=await c.ws.execute('prepare_shopping',{taskId:target.id,ownerAcceptsCurrentStock:false,evidence:c.evidence});assert.equal(shopping.ok,true);
  assert.equal(((shopping.task as AgentRecord).shopping as any[]).filter(i=>i.state==='needed').length,2);
  assert.equal((await c.ws.execute('record_order',{taskId:target.id,all:true,itemNames:[],evidence:c.evidence})).ok,false);await f.persist(c.ws);
  const o=f.work(owner,'I ordered the fish');await o.ws.execute('record_order',{taskId:target.id,all:false,itemNames:['fish'],evidence:o.evidence});assert.equal(o.ws.records.find(r=>r.id===target.id)?.status,'waiting');await f.persist(o.ws);
  const all=f.work(owner,'I have ordered everything else too');await all.ws.execute('record_order',{taskId:target.id,all:true,itemNames:[],evidence:all.evidence});assert.equal(all.ws.records.find(r=>r.id===target.id)?.status,'completed');
});
test('coordinator stages native tool calls, then commits the exact natural reply',async t=>{
  const f=await fixture(t);let n=0;const current=f.receive(cook,'sarson ka tel khatam hai');
  const model=async(_c:AzureConfig,r:AgentRequest)=>{
    if(n++===0)return result('',[{type:'function_call',call_id:'need',name:'record_need',arguments:JSON.stringify({id:null,name:'mustard oil',quantity:'',status:'needed',evidence:[{messageKey:current.key,quote:'sarson ka tel khatam hai'}]})}]);
    assert.ok(r.input.some(i=>i.type==='function_call_output'));return result(JSON.stringify({goal:'Record household oil shortage',message:'Haan, sarson ka tel note kar liya. Agli shopping list mein shamil kar dungi.',taskId:null,waitingOn:'none'}));};
  const agent=new Coordinator(f.store,f.roles,()=>azure,f.voice,model);await agent.handle(current);
  assert.equal(f.state().records.filter(r=>r.kind==='need').length,1);assert.equal(f.state().records.filter(r=>r.kind==='message').length,1);
  const calls=n;await agent.handle(current);assert.equal(n,calls);assert.ok(f.store.has('reply_complete',current.key!));
});
test('sender enforces owner text-only and cook text/audio, and does not resend after recovery',async t=>{
  const f=await fixture(t);const opened=f.receive(cook,'open');f.store.append({kind:'reply_complete',key:opened.key});const w=f.work(owner,'coordinate');w.ws.draft('owner','I will check with your cook.',null);w.ws.draft('cook','Sarson ka tel chahiye, samajh gayi.',null);await f.persist(w.ws);
  let text=0,audio=0,tts=0;const send=new AgentDelivery(f.store,f.roles,{prepareNotice:async(_key,_source,body)=>{tts++;assert.match(body,/Sarson/);return {mediaId:'voice',artifactId:'fixture'};}},
    async()=>{text++;return {status:'accepted',messageId:`text-${text}`};},async()=>{audio++;return {status:'accepted',messageId:'voice'};});
  await send.drain();await send.drain();assert.equal(text,2);assert.equal(audio,1);assert.equal(tts,1);
  assert.equal(f.store.events.filter(e=>e.kind==='coordination_send_attempt'&&e.participantRole==='owner'&&e.part==='audio').length,0);
});
test('scheduled follow-up requires an explicit reviewed record; no default ten-minute action exists',async t=>{
  const f=await fixture(t);let calls=0;const scheduler=new AgentReminders(f.store,f.roles,{handle:async e=>{calls++;assert.ok(e.wake);}});
  f.advance(600001);await scheduler.tick();assert.equal(calls,0);
  const w=f.work(owner,'Check back with the cook in ten minutes today');const target=await task(w);
  await w.ws.execute('schedule_followup',{taskId:target.id,recipientRole:'cook',delayMinutes:10,purpose:'Ask if stock checking is complete',evidence:w.evidence});await f.persist(w.ws);
  await scheduler.tick();assert.equal(calls,0);f.advance(600001);await scheduler.tick();await scheduler.tick();assert.equal(calls,1);
});
test('native adapter handles tool-only responses and supplies credentials only in transport headers',async()=>{
  const request:AgentRequest={model:'fixture',instructions:'Read state',input:[{role:'user',content:'hello'}],max_output_tokens:300,reasoning:{effort:'none'},store:false};
  const r=await callAgent(azure,request,async(_url,init)=>{assert.ok(!String(init?.body).includes('api-key'));return new Response(JSON.stringify({status:'completed',output:[{type:'function_call',call_id:'one',name:'get_context',arguments:'{}'}]}));});
  assert.equal(r.status,'completed');assert.equal(r.output.length,1);assert.equal(r.text,'');
});

test('accepting ingredients closes the matching open question and clears stale progress, but leaves rule questions open',async t=>{
  const f=await fixture(t),w=f.work(owner,'fish 200g');const target=await task(w);
  await w.ws.execute('update_task',{taskId:target.id,mealIds:null,status:'waiting',waitingOn:'owner',note:'Ingredient list is still needed',evidence:w.evidence});
  await w.ws.execute('record_question',{id:null,targetId:target.id,question:'Which ingredients?',topic:'ingredients',waitingOn:'owner',status:'open',evidence:w.evidence});
  await w.ws.execute('record_question',{id:null,targetId:target.id,question:'Today or future?',topic:'rule_scope',waitingOn:'owner',status:'open',evidence:w.evidence});
  await w.ws.execute('set_task_ingredients',{taskId:target.id,mode:'replace',items:[{name:'fish',quantity:'200g',evidence:w.evidence}],confirmed:true,catalogAction:'save_usual',evidence:w.evidence});
  assert.equal(w.ws.records.find(r=>r.kind==='question'&&r.topic==='ingredients')?.status,'answered');
  assert.equal(w.ws.records.find(r=>r.kind==='question'&&r.topic==='rule_scope')?.status,'open');
  assert.equal(w.ws.records.find(r=>r.id===target.id)?.note,'');
});
test('button formatting preserves full meal text while fitting Meta labels; premature stock request is blocked',async t=>{
  const f=await fixture(t),w=f.work(owner,'choose tomorrow meals');const target=await task(w);
  const draft=w.ws.draft('owner','Choose moong dal chilla for breakfast tomorrow',target.id,[{title:'Moong dal chilla breakfast tomorrow',action:'select_meal',targetId:target.id,value:'B01'}],'meal_choices');
  assert.ok(draft.buttons[0].title.length<=20);assert.match(draft.text,/breakfast tomorrow/);
  assert.throws(()=>w.ws.draft('cook','Stock check kijiye',target.id,[],'stock_check'));
});

test('verified button selection is applied before reasoning and cannot be replaced with a different inferred dish',async t=>{
  const f=await fixture(t),w=f.work(owner,'show tomorrow options');
  const started=await w.ws.execute('start_task',{goal:'Choose meals',date:'2026-09-29',categories:['breakfast','lunch'],mealIds:[],evidence:w.evidence});
  const target=started.task as AgentRecord;const menu=w.ws.draft('owner','Choose breakfast: Moong chilla',target.id,[{title:'Moong chilla',action:'select_meal',targetId:target.id,value:'B01'}],'meal_choices');await f.persist(w.ws);
  await new AgentDelivery(f.store,f.roles,{prepareNotice:async()=>{throw new Error('No voice');}},undefined,undefined,async()=>({status:'accepted',messageId:'menu-native'})).drain();
  const message={id:'native-tap',from:owner,type:'interactive',timestamp:String(f.roles.now()/1000),context:{id:'menu-native'},interactive:{type:'button_reply',button_reply:{id:menu.buttons[0].id,title:menu.buttons[0].title}}};
  const current=f.store.append({kind:'message_received',key:'10001:native-tap',phoneNumberId:'10001',...f.roles.stamp(message),message});
  const model=async(_c:AzureConfig,r:AgentRequest)=>{
    const brief=JSON.parse(String(r.input[0].content));assert.equal(brief.interactionApplication.ok,true);
    return result(JSON.stringify({goal:'Acknowledge breakfast selection',message:'Moong chilla for tomorrow. Please choose lunch next.',taskId:target.id,waitingOn:'owner'}));};
  await new Coordinator(f.store,f.roles,()=>azure,f.voice,model).handle(current);
  assert.deepEqual(f.state().records.find(r=>r.id===target.id)?.mealIds,['B01']);
  const protectedWork=f.work(owner,'a different interpretation');protectedWork.ws.requiredSelection={taskId:target.id,mealId:'B01'};
  assert.equal((await protectedWork.ws.execute('update_task',{taskId:target.id,mealIds:['L01'],status:'active',waitingOn:'owner',note:'wrong',evidence:protectedWork.evidence})).ok,false);
});

test('shared ingredient facts do not expose another participant raw evidence or private rules',async t=>{
  const f=await fixture(t),w=f.work(owner,'fish 200g. PRIVATE_OWNER_COMMENT');const target=await task(w);
  await w.ws.execute('set_task_ingredients',{taskId:target.id,mode:'replace',items:[{name:'fish',quantity:'200g',evidence:w.evidence}],confirmed:true,catalogAction:'save_usual',evidence:w.evidence});
  const rule=await w.ws.execute('propose_rule',{id:null,title:'Private preference',instruction:'PRIVATE_OWNER_RULE',audience:'owner',scope:'household',taskId:null,confirmed:true,unresolved:[],status:'active',evidence:w.evidence});
  await f.persist(w.ws);const c=f.work(cook,'fish available');
  const visible=JSON.stringify([c.ws.context('tasks'),c.ws.context('meals'),c.ws.context('rules')]);
  assert.ok(visible.includes('fish'));assert.ok(!visible.includes('PRIVATE_OWNER_COMMENT'));assert.ok(!visible.includes('PRIVATE_OWNER_RULE'));
  const attempt=await c.ws.execute('propose_rule',{id:(rule.rule as AgentRecord).id,title:'Change',instruction:'changed',audience:'shared',scope:'unknown',taskId:null,confirmed:false,unresolved:['scope'],status:'pending',evidence:c.evidence});
  assert.equal(attempt.ok,false);
});
test('consecutive ingredient messages are one source-attributed batch and are not processed twice',async t=>{
  const f=await fixture(t),first=f.receive(owner,'Only breakfast tomorrow.'),second=f.receive(owner,'Fish 200g. This is the complete list.');let step=0,calls=0;
  const model=async(_c:AzureConfig,r:AgentRequest)=>{
    calls++;
    const brief=JSON.parse(String(r.input[0].content));assert.equal(brief.incomingBatch.length,2);
    if(step++===0)return result('',[{type:'function_call',call_id:'task',name:'start_task',arguments:JSON.stringify({goal:'Plan breakfast',date:'2026-09-29',categories:['breakfast'],mealIds:['B01'],evidence:[{messageKey:first.key,quote:'Only breakfast tomorrow.'}]})}]);
    const output=r.input.findLast(i=>i.type==='function_call_output');const target=output?JSON.parse(String(output.output)).task:undefined;
    if(step===2)return result('',[{type:'function_call',call_id:'items',name:'set_task_ingredients',arguments:JSON.stringify({taskId:target.id,mode:'replace',items:[{name:'Fish',quantity:'200g',evidence:[{messageKey:second.key,quote:'Fish 200g.'}]}],confirmed:true,catalogAction:'save_usual',evidence:[{messageKey:second.key,quote:'This is the complete list.'}]})}]);
    return result(JSON.stringify({goal:'Accept complete list',message:'The complete breakfast list is fish, 200g.',taskId:target.id,waitingOn:'cook'}));
  };
  const admitted:string[][]=[];const agent=new Coordinator(f.store,f.roles,()=>azure,f.voice,model);agent.inputsProcessing=events=>{admitted.push(events.map(e=>e.key!));};
  await agent.handle(first);const before=calls;await agent.handle(second);
  assert.deepEqual(admitted,[[first.key,second.key]]);
  assert.equal(calls,before);assert.ok(f.store.has('reply_complete',first.key!));assert.ok(f.store.has('reply_complete',second.key!));
  assert.equal(f.state().records.filter(r=>r.kind==='message').length,1);assert.equal((f.state().records.find(r=>r.kind==='task')?.items as unknown[]).length,1);
});
test('an input arriving during generation invalidates the old draft and replans the combined turn',async t=>{
  const f=await fixture(t),first=f.receive(owner,'First thought');let arrived=false;
  const model=async(_c:AzureConfig,r:AgentRequest)=>{
    if(!arrived){arrived=true;f.receive(owner,'Actually, use the newer thought');return result(JSON.stringify({goal:'Old',message:'OLD_REPLY',taskId:null,waitingOn:'owner'}));}
    assert.equal(JSON.parse(String(r.input[0].content)).incomingBatch.length,2);
    return result(JSON.stringify({goal:'Respond to latest clarification',message:'NEW_REPLY',taskId:null,waitingOn:'owner'}));
  };
  const admitted:string[][]=[];const agent=new Coordinator(f.store,f.roles,()=>azure,f.voice,model);agent.inputsProcessing=events=>{admitted.push(events.map(e=>e.key!));};await agent.handle(first);
  assert.deepEqual(admitted.map(keys=>keys.length),[1,2]);
  const messages=f.state().records.filter(r=>r.kind==='message');assert.equal(messages.length,1);assert.equal(messages[0].text,'NEW_REPLY');
  assert.ok(f.store.events.some(e=>e.kind==='coordination_replan'));
});

test('receiver/coordinator feedback reads every initial or newly joined batch member with one chat activity',async t=>{
  for(const late of [false,true])await t.test(late?'cook messages joining during generation':'owner messages already pending',async t=>{
    const f=await fixture(t),from=late?cook:owner;let serial=0,arrived=false,modelCalls=0;
    const receive=()=>{const id=`wamid.feedback${++serial}`,message={id,from,type:'text',text:{body:`kitchen update ${serial}`},timestamp:String(Math.floor(f.roles.now()/1000))};
      return f.store.append({kind:'message_received',key:`10001:${id}`,phoneNumberId:'10001',message,...f.roles.stamp(message)});};
    const first=receive();if(!late)receive();const reads:string[]=[],pulses:string[]=[];
    const feedback=new TypingActivity(f.roles,async(_c,id)=>{pulses.push(id);return {status:'accepted'};},async(_c,id)=>{reads.push(id);return {status:'accepted'};});
    const model=async(_c:AzureConfig,r:AgentRequest)=>{modelCalls++;
      if(late&&!arrived){arrived=true;receive();receive();}
      return result(JSON.stringify({goal:'Acknowledge updates',message:late?'Aapki baat samajh gayi.':'I have your updates.',taskId:null,waitingOn:'none'}));};
    const agent=new Coordinator(f.store,f.roles,()=>azure,f.voice,model);agent.inputsProcessing=events=>feedback.acknowledge(events);
    const receiver=new Receiver(f.store,()=>f.roles.configuration(),undefined,undefined,{enabled:()=>true},f.roles);
    receiver.processingActivity=e=>feedback.begin(e);receiver.agentHandler=e=>agent.handle(e);
    try{
      await receiver.drain();const calls=modelCalls;await receiver.drain();await agent.handle(first);await feedback.close();
      assert.equal(modelCalls,calls);assert.equal(reads.length,late?3:2);assert.equal(new Set(reads).size,reads.length);
      assert.equal(pulses.length,1);assert.equal(f.store.pending().length,0);assert.equal(f.state().records.filter(r=>r.kind==='message').length,1);
      assert.equal(f.store.events.filter(e=>e.kind==='read_receipt_result'&&e.status==='accepted').length,reads.length);
    }finally{await feedback.close();}
  });
});

test('an optional per-batch feedback failure cannot block coordinator completion',async t=>{
  const f=await fixture(t),first=f.receive(owner,'A kitchen update');
  const agent=new Coordinator(f.store,f.roles,()=>azure,f.voice,async()=>result(JSON.stringify({goal:'Acknowledge',message:'I have your update.',taskId:null,waitingOn:'none'})));
  agent.inputsProcessing=()=>{throw Error('Feedback unavailable');};await agent.handle(first);
  assert.equal(f.store.has('reply_complete',first.key!),true);
});

test('the owner can cancel a follow-up without cancelling its task',async t=>{
  const f=await fixture(t),w=f.work(owner,'Remind the cook in ten minutes');const target=await task(w);
  const scheduled=await w.ws.execute('schedule_followup',{taskId:target.id,recipientRole:'cook',delayMinutes:10,purpose:'Check stock progress',evidence:w.evidence});await f.persist(w.ws);
  const cancel=f.work(owner,'Cancel that reminder, keep the meal plan');
  assert.equal((await cancel.ws.execute('cancel_followup',{reminderId:(scheduled.reminder as AgentRecord).id,evidence:cancel.evidence})).ok,true);await f.persist(cancel.ws);
  f.advance(600001);let wakes=0;await new AgentReminders(f.store,f.roles,{handle:async()=>{wakes++;}}).tick();
  assert.equal(wakes,0);assert.notEqual(f.state().records.find(r=>r.id===target.id)?.status,'cancelled');
});

test('a reviewed but date-stale message is not sent as a current-day request',async t=>{
  const f=await fixture(t),w=f.work(owner,'show the plan');const message=w.ws.draft('owner','Tomorrow we can make the selected meal.',null);message.renderDate='2000-01-01';await f.persist(w.ws);
  let sends=0;await new AgentDelivery(f.store,f.roles,{prepareNotice:async()=>{throw new Error('No audio');}},async()=>{sends++;return {status:'accepted'};}).drain();
  assert.equal(sends,0);assert.equal(f.store.events.find(e=>e.kind==='coordination_delivery'&&e.key===message.id)?.status,'blocked');
});

test('historical task context remains retrievable for late updates with explicit temporal relevance',async t=>{
  const f=await fixture(t),w=f.work(owner,'fish');const old=await task(w);await f.persist(w.ws);
  const later=f.work(owner,'For the earlier meal, the fish is available.');
  const found=later.ws.context('tasks',old.id) as any[];
  assert.equal(found.length,1);assert.equal(found[0].date,'2026-09-29');
  assert.equal(found[0].coordination.relevance.temporalScope,'past');
  assert.equal(found[0].coordination.relevance.defaultSummary,'history_unless_present_consequence');
  assert.equal(later.ws.changesArray.length,0);
});

test('coordination context provides actual meals, amounts, answered extras and delivery without private owner quotes',async t=>{
  const f=await fixture(t),w=f.work(owner,'Fish 200 g and moong 100 g. Complete usual list.');const target=await task(w);
  await w.ws.execute('set_task_ingredients',{taskId:target.id,mode:'replace',items:[{name:'fish',quantity:'200 g',evidence:w.evidence},{name:'moong',quantity:'100 g',evidence:w.evidence}],confirmed:true,catalogAction:'save_usual',evidence:w.evidence});
  const cookDraft=w.ws.draft('cook','A contextual message for the cook.',target.id,[],'stock_check');
  w.ws.draft('owner','OWNER_PRIVATE_SENTENCE',target.id);await f.persist(w.ws);
  const c=f.work(cook,'Nothing else is needed.');await c.ws.execute('record_additional_purchases',{taskId:target.id,status:'none',evidence:c.evidence});await f.persist(c.ws);
  await f.store.append({kind:'coordination_send_result',key:`${cookDraft.id}:text`,householdId:initialHousehold,status:'accepted',messageId:'provider-synthetic'});
  await f.store.append({kind:'message_status',key:'delivery',status:{id:'provider-synthetic',status:'delivered'}});
  const context=coordinationContext(f.state().records,f.store.events,'cook',initialHousehold,target.id)[0];
  assert.deepEqual(context.selectedMeals.map(m=>m.name),['Moong chilla','Fish curry']);
  assert.deepEqual(context.ingredients.map(i=>i.quantity),['200 g','100 g']);assert.equal(context.additionalPurchases.status,'none');
  assert.equal(context.communications.length,1);assert.deepEqual(context.communications[0].parts[0].delivery,['delivered']);
  assert.ok(!JSON.stringify(context).includes('OWNER_PRIVATE_SENTENCE'));assert.ok(!JSON.stringify(context).includes('Complete usual list'));
  assert.equal(f.state().records.filter(r=>r.kind==='recipe').length,1);
});

test('full and partial orders retain item snapshots and suppress duplicate cook notices without removing recipe items',async t=>{
  const f=await fixture(t),w=f.work(owner,'fish 200 g, potato 2');const target=await task(w);
  await w.ws.execute('set_task_ingredients',{taskId:target.id,mode:'replace',items:[{name:'fish',quantity:'200 g',evidence:w.evidence},{name:'potato',quantity:'2',evidence:w.evidence}],confirmed:true,catalogAction:'save_usual',evidence:w.evidence});await f.persist(w.ws);
  const c=f.work(cook,'Both are needed. Mustard oil 1 litre is also needed. Checking complete.');
  await c.ws.execute('record_need',{id:null,name:'mustard oil',quantity:'1 litre',status:'needed',evidence:c.evidence});
  await c.ws.execute('record_additional_purchases',{taskId:target.id,status:'reported',evidence:c.evidence});
  await c.ws.execute('report_stock',{taskId:target.id,items:[],checkComplete:true,evidence:c.evidence});await c.ws.execute('prepare_shopping',{taskId:target.id,ownerAcceptsCurrentStock:false,evidence:c.evidence});await f.persist(c.ws);
  const partial=f.work(owner,'Fish is ordered.');const p=await partial.ws.execute('record_order',{taskId:target.id,all:false,itemNames:['fish'],evidence:partial.evidence});assert.equal(p.ok,true);
  assert.deepEqual(purchaseView(p.task as AgentRecord).toOrder.map(i=>i.name),['potato','mustard oil']);
  const notice=partial.ws.draft('cook','A generated partial-order update.',target.id,[],'order_update');await f.persist(partial.ws);
  const repeated=f.work(owner,'Fish is ordered, as mentioned.');const again=await repeated.ws.execute('record_order',{taskId:target.id,all:false,itemNames:['fish'],evidence:repeated.evidence});
  assert.equal(again.alreadyRecorded,true);const duplicate=repeated.ws.draft('cook','A differently worded duplicate update.',target.id,[],'order_update');
  assert.equal(duplicate.id,notice.id);assert.equal(duplicate.alreadyRepresented,true);assert.equal(repeated.ws.changesArray.length,0);await f.persist(repeated.ws);
  const full=f.work(owner,'The remaining items are ordered too.');const finished=await full.ws.execute('record_order',{taskId:target.id,all:true,itemNames:[],evidence:full.evidence});assert.equal(finished.ok,true);
  const tsk=finished.task as AgentRecord;assert.equal(tsk.status,'completed');assert.equal(purchaseView(tsk).toOrder.length,0);
  assert.deepEqual((tsk.orderReports as any[]).map(r=>r.items.map((i:any)=>i.name)),[['fish'],['potato','mustard oil']]);
  const done=full.ws.draft('cook','A newly generated complete-order update.',target.id,[],'order_update');assert.notEqual(done.id,notice.id);await f.persist(full.ws);
  const retry=f.work(owner,'Everything is ordered.');await retry.ws.execute('record_order',{taskId:target.id,all:true,itemNames:[],evidence:retry.evidence});
  assert.equal(retry.ws.draft('cook','Another duplicate.',target.id,[],'order_update').id,done.id);await f.persist(retry.ws);
  assert.equal((f.state().records.find(r=>r.kind==='recipe')!.items as any[]).length,2);
  assert.equal(f.state().records.find(r=>r.kind==='need')!.status,'ordered');
  const next=f.work(owner,'Plan a new meal with fish 200 g and potato 2.');const newTask=await next.ws.execute('start_task',{goal:'New meal',date:'2026-10-03',categories:['breakfast'],mealIds:['B01'],evidence:next.evidence});
  await next.ws.execute('set_task_ingredients',{taskId:(newTask.task as AgentRecord).id,mode:'replace',items:[{name:'fish',quantity:'200 g',evidence:next.evidence}],confirmed:true,catalogAction:'once',evidence:next.evidence});
  const shopping=await next.ws.execute('prepare_shopping',{taskId:(newTask.task as AgentRecord).id,ownerAcceptsCurrentStock:true,evidence:next.evidence});
  assert.deepEqual((shopping.purchaseView as any).toOrder.map((i:any)=>i.name),['fish']);
  assert.equal((shopping.purchaseView as any).alreadyOrdered[0].name,'mustard oil');
});

test('an ordered need cannot be silently reopened; a received need permits a genuinely new future shortage',async t=>{
  const f=await fixture(t),o=f.work(owner,'Mustard oil 1 litre is ordered.');
  const created=await o.ws.execute('record_need',{id:null,name:'mustard oil',quantity:'1 litre',status:'ordered',evidence:o.evidence});await f.persist(o.ws);
  const c=f.work(cook,'Mustard oil is still needed.');const blocked=await c.ws.execute('record_need',{id:null,name:'mustard oil',quantity:'',status:'needed',evidence:c.evidence});assert.equal(blocked.ok,false);await f.persist(c.ws);
  const delivered=f.work(cook,'Mustard oil arrived.');await delivered.ws.execute('record_need',{id:(created.need as AgentRecord).id,name:'mustard oil',quantity:'',status:'received',evidence:delivered.evidence});await f.persist(delivered.ws);
  const fresh=f.work(cook,'Mustard oil finished again.');const newNeed=await fresh.ws.execute('record_need',{id:null,name:'mustard oil',quantity:'',status:'needed',evidence:fresh.evidence});
  assert.equal(newNeed.ok,true);assert.notEqual((newNeed.need as AgentRecord).id,(created.need as AgentRecord).id);
});
