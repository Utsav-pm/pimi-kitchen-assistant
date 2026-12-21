// Approved bounded synthetic evaluation. No WhatsApp sends, TTS, or live household changes.
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtempSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {loadEnvironment,privateDirectory,Settings} from '../src/config.ts';
import type {RuntimeConfig} from '../src/config.ts';
import {Journal} from '../src/journal.ts';
import {ParticipantRoles} from '../src/participants.ts';
import {Kitchen} from '../src/kitchen.ts';
import {defaultRules,initialHousehold,localDate,addDays} from '../src/households.ts';
import {initializeAgent,agentState,agentHash,commitAgent} from '../src/agent-state.ts';
import type {AgentRecord,MessageDraft} from '../src/agent-state.ts';
import {AgentWorkspace} from '../src/agent-tools.ts';
import {threadPolicy} from '../src/coordination-threads.ts';
import {Coordinator} from '../src/coordinator.ts';
import {ThreadSupervisor} from '../src/thread-supervisor.ts';
import {VoiceReply} from '../src/voice-reply.ts';
import {AzureReply} from '../src/ai-reply.ts';
import {callAgent,strictObject,stringSchema,arraySchema} from '../src/agent-model.ts';
import type {AgentRequest} from '../src/agent-model.ts';

if(process.argv[2]!=='--approved')throw Error('Explicit real-model approval required.');
loadEnvironment();process.umask(0o077);const settings=new Settings(privateDirectory()),root=mkdtempSync(join(privateDirectory(),'partial-stock-probe-'));
console.log(JSON.stringify({evidenceDirectory:root,whatsappSends:0,ttsCalls:0}));
let calls=0,tokens=0;const stores:Journal[]=[],outcomes:any[]=[];
const model=async(c:any,r:AgentRequest)=>{if(++calls>40)throw Error('evaluation_call_budget');const result=await callAgent(c,r);tokens+=result.usage?.totalTokens||0;return result;};
async function scenario(label:string,text:string,complete:boolean|null){
  const store=new Journal(join(root,`${label}.jsonl`));stores.push(store);const now=Math.floor(Date.now()/1000)*1000;let serial=0;
  const config:RuntimeConfig={accessToken:'fixture',appSecret:'fixture',verifyToken:'fixture',phoneNumberId:'10001',wabaId:'10002',graphVersion:'v25.0',allowedSenders:['10000000001']};
  const roles=new ParticipantRoles(store,()=>config,()=>now);await roles.initialize();await roles.bindCook('10000000002',true);
  await new Kitchen(store,roles,()=>settings.azure()).initialize(initialHousehold,defaultRules,[{id:'D1',kind:'meal',version:1,name:'Palak paneer and beetroot roti',category:'dinner',status:'enabled',evidence:'synthetic'}]);await initializeAgent(store,roles,initialHousehold);
  const state=()=>agentState(store.events,initialHousehold)!;
  const receive=(role:'owner'|'cook',body:string)=>{const id=`wamid.synthetic_${++serial}_${randomUUID().replaceAll('-','')}`,message={id,from:role==='owner'?'10000000001':'10000000002',type:'text',text:{body},timestamp:String(now/1000)};
    return store.append({kind:'message_received',key:`10001:${id}`,phoneNumberId:'10001',message,...roles.stamp(message)});};
  for(const role of ['owner','cook'] as const){const event=receive(role,'Hi');await store.append({kind:'reply_complete',key:event.key});}
  async function seed(date:string){
    const body=`For dinner on ${date}: palak paneer and beetroot roti. Ingredients are palak, paneer, beetroot. Complete list.`,source=receive('owner',body),evidence=[{messageKey:source.key!,quote:body}];
    const w=new AgentWorkspace(state(),source,[{key:source.key!,role:'owner',text:body,at:source.at,status:'current'}],roles,new Date(now).toISOString());
    const started=await w.execute('start_task',{goal:'Coordinate this dinner',date,categories:['dinner'],mealIds:['D1'],evidence}),taskId=(started.task as AgentRecord).id;
    assert.equal((await w.execute('set_task_ingredients',{taskId,mode:'replace',items:['palak','paneer','beetroot'].map(name=>({name,quantity:'',evidence})),confirmed:true,catalogAction:'save_usual',evidence})).ok,true);
    const message=w.draft('cook',`${date} ke dinner ke liye palak paneer aur beetroot roti hain. Palak, paneer aur beetroot ki availability aur extra kitchen purchases bata dijiye.`,taskId,[],'stock_check',{replyTo:null,request:{threadId:null,goal:`Check ingredients and extras for ${date} dinner`,expiresOn:null}});
    const threadId=(message.threadLinks as any[])[0].threadId,key=`seed-${++serial}`;
    await store.append({kind:'coordination_review',key,householdId:initialHousehold,status:'approved',stateRevision:w.before.revision,draftHash:agentHash(w.changesArray),threadPolicy,verdict:{verdict:'approve',issues:[],threadChecks:{requestsTracked:true,responsesMatched:true,returnObligationsHandled:true,closureSupported:true,issues:[]}}});
    await commitAgent(store,w.before,w.changesArray,`${key}-commit`,{reviewId:key,threadPolicy});await store.append({kind:'reply_complete',key:source.key});
    for(const part of ['text','audio']){const id=`synthetic-out-${++serial}`;await store.append({kind:'coordination_send_result',key:`${message.id}:${part}`,householdId:initialHousehold,status:'accepted',messageId:id,synthetic:true});await store.append({kind:'message_status',key:id,status:{id,status:'delivered'},synthetic:true});}
    await store.append({kind:'coordination_delivery',key:message.id,householdId:initialHousehold,status:'accepted',synthetic:true});return {taskId,threadId};
  }
  const today=localDate(new Date(now).toISOString(),'Asia/Kolkata'),old=await seed(addDays(today,-2)),current=await seed(today);
  const source=receive('cook',text),before=new Set(state().records.filter(r=>r.kind==='message').map(r=>r.id));
  const agent=new Coordinator(store,roles,()=>settings.azure(),new VoiceReply(store,()=>settings.voice(),()=>config,new AzureReply(store,()=>settings.azure())),model);
  const start=Date.now();await agent.handle(source);await new ThreadSupervisor(store,roles,agent).tick();
  const task=state().records.find(r=>r.id===current.taskId)!,need=state().records.find(r=>r.kind==='need'&&String(r.name).toLowerCase().includes('garam'));
  const messages=state().records.filter((r):r is MessageDraft=>r.kind==='message'&&!before.has(r.id));
  assert.ok(need);assert.equal(need.quantity,'');assert.ok(messages.some(m=>m.recipientRole==='owner'));
  if(complete!==null)assert.equal(task.stockComplete,complete);if(complete===false)assert.deepEqual(task.shopping,[]);
  assert.equal((state().records.find(r=>r.id===old.threadId)!.answers as unknown[]).length,0);
  const output={label,input:text,complete,need,task,thread:state().records.find(r=>r.id===current.threadId),messages:messages.map(m=>({recipient:m.recipientRole,text:m.text,purpose:m.purpose,speakerRelation:m.speakerRelation,contextThreadId:m.contextThreadId,threadLinks:m.threadLinks})),reviews:store.events.filter(e=>e.kind==='coordination_review'&&!String(e.key).startsWith('seed')).map(e=>e.verdict)};
  writeFileSync(join(root,`${label}-output.json`),JSON.stringify(output,null,2),{mode:0o600});outcomes.push(output);
  console.log(JSON.stringify({scenario:label,passed:true,stockComplete:task.stockComplete,needSaved:true,ownerMessages:messages.filter(m=>m.recipientRole==='owner').length,cookMessages:messages.filter(m=>m.recipientRole==='cook').length,durationMs:Date.now()-start}));
}
try{
  await scenario('observed-wording','Yeh theek hai aur garam masala khatam hai.',null);
  await scenario('partial','Menu theek hai. Stock abhi check kar rahi hoon. Garam masala khatam hai.',false);
  await scenario('complete','Palak, paneer aur beetroot sab poore available hain. Stock check complete hai. Garam masala khatam hai; aur kuch nahi chahiye.',true);
  const judged=await model(settings.azure(),{model:settings.azure().deployment,instructions:'Evaluate these synthetic outcomes semantically, not against fixed wording. Return exactly four checks: clear_need (all cases save garam masala from source without invented quantity and inform owner); partial_owner_return (the explicit still-checking case remains partial and owner receives the known shortage, not a final list); valid_clarification (the observed okay wording receives a contextually reasonable interpretation or short clarification, and any cook clarification addresses real uncertainty without fake self-delegation or redundant recap); complete_path (the explicitly complete report stays complete and owner receives the correct shopping result). Older unrelated meals must not receive this answer. Do not impose an exact completion phrase or a single forced interpretation of an ambiguous okay. Reject concrete omissions or false claims.',
    input:[{role:'user',content:JSON.stringify(outcomes)}],max_output_tokens:1400,reasoning:{effort:'low'},store:false,text:{format:{type:'json_schema',name:'partial_stock_evaluation',strict:true,schema:strictObject({checks:arraySchema(strictObject({name:stringSchema,passed:{type:'boolean'},reason:stringSchema}))})}}});
  writeFileSync(join(root,'evaluation.json'),JSON.stringify({status:judged.status,text:judged.text},null,2),{mode:0o600});assert.equal(judged.status,'completed');const checks=JSON.parse(judged.text).checks;assert.equal(checks.length,4);assert.ok(checks.every((c:any)=>c.passed));console.log(JSON.stringify({checks:checks.map((c:any)=>({name:c.name,passed:c.passed}))}));
}catch(error){process.exitCode=1;console.log(JSON.stringify({completed:false,reason:error instanceof Error?error.message:'unknown'}));}
finally{writeFileSync(join(root,'summary.json'),JSON.stringify({calls,tokens,passedScenarios:outcomes.length,failed:process.exitCode===1}),{mode:0o600});console.log(JSON.stringify({providerCalls:calls,reportedTokens:tokens,whatsappSends:0,ttsCalls:0}));stores.forEach(s=>s.close());}
