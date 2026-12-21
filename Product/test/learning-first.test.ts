import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {TestContext} from 'node:test';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Journal} from '../src/journal.ts';
import {ParticipantRoles} from '../src/participants.ts';
import type {RuntimeConfig,AzureConfig} from '../src/config.ts';
import {commitHouse,defaultRules,initialHousehold,household} from '../src/households.ts';
import {agentState,initializeAgent,commitAgent,agentHash} from '../src/agent-state.ts';
import type {AgentRecord,MessageDraft} from '../src/agent-state.ts';
import {AgentWorkspace} from '../src/agent-tools.ts';
import {memoryBrief,memoryTimestamp,normalizeMemoryTopic} from '../src/learned-memory.ts';
import {localDate} from '../src/households.ts';
import {MemoryLearner} from '../src/memory-learner.ts';
import {TrialHouseholds,initializePreferences} from '../src/trial-households.ts';
import {participantPreferences} from '../src/participant-preferences.ts';
import {AgentDelivery} from '../src/agent-delivery.ts';
import {Coordinator} from '../src/coordinator.ts';
import {ThreadSupervisor} from '../src/thread-supervisor.ts';
import {threadPolicy} from '../src/coordination-threads.ts';
import {pendingMessages} from '../src/store.ts';
import type {AgentRequest,AgentResult} from '../src/agent-model.ts';
import type {VoiceReply} from '../src/voice-reply.ts';
import {Receiver} from '../src/webhook.ts';

const config:RuntimeConfig={accessToken:'fixture',appSecret:'fixture',verifyToken:'fixture',phoneNumberId:'10001',wabaId:'10002',graphVersion:'v25.0',allowedSenders:['10000000001']};
const azure:AzureConfig={endpoint:'https://fixture.openai.azure.com/openai/v1/',apiKey:'fixture',deployment:'fixture',enabled:true};
const output=(value:unknown):AgentResult=>({status:'completed',text:JSON.stringify(value),output:[],durationMs:1});
const approve=(r:AgentRequest)=>output({verdict:'approve',repairTarget:'messages',issues:[],messageChecks:JSON.parse(String(r.input[0].content)).proposedMessages.map((m:MessageDraft)=>({messageId:m.id,recipientRole:m.recipientRole,languageCorrect:true,directAddressCorrect:true,meaningPreserved:true,confirmationAppropriate:true,issues:[]})),
  conversationChecks:{handoffSufficient:true,extrasHandled:true,purchaseStateAccurate:true,participantsInformed:true,repetitionAppropriate:true,currentWorkRelevant:true,responseConcise:true,issues:[]},threadChecks:{requestsTracked:true,responsesMatched:true,returnObligationsHandled:true,closureSupported:true,issues:[]},cookContactChecks:{cookContactUseful:true,ownerScopeSettled:true,cookMessageConcise:true,ownerStockAuthorityRespected:true,silenceOrDeferralAppropriate:true,issues:[]}});
async function fixture(t:TestContext){
  const root=mkdtempSync(join(process.env.KITCHEN_TEST_TMPDIR||tmpdir(),'pimi-memory-')),file=join(root,'events.jsonl');let store=new Journal(file),now=Math.floor(Date.now()/1000)*1000,serial=0;
  let roles=new ParticipantRoles(store,()=>config,()=>now);await roles.initialize();await roles.bindCook('10000000002',true);
  await commitHouse(store,undefined,initialHousehold,'home-init',[],{},defaultRules);await initializeAgent(store,roles,initialHousehold);await initializePreferences(store,roles,initialHousehold);
  t.after(()=>{store.close();rmSync(root,{recursive:true,force:true});});
  const receive=(role:'owner'|'cook',text:string,home=initialHousehold)=>{const member=roles.active(role,home)!;const message={id:`input-${++serial}`,from:member.identity,type:'text',text:{body:text},timestamp:String(now/1000)};
    return store.append({kind:'message_received',key:`10001:${message.id}`,phoneNumberId:'10001',message,...roles.stamp(message)});};
  const work=(role:'owner'|'cook',text:string,home=initialHousehold)=>{const event=receive(role,text,home),evidence=[{messageKey:event.key!,quote:text}];return {event,evidence,ws:new AgentWorkspace(agentState(store.events,home)!,event,[{key:event.key!,role,text,at:event.at,status:'current'}],roles,new Date(now).toISOString())};};
  for(const role of ['owner','cook'] as const){const e=receive(role,'Hi');store.append({kind:'reply_complete',key:e.key});}
  const save=async(w:ReturnType<typeof work>)=>{const key=`review-${++serial}`,records=w.ws.changesArray;
    store.append({kind:'coordination_review',key,householdId:w.ws.before.householdId,status:'approved',draftHash:agentHash(records),stateRevision:w.ws.before.revision,threadPolicy,
      verdict:{verdict:'approve',issues:[],threadChecks:{requestsTracked:true,responsesMatched:true,returnObligationsHandled:true,closureSupported:true,issues:[]}}});
    await commitAgent(store,w.ws.before,records,`${key}:commit`,{reviewId:key,sourceKey:w.event.key,consumedKeys:[w.event.key]});store.append({kind:'reply_complete',key:w.event.key});};
  return {get store(){return store;},get roles(){return roles;},work,receive,save,state:(home=initialHousehold)=>agentState(store.events,home)!,now:()=>new Date(now).toISOString(),advance:(ms:number)=>{now+=ms;},
    restart:()=>{store.close();store=new Journal(file);roles=new ParticipantRoles(store,()=>config,()=>now);}};
}
type Work=ReturnType<Awaited<ReturnType<typeof fixture>>['work']>;
const args=(w:Work,value='Use concise replies.',extra:Record<string,unknown>={})=>({topic:'communication.brevity',memoryType:'preference',value,subject:'self',audience:'self',basis:'explicit',taskId:null,validFrom:w.ws.now,validUntil:null,dependencies:[],evidence:w.evidence,...extra});
async function remember(w:Work,extra:Record<string,unknown>={}){const result=await w.ws.execute('remember',args(w,'Use concise replies.',extra));assert.equal(result.ok,true,JSON.stringify(result));return result.memory as AgentRecord;}

