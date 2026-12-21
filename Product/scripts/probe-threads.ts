// Approved bounded synthetic multi-turn evaluation. Only Coordinator writes conversational drafts.
import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,readFileSync} from 'node:fs';
import {join} from 'node:path';
import {loadEnvironment,privateDirectory,Settings} from '../src/config.ts';
import type {RuntimeConfig} from '../src/config.ts';
import {Journal} from '../src/journal.ts';
import {ParticipantRoles} from '../src/participants.ts';
import {Kitchen} from '../src/kitchen.ts';
import {defaultRules,initialHousehold,localDate} from '../src/households.ts';
import {initializeAgent,agentState} from '../src/agent-state.ts';
import type {MessageDraft} from '../src/agent-state.ts';
import {VoiceReply} from '../src/voice-reply.ts';
import {AzureReply} from '../src/ai-reply.ts';
import {Coordinator} from '../src/coordinator.ts';
import {ThreadSupervisor} from '../src/thread-supervisor.ts';
import {threadProgress,threadReviewIssues} from '../src/coordination-threads.ts';
import {callAgent,strictObject,arraySchema,stringSchema} from '../src/agent-model.ts';
import type {AgentRequest} from '../src/agent-model.ts';
import type {JournalEvent} from '../src/journal.ts';
if(process.argv[2]!=='--approved')throw Error('Requires explicit real-model approval.');
loadEnvironment();process.umask(0o077);const settings=new Settings(privateDirectory());
const resume=process.argv[3];if(resume&&!resume.startsWith(join(privateDirectory(),'threads-probe-')))throw Error('Resume requires a private synthetic probe directory.');
const root=mkdtempSync(join(privateDirectory(),'threads-probe-'));console.log(JSON.stringify({evidenceDirectory:root,whatsappSends:0,ttsCalls:0}));
let calls=0,newReportedTokens=0;const stores:Journal[]=[],outcomes:any[]=[];
const model=async(c:any,r:AgentRequest)=>{if(++calls>(resume?25:90))throw Error('evaluation_call_budget');const result=await callAgent(c,r);newReportedTokens+=result.usage?.totalTokens||0;return result;};
async function fixture(label:string,previous?:string){
  let serial=previous?1000:0;
  if(previous){
    const events=readFileSync(join(previous,`${label}.jsonl`),'utf8').trim().split('\n').map(line=>JSON.parse(line) as JournalEvent);
    const cutoff=events.findLastIndex(e=>e.kind==='message_received');assert.ok(cutoff>0);assert.ok(events.slice(cutoff).some(e=>e.kind==='model_result'&&e.status==='unknown'));
    // Clone only the settled prefix, before the failed source or any of its attempts. The old run remains immutable.
    writeFileSync(join(root,`${label}.jsonl`),events.slice(0,cutoff).map(e=>JSON.stringify(e)).join('\n')+'\n',{mode:0o600,flag:'wx'});
    console.log(JSON.stringify({freshFixtureFromSettledPrefix:true,uncertainAttemptRetried:false}));
  }
  const store=new Journal(join(root,`${label}.jsonl`));stores.push(store);
  const now=Math.floor(Date.now()/1000)*1000,config:RuntimeConfig={accessToken:'fixture',appSecret:'fixture',verifyToken:'fixture',phoneNumberId:'10001',wabaId:'10002',graphVersion:'v25.0',allowedSenders:['10000000001']};
  const roles=new ParticipantRoles(store,()=>config,()=>now);
  if(!previous){await roles.initialize();await roles.bindCook('10000000002',true);
    await new Kitchen(store,roles,()=>settings.azure()).initialize(initialHousehold,defaultRules,[{id:'B01',kind:'meal',version:1,name:'Poha',category:'breakfast',status:'enabled',evidence:'synthetic'},
      {id:'L01',kind:'meal',version:1,name:'Dal',category:'lunch',status:'enabled',evidence:'synthetic'}]);await initializeAgent(store,roles,initialHousehold);}
  const state=()=>agentState(store.events,initialHousehold)!;
  const receive=(role:'owner'|'cook',text:string,quote?:string)=>{const id=`probe-${++serial}`,message={id,from:role==='owner'?'10000000001':'10000000002',type:'text',text:{body:text},timestamp:String(now/1000),...(quote?{context:{id:quote}}:{})};
    return store.append({kind:'message_received',key:`10001:${id}`,phoneNumberId:'10001',...roles.stamp(message),message});};
  if(!previous)for(const who of ['owner','cook'] as const){const e=receive(who,'Hi');await store.append({kind:'reply_complete',key:e.key});}
  const agent=new Coordinator(store,roles,()=>settings.azure(),new VoiceReply(store,()=>settings.voice(),()=>config,new AzureReply(store,()=>settings.azure())),model);
  const supervisor=new ThreadSupervisor(store,roles,agent),turns:any[]=[];
  const progress=()=>state().records.filter(r=>r.kind==='thread').map(t=>({id:t.id,requester:t.requesterRole,responder:t.responderRole,goal:t.goal,expectsResponse:t.expectsResponse,
    ...threadProgress(t,state().records,store.events,localDate(new Date(now).toISOString(),'Asia/Kolkata'),{owner:roles.active('owner')?.bindingKey,cook:roles.active('cook')?.bindingKey})}));
  async function capture(before:Set<string>,role:string,input:string){
    const messages=state().records.filter((r):r is MessageDraft=>r.kind==='message'&&!before.has(r.id));
    const review=store.events.filter(e=>e.kind==='coordination_review').at(-1);assert.equal(review?.status,'approved');assert.equal(threadReviewIssues(review!.verdict as any).length,0);
    turns.push({role,input,messages:messages.map(m=>({id:m.id,recipient:m.recipientRole,text:m.text,purpose:m.purpose,threadLinks:m.threadLinks})),threads:progress(),tasks:state().records.filter(r=>r.kind==='task')});
    for(const m of messages){for(const part of m.recipientRole==='cook'?['text','audio']:['text']){
      const providerId=`synthetic-delivery-${++serial}`;await store.append({kind:'coordination_send_result',key:`${m.id}:${part}`,householdId:initialHousehold,status:'accepted',messageId:providerId,synthetic:true});
      await store.append({kind:'message_status',key:`delivery-${serial}`,status:{id:providerId,status:'delivered'},synthetic:true});}
      await store.append({kind:'coordination_delivery',key:m.id,householdId:initialHousehold,status:'accepted',synthetic:true});}
    writeFileSync(join(root,`${label}-turns.json`),JSON.stringify(turns,null,2),{mode:0o600});return messages;
  }
  async function turn(role:'owner'|'cook',input:string,quote?:string){
    const before=new Set(state().records.filter(r=>r.kind==='message').map(r=>r.id)),source=receive(role,input,quote),at=Date.now();await agent.handle(source);await supervisor.tick();
    const messages=await capture(before,role,input);console.log(JSON.stringify({scenario:label,turn:turns.length,messages:messages.length,progress:progress().map(t=>({expectsResponse:t.expectsResponse,phase:t.phase})),durationMs:Date.now()-at}));return messages;
  }
  return {store,state,roles,agent,supervisor,receive,turn,capture,progress,turns};
}
try{
  let questionTurns:any[]=[],priorMealTurns:any[]=[];
  if(!resume){
  const q=await fixture('questions');await q.turn('owner','Ask the cook what time she will arrive to cook lunch today.');
  assert.equal(q.progress().filter(t=>t.expectsResponse).length,1);assert.equal(q.state().records.filter(r=>r.kind==='task').length,0);
  const answer=await q.turn('cook','5 pm');assert.ok(answer.some(m=>m.recipientRole==='owner'));assert.equal(q.progress().filter(t=>t.expectsResponse)[0].phase,'resolved');
  const corrected=await q.turn('cook','Correction, I will come at 6 pm.');assert.ok(corrected.some(m=>m.recipientRole==='owner'));
  await q.turn('owner','Ask her whether she can come tomorrow morning instead.');
  const open=q.state().records.filter(r=>r.kind==='thread'&&r.expectsResponse).at(-1)!;
  const request=q.state().records.filter(r=>r.kind==='message'&&(r.threadLinks as any[]||[]).some(l=>l.threadId===open.id&&l.kind==='question')).at(-1)!;
  const providerId=q.store.events.find(e=>e.kind==='coordination_send_result'&&e.key===`${request.id}:text`)!.messageId as string;
  const source=q.receive('cook','Yes, tomorrow at 8 am.',providerId);await q.store.append({kind:'reply_complete',key:source.key,synthetic:'emulated_original_missing_return'});
  const before=new Set(q.state().records.filter(r=>r.kind==='message').map(r=>r.id));await q.supervisor.tick();
  const recovered=await q.capture(before,'cook (supervisor recovery)','Yes, tomorrow at 8 am.');assert.ok(recovered.some(m=>m.recipientRole==='owner'));assert.equal(q.progress().find(t=>t.id===open.id)?.phase,'resolved');questionTurns=q.turns;
  }else{questionTurns=JSON.parse(readFileSync(join(resume,'questions-turns.json'),'utf8'));priorMealTurns=JSON.parse(readFileSync(join(resume,'meal-chain-turns.json'),'utf8'));}
  const f=await fixture('meal-chain',resume);
  if(!resume){await f.turn('cook','Kal breakfast aur lunch mein kya banaun?');
  assert.ok(f.progress().some(t=>t.requester==='cook'&&t.responder==='owner'&&t.expectsResponse));
  await f.turn('owner','Poha for breakfast and dal for lunch tomorrow. Rice 100 g and lentils 50 g is the complete combined ingredient list. Send it to the cook.');
  assert.ok(f.progress().some(t=>t.requester==='cook'&&t.phase==='resolved'));assert.ok(f.progress().some(t=>t.requester==='owner'&&t.expectsResponse));
  await f.turn('cook','Chawal poore hain, lentils nahi hain. Aur kuch nahi chahiye. Checking poori ho gayi.');
  assert.ok(f.progress().some(t=>t.requester==='owner'&&t.phase==='resolved'));
  await f.turn('owner','I will order later.');const pending=f.state().records.find(r=>r.kind==='task')!;assert.equal((pending.orderedItems as string[]).length,0);}
  await f.turn('owner',resume?'All missing groceries on that proposal have now been ordered.':'Lentils are ordered now. That is everything we needed to buy.');assert.equal(f.state().records.find(r=>r.kind==='task')!.status,'completed');
  const repeated=await f.turn('owner','Yes, everything is ordered.');assert.equal(repeated.filter(m=>m.recipientRole==='cook').length,0);
  assert.equal(f.progress().filter(t=>t.expectsResponse&&t.phase!=='resolved').length,0);
  const judged=await model(settings.azure(),{model:settings.azure().deployment,instructions:'Evaluate these synthetic coordination conversations semantically, not against fixed wording. Return exactly five named checks: timing_return (owner receives correct arrival answer and correction); supervisor_return (the otherwise missed quoted reply is returned to its owner, without duplicate acknowledgement to cook); meal_handshake (cook request leads to owner choices, correct selected meal/ingredient handoff and a stock/extra request); order_handshake (stock results reach owner, later intention is not ordering, actual ordering reaches cook without claiming receipt); nonrepetition (repeat full-order report does not notify cook again). Judge only actual shown messages/facts; fail a missing loop or incorrect meaning.',
    input:[{role:'user',content:JSON.stringify({questions:questionTurns,meals:[...priorMealTurns,...f.turns],evaluationNote:resume?'Final order turns use a fresh fixture cloned from the settled prefix; the prior reviewer timeout is not a pass or a retried operation.':'One synthetic run.'})}],max_output_tokens:1800,reasoning:{effort:'low'},store:false,text:{format:{type:'json_schema',name:'thread_evaluation',strict:true,schema:strictObject({checks:arraySchema(strictObject({name:stringSchema,passed:{type:'boolean'},reason:stringSchema}))})}}});
  writeFileSync(join(root,'semantic-evaluation.json'),JSON.stringify({status:judged.status,text:judged.text,usage:judged.usage},null,2),{mode:0o600});assert.equal(judged.status,'completed');outcomes.push(...JSON.parse(judged.text).checks);assert.equal(outcomes.length,5);assert.ok(outcomes.every(c=>c.passed));
  console.log(JSON.stringify({outcomes:outcomes.map(c=>({name:c.name,passed:c.passed}))}));
}catch(error){process.exitCode=1;console.log(JSON.stringify({completed:false,reason:error instanceof Error?error.message:'unknown'}));}
finally{const events=stores.flatMap(s=>s.events);writeFileSync(join(root,'summary.json'),JSON.stringify({calls,newReportedTokens,outcomes,seededFromPreviousRun:!!resume,failed:process.exitCode===1},null,2),{mode:0o600});console.log(JSON.stringify({providerCalls:calls,newReportedTokens,recordedModelResultsIncludeSeed:!!resume,recordedModelResults:events.filter(e=>e.kind==='model_result').length,whatsappSends:0,ttsCalls:0}));stores.forEach(s=>s.close());}
