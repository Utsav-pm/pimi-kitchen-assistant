// Approved synthetic evaluation: no WhatsApp/TTS calls or production household mutations.
import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,readFileSync} from 'node:fs';
import {join} from 'node:path';
import {loadEnvironment,privateDirectory,Settings} from '../src/config.ts';
import type {RuntimeConfig} from '../src/config.ts';
import {Journal} from '../src/journal.ts';
import {ParticipantRoles} from '../src/participants.ts';
import {Kitchen} from '../src/kitchen.ts';
import {defaultRules,initialHousehold,localDate,addDays} from '../src/households.ts';
import {initializeAgent,agentState,commitAgent,agentHash} from '../src/agent-state.ts';
import type {AgentRecord,MessageDraft} from '../src/agent-state.ts';
import {AgentWorkspace} from '../src/agent-tools.ts';
import {Coordinator} from '../src/coordinator.ts';
import {ThreadSupervisor} from '../src/thread-supervisor.ts';
import {threadPolicy,threadProgress} from '../src/coordination-threads.ts';
import {VoiceReply} from '../src/voice-reply.ts';
import {AzureReply} from '../src/ai-reply.ts';
import {callAgent,strictObject,stringSchema,arraySchema} from '../src/agent-model.ts';
import type {AgentRequest} from '../src/agent-model.ts';
import {cookContactIssues,ownerStockDecision} from '../src/cook-communication.ts';
import type {JournalEvent} from '../src/journal.ts';
if(process.argv[2]!=='--approved')throw Error('Explicit real-model evaluation approval required.');
loadEnvironment();process.umask(0o077);const settings=new Settings(privateDirectory()),root=mkdtempSync(join(privateDirectory(),'cook-communication-probe-'));
const resume=process.argv[3];if(resume&&!resume.startsWith(join(privateDirectory(),'cook-communication-probe-')))throw Error('Resume requires a private synthetic probe.');
const reuseAmendment=process.argv.includes('--reuse-amendment');
const reuseProgress=process.argv.find(arg=>arg.startsWith('--reuse-progress='))?.slice('--reuse-progress='.length);
if(reuseProgress&&!reuseProgress.startsWith(join(privateDirectory(),'cook-communication-probe-')))throw Error('Progress reuse requires a private synthetic probe.');
console.log(JSON.stringify({evidenceDirectory:root,whatsappSends:0,ttsCalls:0}));
const stores:Journal[]=[];let calls=0,tokens=0;const outcomes:any[]=[];
const model=async(c:any,r:AgentRequest)=>{if(++calls>65)throw Error('evaluation_call_budget');const result=await callAgent(c,r);tokens+=result.usage?.totalTokens||0;return result;};
async function fixture(label:string,stage:'ordered'|'stock_pending',previous?:string){
  if(previous){const events=readFileSync(join(previous,`${label}.jsonl`),'utf8').trim().split('\n').map(line=>JSON.parse(line) as JournalEvent),cutoff=events.findLastIndex(e=>e.kind==='message_received');
    assert.ok(cutoff>0&&events.slice(cutoff).some(e=>e.kind==='model_result'&&e.status==='unknown'));
    writeFileSync(join(root,`${label}.jsonl`),events.slice(0,cutoff).map(e=>JSON.stringify(e)).join('\n')+'\n',{flag:'wx',mode:0o600});
    console.log(JSON.stringify({freshFixtureFromSettledPrefix:true,uncertainAttemptRetried:false}));}
  const store=new Journal(join(root,`${label}.jsonl`));stores.push(store);let serial=previous?1000:0;const now=Math.floor(Date.now()/1000)*1000;
  const config:RuntimeConfig={accessToken:'fixture',appSecret:'fixture',verifyToken:'fixture',phoneNumberId:'10001',wabaId:'10002',graphVersion:'v25.0',allowedSenders:['10000000001']};
  const roles=new ParticipantRoles(store,()=>config,()=>now);
  if(!previous){await roles.initialize();await roles.bindCook('10000000002',true);
    await new Kitchen(store,roles,()=>settings.azure()).initialize(initialHousehold,defaultRules,[['D1','Chilli paneer'],['D2','Veg fried rice'],['D3','Egg fried rice']].map(([id,name])=>({id,name,kind:'meal' as const,category:'dinner' as const,status:'enabled' as const,version:1,evidence:'synthetic'})));await initializeAgent(store,roles,initialHousehold);}
  const state=()=>agentState(store.events,initialHousehold)!;
  const receive=(role:'owner'|'cook',text:string)=>{const id=`source-${++serial}`,message={id,from:role==='owner'?'10000000001':'10000000002',type:'text',text:{body:text},timestamp:String(now/1000)};
    return store.append({kind:'message_received',key:`10001:${id}`,phoneNumberId:'10001',message,...roles.stamp(message)});};
  if(!previous)for(const role of ['owner','cook'] as const){const e=receive(role,'Hello');await store.append({kind:'reply_complete',key:e.key});}
  const delivered=async(messages:MessageDraft[])=>{for(const m of messages){for(const part of m.recipientRole==='cook'?['text','audio']:['text']){const id=`simulated-${++serial}`;
    await store.append({kind:'coordination_send_result',key:`${m.id}:${part}`,householdId:initialHousehold,status:'accepted',messageId:id,synthetic:true});await store.append({kind:'message_status',key:id,status:{id,status:'delivered'},synthetic:true});}
    await store.append({kind:'coordination_delivery',key:m.id,householdId:initialHousehold,status:'accepted',synthetic:true});}};
  async function seed(role:'owner'|'cook',text:string,fn:(w:AgentWorkspace,evidence:any[])=>Promise<void>){const e=receive(role,text),evidence=[{messageKey:e.key!,quote:text}],w=new AgentWorkspace(state(),e,[{key:e.key!,role,text,at:e.at,status:'current'}],roles,new Date(now).toISOString());
    await fn(w,evidence);const key=`seed-${++serial}`;await store.append({kind:'coordination_review',key,householdId:initialHousehold,status:'approved',stateRevision:w.before.revision,draftHash:agentHash(w.changesArray),threadPolicy,
      verdict:{verdict:'approve',issues:[],threadChecks:{requestsTracked:true,responsesMatched:true,returnObligationsHandled:true,closureSupported:true,issues:[]}}});
    await commitAgent(store,w.before,w.changesArray,`commit-${serial}`,{reviewId:key,threadPolicy});await store.append({kind:'reply_complete',key:e.key});await delivered(w.changesArray.filter((r):r is MessageDraft=>r.kind==='message'));}
  let taskId='',stockThread='',orderThread='';
  if(!previous){
  await seed('owner','Tomorrow dinner is chilli paneer and veg fried rice. Paneer 200 g, rice 300 g and veggies 100 g. Complete list.',async(w,evidence)=>{
    const start=await w.execute('start_task',{goal:'Coordinate dinner and groceries',date:addDays(localDate(new Date(now).toISOString(),'Asia/Kolkata'),1),categories:['dinner'],mealIds:['D1','D2'],evidence});taskId=(start.task as AgentRecord).id;
    await w.execute('set_task_ingredients',{taskId,mode:'replace',items:[{name:'paneer',quantity:'200 g',evidence},{name:'rice',quantity:'300 g',evidence},{name:'veggies',quantity:'100 g',evidence}],confirmed:true,catalogAction:'save_usual',evidence});
    const m=w.draft('cook','Kal dinner mein chilli paneer aur veg fried rice hain. Paneer 200 g, rice 300 g aur veggies 100 g ki availability aur koi extra zaroorat bata dijiye.',taskId,[],'stock_check',{replyTo:null,request:{threadId:null,goal:'Check ingredients and extra purchases',expiresOn:null}});stockThread=(m.threadLinks as any[])[0].threadId;
  });
  if(stage==='ordered'){
    await seed('cook','Rice is available; paneer and veggies are missing. No extras, checking complete.',async(w,evidence)=>{
      await w.execute('report_stock',{taskId,items:[{name:'rice',quantity:'',state:'available',evidence}],checkComplete:true,evidence});await w.execute('record_additional_purchases',{taskId,status:'none',evidence});await w.execute('prepare_shopping',{taskId,ownerAcceptsCurrentStock:false,evidence});
      await w.execute('record_thread_response',{threadId:stockThread,relation:'complete',summary:'Rice available; paneer and veggies needed.',evidence});const m=w.draft('owner','Paneer and veggies are needed. Tell me when ordered.',taskId,[],'shopping',{replyTo:stockThread,request:{threadId:null,goal:'Report actual order progress to cook',expiresOn:null}});orderThread=(m.threadLinks as any[]).find(l=>l.kind==='question').threadId;
    });
    await seed('owner','Everything is ordered.',async(w,evidence)=>{await w.execute('record_order',{taskId,all:true,itemNames:[],evidence});await w.execute('record_thread_response',{threadId:orderThread,relation:'complete',summary:'All purchases ordered.',evidence});w.draft('cook','Kal ke dinner ka zaroori samaan order ho gaya hai.',taskId,[],'order_update',{replyTo:orderThread,request:null});});
  }
  }else{taskId=state().records.find(r=>r.kind==='task'&&!r.parentTaskId)!.id;stockThread=state().records.find(r=>r.kind==='thread'&&r.purpose==='stock_check')!.id;}
  const agent=new Coordinator(store,roles,()=>settings.azure(),new VoiceReply(store,()=>settings.voice(),()=>config,new AzureReply(store,()=>settings.azure())),model),supervisor=new ThreadSupervisor(store,roles,agent),turns:any[]=previous?JSON.parse(readFileSync(join(previous,`${label}-turns.json`),'utf8')):[];
  const progress=()=>state().records.filter(r=>r.kind==='thread').map(t=>({id:t.id,requester:t.requesterRole,...threadProgress(t,state().records,store.events,localDate(new Date(now).toISOString(),'Asia/Kolkata'),{owner:roles.active('owner')?.bindingKey,cook:roles.active('cook')?.bindingKey})}));
  async function turn(role:'owner'|'cook',text:string){
    const before=new Set(state().records.filter(r=>r.kind==='message').map(r=>r.id)),input=receive(role,text),at=Date.now();await agent.handle(input);await supervisor.tick();
    const messages=state().records.filter((r):r is MessageDraft=>r.kind==='message'&&!before.has(r.id));const review=store.events.filter(e=>e.kind==='coordination_review').at(-1)!;assert.equal(review.status,'approved');assert.equal(cookContactIssues(review.verdict as any).length,0);
    turns.push({role,input:text,messages:messages.map(m=>({recipient:m.recipientRole,purpose:m.purpose,text:m.text})),tasks:state().records.filter(r=>r.kind==='task'),threads:progress(),review:review.verdict});
    await delivered(messages);writeFileSync(join(root,`${label}-turns.json`),JSON.stringify(turns,null,2),{mode:0o600});console.log(JSON.stringify({scenario:label,turn:turns.length,cookMessages:messages.filter(m=>m.recipientRole==='cook').length,ownerMessages:messages.filter(m=>m.recipientRole==='owner').length,durationMs:Date.now()-at}));return messages;
  }
  return {store,state,turn,turns,progress,taskId,stockThread};
}
try{
  let amendmentTurns:any[]=[];
  if(reuseAmendment){
    if(!resume)throw Error('A prior successful amendment case is required.');
    amendmentTurns=JSON.parse(readFileSync(join(resume,'owner-amendment-turns.json'),'utf8'));
    assert.equal(amendmentTurns[0].messages.filter((m:any)=>m.recipient==='cook').length,0);
    assert.equal(amendmentTurns.at(-1).messages.filter((m:any)=>m.recipient==='cook').length,1);
    assert.ok(amendmentTurns.at(-1).tasks.some((t:any)=>t.parentTaskId&&ownerStockDecision(t)?.decision==='all_available'));
    console.log(JSON.stringify({reusedSuccessfulAmendmentEvidence:true}));
  }else{
  const a=await fixture('owner-amendment','ordered',resume);
  if(!resume){const pending=await a.turn('owner','Oops, I forgot to order veggies. Keep chilli paneer, but I want to change the rice dish and have not decided which one yet.');assert.equal(pending.filter(m=>m.recipientRole==='cook').length,0);}
  const final=await a.turn('owner',resume?'The final choice is chilli paneer and egg fried rice. Change only the rice dish: omit veggies, include eggs; the rest of the ingredients stay the same. I confirm everything is available. Skip stock checking and tell her only the final change.':'Keep chilli paneer. Replace only veg fried rice with egg fried rice. Same ingredients except remove veggies and add eggs. Everything needed is available; no stock check. Just tell her the final cooking change.');
  assert.equal(final.filter(m=>m.recipientRole==='cook').length,1);const amended=a.state().records.find(r=>r.kind==='task'&&r.parentTaskId===a.taskId)!;
  assert.ok(amended);assert.deepEqual(amended.mealIds,['D1','D3']);assert.equal(ownerStockDecision(amended)?.decision,'all_available');assert.equal(amended.stockComplete,false);
  assert.equal((amended.shopping as any[]).some(i=>i.state==='needed'),false);
  amendmentTurns=a.turns;
  }
  let progressTurns:any[]=[];
  if(reuseProgress){progressTurns=JSON.parse(readFileSync(join(reuseProgress,'quiet-progress-turns.json'),'utf8'));assert.equal(progressTurns.length,4);
    assert.deepEqual(progressTurns.map(t=>t.messages.filter((m:any)=>m.recipient==='cook').length),[0,0,1,0]);console.log(JSON.stringify({reusedSuccessfulProgressEvidence:true}));
  }else{
  const b=await fixture('quiet-progress','stock_pending');
  const stock=await b.turn('cook','Rice aur veggies poore hain. Paneer nahi hai. Aur kuch nahi chahiye, checking poori ho gayi.');assert.equal(stock.filter(m=>m.recipientRole==='cook').length,0);assert.ok(stock.some(m=>m.recipientRole==='owner'));
  const later=await b.turn('owner','I will decide and order later. There is nothing for the cook to do right now.');assert.equal(later.filter(m=>m.recipientRole==='cook').length,0);assert.ok(b.progress().some(t=>t.phase==='deferred'));
  const ordered=await b.turn('owner','Paneer is ordered now and should arrive in about 10 minutes.');assert.equal(ordered.filter(m=>m.recipientRole==='cook').length,1);
  const again=await b.turn('owner','Yes, the paneer is ordered.');assert.equal(again.filter(m=>m.recipientRole==='cook').length,0);
  progressTurns=b.turns;
  }
  const c=await fixture('owner-waiver','stock_pending');const waived=await c.turn('owner','No need to do the stock check. I confirm every ingredient is available. Just let the cook know to follow the selected dinner plan.');
  assert.equal(waived.filter(m=>m.recipientRole==='cook').length,1);assert.equal(c.progress().find(t=>t.id===c.stockThread)?.phase,'cancelled');assert.equal(ownerStockDecision(c.state().records.find(r=>r.id===c.taskId)!)?.decision,'all_available');
  const evaluation:AgentRequest={model:settings.azure().deployment,instructions:'Evaluate the shown synthetic conversations for this owner policy; use meaning, not fixed sentences or word counts. Return exactly six checks: owner_settlement (uncertainty stays with owner, no premature cook plan); correct_delta (chilli paneer retained, only rice changed, brief actionable cook instruction); waiver_authority (owner stock acceptance is not fabricated cook verification and no repeated stock/extra check); quiet_stock (stock answer reaches owner without needless recap to cook); deferred_progress (non-actionable intention stays off cook chat but actual order/ETA reaches cook once); no_duplicates (repeat order report adds no cook update). Failed flags need a concrete incorrect message or missing outcome.',
    input:[{role:'user',content:JSON.stringify({amendment:amendmentTurns,progress:progressTurns,waiver:c.turns,reusedAmendmentEvidence:reuseAmendment,reusedProgressEvidence:!!reuseProgress})}],max_output_tokens:1800,reasoning:{effort:'low'},store:false,text:{format:{type:'json_schema',name:'cook_policy_evaluation',strict:true,schema:strictObject({checks:arraySchema(strictObject({name:stringSchema,passed:{type:'boolean'},reason:stringSchema}))})}}};
  const judged=await model(settings.azure(),evaluation);writeFileSync(join(root,'semantic-evaluation.json'),JSON.stringify({status:judged.status,text:judged.text},null,2),{mode:0o600});assert.equal(judged.status,'completed');outcomes.push(...JSON.parse(judged.text).checks);assert.equal(outcomes.length,6);assert.ok(outcomes.every(o=>o.passed));console.log(JSON.stringify({outcomes:outcomes.map(o=>({name:o.name,passed:o.passed}))}));
}catch(error){process.exitCode=1;console.log(JSON.stringify({completed:false,reason:error instanceof Error?error.message:'unknown'}));}
finally{writeFileSync(join(root,'summary.json'),JSON.stringify({calls,tokens,outcomes,failed:process.exitCode===1},null,2),{mode:0o600});console.log(JSON.stringify({providerCalls:calls,reportedTokens:tokens,whatsappSends:0,ttsCalls:0}));stores.forEach(s=>s.close());}