test('explicit memory survives restart, is retrieved without source history, and is scoped to participant',async t=>{
  const f=await fixture(t),w=f.work('owner','Keep household replies brief.');const memory=await remember(w);assert.equal(f.state().records.some(r=>r.id===memory.id),false);await f.save(w);f.restart();
  const later=f.work('owner','What should we coordinate next?');assert.equal(later.ws.memory().memories[0].value,'Use concise replies.');assert.equal(later.ws.memory().versions[0].version,1);
  assert.equal(f.work('cook','What next?').ws.memory().memories.length,0);
});

test('new correction supersedes briefing and stale revision; inferred pattern cannot replace explicit preference',async t=>{
  const f=await fixture(t),w=f.work('owner','Keep it brief.');const memory=await remember(w);await f.save(w);const old=w.ws.memory();
  const correction=f.work('owner','Actually include the details.');const result=await correction.ws.execute('revise',{id:memory.id,expectedVersion:1,...args(correction,'Include useful detail.')});assert.equal(result.ok,true);await f.save(correction);
  assert.notEqual(f.work('owner','Next meal?').ws.memory().fingerprint,old.fingerprint);
  const stale=f.work('owner','A new observation');assert.equal((await stale.ws.execute('revise',{id:memory.id,expectedVersion:1,...args(stale)})).ok,false);
  assert.equal((await stale.ws.execute('revise',{id:memory.id,expectedVersion:2,...args(stale,'Short only',{basis:'inferred'})})).ok,false);
});

test('time-scoped exception expires while standing memory remains and forgotten sources cannot be relearned',async t=>{
  const f=await fixture(t),w=f.work('owner','Keep it brief.');const memory=await remember(w);await f.save(w);
  const temporary=f.work('owner','Today include details.');await remember(temporary,{topic:'communication.today',validUntil:new Date(Date.parse(f.now())+60000).toISOString()});await f.save(temporary);
  f.advance(60001);assert.equal(f.work('owner','Tomorrow?').ws.memory().memories.length,1);
  const forget=f.work('owner','Forget my brevity preference.');assert.equal((await forget.ws.execute('forget',{id:memory.id,expectedVersion:1,evidence:forget.evidence})).ok,true);await f.save(forget);f.restart();
  assert.equal(f.work('owner','What next?').ws.memory().memories.length,0);
  const stale=new AgentWorkspace(f.state(),w.event,w.ws.sources,f.roles,f.now());stale.learner=true;
  assert.equal((await stale.execute('remember',args(w,'Old source under another key',{topic:'alternate.topic',basis:'inferred'}))).ok,false);
  const fresh=f.work('owner','Remember anew: brief please.');assert.equal((await fresh.ws.execute('remember',args(fresh))).ok,true);
});

test('other-person knowledge is attributed; binding replacement excludes old self memory and source access',async t=>{
  const f=await fixture(t),w=f.work('owner','My cook likes short messages.');assert.equal((await w.ws.execute('remember',args(w,'Cook likes short messages.',{subject:'other'}))).ok,false);
  assert.equal((await w.ws.execute('remember',args(w,'Owner reports cook likes short messages.',{subject:'other',basis:'attributed'}))).ok,true);await f.save(w);
  const cook=f.work('cook','Short messages please.');await remember(cook);await f.save(cook);
  await f.roles.bindCook('10000000003',false);assert.equal(f.work('cook','Hello').ws.memory().memories.length,0);
  assert.equal(f.work('owner','Cook?').ws.memory().memories.length,0);
});

test('private trial setup creates isolated empty catalog/routines and rejects reused or ambiguous identities',async t=>{
  const f=await fixture(t),trials=new TrialHouseholds(f.store,f.roles),home='home:trial:second';
  const setup={home,owner:'10000000011',cook:'10000000012',cookIsTest:false,rules:{...defaultRules,timezone:'UTC',groups:[{id:'dinner',categories:['dinner' as const],dayOffset:1}]},preferences:{owner:{language:'Roman Hinglish' as const,media:'text' as const,contact:'contextual' as const},cook:{language:'English' as const,media:'text' as const,contact:'contextual' as const}}};
  await trials.create(setup);assert.equal((await trials.create(setup)).alreadyReady,true);assert.equal(f.state(home).records.filter(r=>r.kind==='meal'||r.kind==='recipe'||r.kind==='memory').length,0);assert.equal(household(f.store.events,home)?.rules.timezone,'UTC');
  const first=f.work('owner','Keep it brief');await remember(first);await f.save(first);const second=f.work('owner','Explain in detail',home);assert.equal(second.ws.memory().memories.length,0);assert.equal(second.ws.preferences().language,'Roman Hinglish');
  await assert.rejects(trials.create({...setup,home:'home:trial:third'}));
  await assert.rejects(f.roles.bindCook('10000000012',false));
});

test('self language/media/contact settings control drafts and delivery; absolute no-followup can be revised',async t=>{
  const f=await fixture(t),w=f.work('cook','English text only and no followups.');
  assert.equal((await w.ws.execute('set_participant_preferences',{language:'English',media:'text_audio',contact:'no_followup',taskId:null,validUntil:null,evidence:w.evidence})).ok,false);
  assert.equal((await w.ws.execute('set_participant_preferences',{language:'English',media:'text',contact:'no_followup',taskId:null,validUntil:null,evidence:w.evidence})).ok,true);
  const reply=w.ws.draft('cook','I will use English text.',null);await f.save(w);
  const owner=f.work('owner','Tell cook the plan');assert.throws(()=>owner.ws.draft('cook','A followup',null),/no_followup/);f.store.append({kind:'reply_complete',key:owner.event.key});
  let text=0,audio=0;await new AgentDelivery(f.store,f.roles,{prepareNotice:async()=>{audio++;throw Error('No audio');}},async()=>{text++;return {status:'accepted',messageId:'test'};}).drain();assert.equal(text,1);assert.equal(audio,0);assert.equal(reply.media,'text');
  const allow=f.work('cook','You may follow up again.');await allow.ws.execute('set_participant_preferences',{language:'English',media:'text',contact:'contextual',taskId:null,validUntil:null,evidence:allow.evidence});await f.save(allow);
  assert.doesNotThrow(()=>f.work('owner','Return a new answer').ws.draft('cook','The answer is ready.',null));
});

test('foreground and supervisor reserve one logical reply across restart and uncertain sends never retry',async t=>{
  const f=await fixture(t),w=f.work('owner','Which dinner?');const draft=w.ws.draft('owner','Which dinner date?',null);await f.save(w);f.restart();
  const wake=new AgentWorkspace(f.state(),{...w.event,wake:{threadId:'example'}},w.ws.sources,f.roles,f.now());const duplicate=wake.draft('owner','Different wording of that question',null);assert.equal(duplicate.id,draft.id);assert.equal(wake.changesArray.length,0);
  let sends=0;const delivery=()=>new AgentDelivery(f.store,f.roles,{prepareNotice:async()=>{throw Error();}},async()=>{sends++;return {status:'unknown',reason:'network_error'};});await delivery().drain();f.restart();await delivery().drain();assert.equal(sends,1);
});

test('unanswered stock request deduplicates and useful new answer stays eligible while requester is silent',async t=>{
  const f=await fixture(t),w=f.work('owner','Ask when cook arrives.');const draft=w.ws.draft('cook','Kab aaogi?',null,[],'clarify',{replyTo:null,request:{threadId:null,goal:'Arrival time today',expiresOn:null}});await f.save(w);
  const threadId=(draft.threadLinks as any[])[0].threadId;
  const revisit=new AgentWorkspace(f.state(),{...w.event,wake:{threadId}},w.ws.sources,f.roles,f.now());
  assert.equal(revisit.draft('cook','Arrival time please?',null,[],'clarify',{replyTo:null,request:{threadId:null,goal:'Reworded arrival request',expiresOn:null}}).id,draft.id);
  const again=f.work('owner','Same question');const duplicate=again.ws.draft('cook','Please tell arrival time.',null,[],'clarify',{replyTo:null,request:{threadId,goal:'Arrival time today',expiresOn:null}});assert.equal(duplicate.id,draft.id);
  f.store.append({kind:'reply_complete',key:again.event.key});
  const answer=f.work('cook','I will arrive at six.');assert.equal((await answer.ws.execute('record_thread_response',{threadId,relation:'complete',summary:'Cook will arrive at six.',evidence:answer.evidence})).ok,true);
  const returned=answer.ws.draft('owner','Your cook will arrive at six.',null,[],'notification',{replyTo:threadId,request:null});assert.notEqual(returned.intentKey,draft.intentKey);await f.save(answer);
  let wakes=0;await new ThreadSupervisor(f.store,f.roles,{handle:async()=>{wakes++;}}).tick();assert.equal(wakes,0);
});

test('no-purchase resolution leaves independent needs and delivery obligations intact without inventing orders',async t=>{
  const f=await fixture(t),w=f.work('owner','Dal for dinner, dal available, oil needed.');const meal=await w.ws.execute('set_meal',{id:null,name:'Dal',category:'dinner',aliases:[],evidence:w.evidence});
  const task=await w.ws.execute('start_task',{goal:'Dinner',date:f.now().slice(0,10),categories:['dinner'],mealIds:[(meal.meal as AgentRecord).id],evidence:w.evidence}),id=(task.task as AgentRecord).id;
  await w.ws.execute('set_task_ingredients',{taskId:id,mode:'replace',items:[{name:'dal',quantity:'',evidence:w.evidence}],confirmed:true,catalogAction:'keep',evidence:w.evidence});
  await w.ws.execute('record_need',{id:null,name:'oil',quantity:'',status:'needed',evidence:w.evidence});
  assert.equal((await w.ws.execute('resolve_no_purchase',{taskId:id,evidence:w.evidence})).ok,false);
  await w.ws.execute('record_owner_stock_decision',{taskId:id,decision:'all_available',summary:'Dal is available.',evidence:w.evidence});
  assert.equal((await w.ws.execute('resolve_no_purchase',{taskId:id,evidence:w.evidence})).ok,true);await f.save(w);
  assert.equal(f.state().records.find(r=>r.id===id)?.status,'completed');assert.equal(f.state().records.find(r=>r.kind==='need')?.status,'needed');assert.deepEqual(f.state().records.find(r=>r.id===id)?.orderedItems,[]);
});

test('incremental learner starts at checkpoint, has memory-only tools, skips old sources and does not rescan on restart',async t=>{
  const f=await fixture(t),old=f.work('owner','Historical preference');await f.save(old);let calls=0;
  const model=async(_c:AzureConfig,r:AgentRequest)=>{calls++;assert.equal(r.tools,undefined);if(r.text?.format?.name==='memory_review')return output({approved:true,issues:[]});
    const input=JSON.parse(String(r.input[0].content));assert.equal(input.source.text,'I prefer concise coordination.');assert.ok(!JSON.stringify(input).includes('Historical preference'));
    const w={evidence:[{messageKey:input.source.key,quote:input.source.text}],ws:{now:input.now}} as Work;
    return output({operations:[{tool:'remember',arguments:JSON.stringify(args(w,'Favor concise coordination.',{basis:'inferred'}))}]});};
  const learner=new MemoryLearner(f.store,f.roles,()=>azure,model);await learner.initialize();await learner.tick();assert.equal(calls,0);
  const fresh=f.work('owner','I prefer concise coordination.');await f.save(fresh);await learner.tick();assert.equal(calls,2);assert.equal(f.state().records.filter(r=>r.kind==='memory').length,1);
  f.restart();const restarted=new MemoryLearner(f.store,f.roles,()=>azure,model);await restarted.initialize();await restarted.tick();await restarted.tick();assert.equal(calls,2);
  assert.equal(f.store.events.filter(e=>e.kind==='memory_job_result'&&e.status==='completed').length,1);
});

test('delayed learner cannot overwrite a newer foreground correction',async t=>{
  const f=await fixture(t);let changed=false;
  const model=async(_c:AzureConfig,r:AgentRequest)=>{
    if(r.text?.format?.name==='memory_review')return output({approved:true,issues:[]});
    const input=JSON.parse(String(r.input[0].content));if(!changed){changed=true;const correction=f.work('owner','Keep complete detail.');await remember(correction,{topic:'communication.detail'});await f.save(correction);}
    const w={evidence:[{messageKey:input.source.key,quote:input.source.text}],ws:{now:input.now}} as Work;
    return output({operations:[{tool:'remember',arguments:JSON.stringify(args(w,'Short replies',{basis:'inferred'}))}]});};
  const learner=new MemoryLearner(f.store,f.roles,()=>azure,model);await learner.initialize();const fresh=f.work('owner','Short please.');await f.save(fresh);await learner.tick();
  assert.equal(f.store.events.find(e=>e.kind==='memory_job_result')?.status,'superseded');assert.equal(f.state().records.filter(r=>r.kind==='memory').length,1);
});

test('idle multi-home learning settles without checkpoint ping-pong and survives a cursor-only backlog',async t=>{
  const f=await fixture(t),trials=new TrialHouseholds(f.store,f.roles);
  for(let i=0;i<4;i++)await trials.create({home:`home:trial:idle${i}`,owner:String(10000000101+i*2),cook:String(10000000102+i*2),cookIsTest:true,rules:defaultRules,
    preferences:{owner:{language:'English',media:'text',contact:'contextual'},cook:{language:'English',media:'text',contact:'contextual'}}});
  let calls=0;const model=async()=>{calls++;return output({operations:[]});};
  const learner=new MemoryLearner(f.store,f.roles,()=>azure,model);await learner.initialize();
  for(let i=0;i<10;i++)await learner.tick();
  const idleLength=f.store.events.length;
  for(let i=0;i<120;i++)await learner.tick();
  assert.equal(f.store.events.length,idleLength);assert.equal(calls,0);
  for(let i=0;i<450;i++)f.store.append({kind:'memory_cursor',key:`old-cursor-${i}`,householdId:'historical-home',cursor:i});
  const fresh=f.work('owner','A new eligible exchange');await f.save(fresh);
  for(let i=0;i<10;i++)await learner.tick();
  assert.equal(calls,1);assert.equal(f.store.events.filter(e=>e.kind==='memory_job_result'&&e.status==='no_change').length,1);
  f.restart();const restarted=new MemoryLearner(f.store,f.roles,()=>azure,model);await restarted.initialize();
  for(let i=0;i<10;i++)await restarted.tick();
  const restartedLength=f.store.events.length;
  for(let i=0;i<10;i++)await restarted.tick();
  assert.equal(f.store.events.length,restartedLength);assert.equal(calls,1);
});

test('coordinator applies retrieved preference in cold context, isolates sources and records versions',async t=>{
  const f=await fixture(t),w=f.work('owner','Keep replies brief.');const memory=await remember(w);await f.save(w);f.restart();
  // Age the learning exchange out of both recent history and reviewer source windows.
  for(let i=0;i<35;i++){const e=f.receive('owner',`Household update ${i}`);f.store.append({kind:'reply_complete',key:e.key});}
  const current=f.receive('owner','What about dinner?');let saw=false;
  const model=async(_c:AzureConfig,r:AgentRequest)=>{if(r.instructions.startsWith("You are Pimi's independent"))return approve(r);
    const brief=JSON.parse(String(r.input[0].content));assert.ok(brief.memoryBrief.memories.some((r:any)=>r.id===memory.id));assert.ok(!JSON.stringify(r.input).includes('Keep replies brief.'));saw=true;
    return output({goal:'Clarify dinner',message:'Which dish would you like?',taskId:null,waitingOn:'owner',replyDecision:{mode:'reply',reason:'A dish choice is needed'}});};
  const agent=new Coordinator(f.store,f.roles,()=>azure,{} as VoiceReply,model);await agent.handle(current);assert.equal(saw,true);
  const commit=f.store.events.findLast(e=>e.kind==='coordination_commit');assert.deepEqual(commit?.memoryVersions,[{id:memory.id,version:1}]);
});

test('linear pending projection preserves completed/skipped/attempted/planned semantics',()=>{
  const at=new Date().toISOString(),events=['a','b','c','d','e'].map(key=>({kind:'message_received',key,at}));
  events.push({kind:'reply_complete',key:'a',at},{kind:'reply_skipped',key:'b',at},{kind:'reply_attempt',key:'c',at},{kind:'reply_attempt',key:'d',at},{kind:'reply_plan',key:'d',at});
  assert.deepEqual(pendingMessages(events).map(e=>e.key),['d','e']);
});

test('recipe reuse grants are exact and attributed cook knowledge is not authority',async t=>{
  const f=await fixture(t),w=f.work('owner','Dal uses lentils. Reuse this list for me.');
  const meal=(await w.ws.execute('set_meal',{id:null,name:'Dal',category:'dinner',aliases:[],evidence:w.evidence})).meal as AgentRecord;
  const recipe=(await w.ws.execute('set_usual_ingredients',{id:null,mealIds:[meal.id],items:[{name:'lentils',quantity:'',evidence:w.evidence}],status:'active',evidence:w.evidence})).recipe as AgentRecord;
  const grant=await w.ws.execute('set_catalog_permission',{id:null,capability:'reuse_recipe',beneficiary:'owner',recipeId:recipe.id,recipeVersion:recipe.version,mealIds:[meal.id],taskId:null,validUntil:null,status:'active',evidence:w.evidence});assert.equal(grant.ok,true);await f.save(w);
  const next=f.work('owner','Dal today');const task=(await next.ws.execute('start_task',{goal:'Dinner',date:f.now().slice(0,10),categories:['dinner'],mealIds:[meal.id],evidence:next.evidence})).task as AgentRecord;
  const reused=await next.ws.execute('use_usual_ingredients',{taskId:task.id,recipeId:recipe.id,version:1,confirmed:false,evidence:next.evidence});assert.equal(reused.ok,true);assert.equal((reused.task as AgentRecord).ingredientsConfirmed,true);await f.save(next);
  const cook=f.work('cook','Dal needs lentils and salt.');const knowledge=await cook.ws.execute('record_ingredient_knowledge',{mealIds:[meal.id],taskId:null,items:['lentils','salt'].map(name=>({name,quantity:'',evidence:cook.evidence})),evidence:cook.evidence});
  assert.equal(knowledge.ok,true);assert.equal((knowledge.recipe as AgentRecord).status,'attributed');assert.equal((knowledge.recipe as AgentRecord).confirmed,false);
  assert.equal((await cook.ws.execute('use_usual_ingredients',{taskId:task.id,recipeId:(knowledge.recipe as AgentRecord).id,version:1,confirmed:true,evidence:cook.evidence})).ok,false);await f.save(cook);
  const owner=f.work('owner','Cook may supply the dal ingredients.');assert.equal((await owner.ws.execute('set_catalog_permission',{id:null,capability:'supply_ingredients',beneficiary:'cook',recipeId:null,recipeVersion:null,mealIds:[meal.id],taskId:null,validUntil:null,status:'active',evidence:owner.evidence})).ok,true);await f.save(owner);
  const supplied=f.work('cook','Dal needs lentils and salt.');const authorized=await supplied.ws.execute('record_ingredient_knowledge',{mealIds:[meal.id],taskId:null,items:['lentils','salt'].map(name=>({name,quantity:'',evidence:supplied.evidence})),evidence:supplied.evidence});assert.equal(authorized.ok,true);assert.equal((authorized.recipe as AgentRecord).confirmed,true);
});

test('receiver starts another household while preserving serialization within the first household',async t=>{
  const f=await fixture(t),home='home:trial:parallel';await new TrialHouseholds(f.store,f.roles).create({home,owner:'10000000011',cook:'10000000012',cookIsTest:true,rules:defaultRules,
    preferences:{owner:{language:'English',media:'text',contact:'contextual'},cook:{language:'English',media:'text',contact:'contextual'}}});
  const first=f.receive('owner','First'),second=f.receive('owner','Second');let release!:()=>void,started!:()=>void;
  const blocked=new Promise<void>(resolve=>{release=resolve;}),begun=new Promise<void>(resolve=>{started=resolve;}),seen:string[]=[];
  const receiver=new Receiver(f.store,()=>f.roles.configuration(),undefined,undefined,undefined,f.roles);
  receiver.agentHandler=async e=>{seen.push(e.key!);if(e.key===first.key){started();await blocked;}f.store.append({kind:'reply_complete',key:e.key});};
  const initial=receiver.drain();await begun;
  const foreign=f.receive('owner','Other home',home),concurrent=receiver.drain();await new Promise(resolve=>setTimeout(resolve,10));
  assert.ok(seen.includes(foreign.key!));assert.ok(!seen.includes(second.key!));release();await Promise.all([initial,concurrent]);
  assert.deepEqual(seen,[first.key,foreign.key,second.key]);assert.equal(receiver.running,false);
});

test('other participant private preferences stay out of generation without an isolated reviewer',async t=>{
  const f=await fixture(t),w=f.work('cook','I prefer concise actionable updates.');await remember(w,{topic:'communication.action',value:'private_style_sentinel: put the action first'});await f.save(w);
  const current=f.receive('owner','Tell cook I will choose dinner later.'),seen=new Set<string>();let step=0;
  const model=async(_c:AzureConfig,r:AgentRequest)=>{
    const text=JSON.stringify(r.input),format=r.text?.format?.name;
    if(format==='cook_instruction_edit'){assert.ok(text.includes('private_style_sentinel'));seen.add('editor');return output({decision:'send',text:'',reason:'Useful update'});}
    if(format==='recipient_memory_review'){assert.ok(text.includes('private_style_sentinel'));seen.add('recipient-review');return output({approved:true,issues:[]});}
    assert.ok(!text.includes('private_style_sentinel'));
    if(format==='coordination_review')return approve(r);
    if(step++===0)return {status:'completed' as const,text:'',durationMs:1,output:[{type:'function_call',name:'propose_message',call_id:'notice',arguments:JSON.stringify({recipientRole:'cook',taskId:null,purpose:'notification',text:'Dinner ka faisla baad mein aayega.',coordination:{replyTo:null,request:null},buttons:[]})}]};
    return output({goal:'Relay timing update',message:'I will let your cook know.',taskId:null,waitingOn:'none',replyDecision:{mode:'reply',reason:'Requested update'}});
  };
  const agent=new Coordinator(f.store,f.roles,()=>azure,{} as VoiceReply,model);await agent.handle(current);
  assert.deepEqual([...seen],[]);
  const message=f.state().records.findLast(r=>r.kind==='message'&&r.recipientRole==='cook');assert.ok(message);assert.equal(message.recipientMemoryApproved,undefined);
  assert.ok(!JSON.stringify(f.state().records.filter(r=>r.kind==='message')).includes('private_style_sentinel'));
});

test('ordinary topic labels and date-only starts reproduce the phone failure without rejecting valid memory',async t=>{
  const f=await fixture(t),w=f.work('owner','Please remember: keep my kitchen replies short, without bullet points.');
  const result=await w.ws.execute('remember',args(w,'Short replies without bullets.',{topic:'Owner Communication Style',validFrom:localDate(f.now(),'Asia/Kolkata')}));
  assert.equal(result.ok,true,JSON.stringify(result));const memory=result.memory as AgentRecord;
  assert.equal(memory.topic,'owner.communication.style');assert.ok(Date.parse(String(memory.validFrom))<=Date.parse(f.now()));
  assert.ok(w.ws.memory().memories.some(r=>r.id===memory.id));await f.save(w);f.restart();
  const correction=f.work('owner','Give numbered steps instead.');const revised=await correction.ws.execute('revise',{id:memory.id,expectedVersion:1,...args(correction,'Numbered steps.',{topic:'OWNER COMMUNICATION STYLE',validFrom:null})});
  assert.equal(revised.ok,true);assert.equal((revised.memory as AgentRecord).id,memory.id);assert.equal((revised.memory as AgentRecord).validFrom,memory.validFrom);await f.save(correction);
  const forget=f.work('owner','Forget that preference.');assert.equal((await forget.ws.execute('forget',{id:memory.id,expectedVersion:2,evidence:forget.evidence})).ok,true);await f.save(forget);
  const old=new AgentWorkspace(f.state(),w.event,w.ws.sources,f.roles,f.now());
  assert.equal((await old.execute('remember',args(w,'Short replies',{topic:'owner.communication.style',validFrom:null}))).ok,false);
});

test('memory date scopes use local whole days, canonical UTC offsets, DST and real calendar validation',()=>{
  assert.equal(normalizeMemoryTopic(' Communication Style '),'communication.style');assert.equal(normalizeMemoryTopic('communication_style-v1'),'communication_style-v1');
  assert.equal(memoryTimestamp('2026-10-07','validFrom','Asia/Kolkata',null),'2026-10-06T18:30:00.000Z');
  assert.equal(memoryTimestamp('2026-10-07','validUntil','Asia/Kolkata',null),'2026-10-07T18:30:00.000Z');
  assert.equal(memoryTimestamp('2026-10-07T01:50:00+05:30','validFrom','UTC',null),'2026-10-06T20:20:00.000Z');
  const start=memoryTimestamp('2026-03-08','validFrom','America/New_York',null)!,end=memoryTimestamp('2026-03-08','validUntil','America/New_York',null)!;
  assert.equal(Date.parse(end)-Date.parse(start),23*3600000);
  assert.equal(memoryTimestamp(null,'validFrom','UTC','2026-10-06T20:20:00.000Z'),'2026-10-06T20:20:00.000Z');
  for(const date of ['2026-02-30','tomorrow','2026-10-07T01:00:00','2026-10-07T25:00:00Z'])assert.throws(()=>memoryTimestamp(date,'validFrom','UTC',null),/memory_invalid_validFrom/);
});

test('metadata errors identify the field and contract while preserving already staged domain facts',async t=>{
  const f=await fixture(t),w=f.work('owner','Oil is needed. Remember short replies.');await w.ws.execute('record_need',{id:null,name:'oil',quantity:'',status:'needed',evidence:w.evidence});
  const result=await w.ws.execute('remember',args(w,'Short replies',{validFrom:'tomorrow'}));
  assert.equal(result.ok,false);assert.equal(result.field,'validFrom');assert.equal(result.metadataFailure,true);assert.match(String(result.expected),/YYYY-MM-DD/);
  assert.equal(result.householdTimezone,'Asia/Kolkata');assert.match(String(result.recovery),/validFrom=null/);
  assert.equal(w.ws.changesArray.length,1);assert.equal(w.ws.changesArray[0].kind,'need');
  const saved=await w.ws.execute('remember',args(w,'Short replies',{validFrom:null}));assert.equal(saved.ok,true);assert.equal((saved.memory as AgentRecord).validFrom,w.event.serviceWindowAt);
});

test('repeated unchanged metadata failures get bounded repair and an honest unsaved outcome without review',async t=>{
  const f=await fixture(t),current=f.receive('owner','Remember concise kitchen replies.'),evidence=[{messageKey:current.key!,quote:'Remember concise kitchen replies.'}];let writes=0,reviewed=0;
  const model=async(_c:AzureConfig,r:AgentRequest)=>{
    if(r.instructions.startsWith("You are Pimi's independent")){reviewed++;const preview=JSON.parse(String(r.input[0].content));assert.equal(preview.memoryMutations.length,0);return approve(r);}
    if(r.tools?.length){writes++;if(writes===3)assert.ok(!r.tools.some(t=>t.name==='record_need'));
      return {status:'completed' as const,text:'',durationMs:1,output:[{type:'function_call',name:'remember',call_id:`attempt-${writes}`,arguments:JSON.stringify({topic:'Communication style',memoryType:'preference',value:'Concise replies',subject:'self',audience:'self',basis:'explicit',taskId:null,validFrom:'not-a-date',validUntil:null,dependencies:[],evidence})}]};}
    assert.ok(JSON.stringify(r.input).includes('honest unsaved outcome'));return output({goal:'Explain unsuccessful preference save',message:'I could not save that preference just now.',taskId:null,waitingOn:'none',replyDecision:{mode:'reply',reason:'Honest outcome'}});
  };
  await new Coordinator(f.store,f.roles,()=>azure,{} as VoiceReply,model).handle(current);assert.equal(writes,3);assert.equal(reviewed,0);
  assert.equal(f.state().records.filter(r=>r.kind==='memory').length,0);assert.equal(f.state().records.filter(r=>r.kind==='message').length,1);
});

test('focused metadata repair can succeed without losing the original request or review',async t=>{
  const f=await fixture(t),current=f.receive('owner','Remember short replies.'),evidence=[{messageKey:current.key!,quote:'Remember short replies.'}];let writes=0;
  const model=async(_c:AzureConfig,r:AgentRequest)=>{
    if(r.instructions.startsWith("You are Pimi's independent"))return approve(r);
    if(writes<3){writes++;return {status:'completed' as const,text:'',durationMs:1,output:[{type:'function_call',name:'remember',call_id:`fix-${writes}`,arguments:JSON.stringify({topic:'Communication Style',memoryType:'preference',value:'Short replies',subject:'self',audience:'self',basis:'explicit',taskId:null,validFrom:writes<3?'invalid':null,validUntil:null,dependencies:[],evidence})}]};}
    return output({goal:'Remember preference',message:'I will keep replies short.',taskId:null,waitingOn:'none',replyDecision:{mode:'reply',reason:'Preference saved with this response'}});
  };
  await new Coordinator(f.store,f.roles,()=>azure,{} as VoiceReply,model).handle(current);assert.equal(writes,3);assert.equal(f.state().records.filter(r=>r.kind==='memory').length,1);
});

test('unchanged language/media/contact settings cannot masquerade as saving a style preference',async t=>{
  const f=await fixture(t),w=f.work('owner','Remember short replies without bullet points.');
  const result=await w.ws.execute('set_participant_preferences',{language:'English',media:'text',contact:'contextual',taskId:null,validUntil:null,evidence:w.evidence});
  assert.equal(result.ok,true);assert.equal(result.changed,false);assert.equal(result.styleMemorySaved,false);assert.deepEqual(result.persistedFields,['language','media','contact']);
  assert.equal(w.ws.changesArray.length,0);assert.match(String(result.guidance),/remember\/revise/);
});
