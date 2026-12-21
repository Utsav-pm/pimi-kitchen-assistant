// Approved real-model evaluation on isolated synthetic state. No WhatsApp, TTS or production writes.
import {mkdtempSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {loadEnvironment,privateDirectory,Settings} from '../src/config.ts';
import type {RuntimeConfig,AzureConfig} from '../src/config.ts';
import {Journal} from '../src/journal.ts';
import {ParticipantRoles} from '../src/participants.ts';
import {Kitchen} from '../src/kitchen.ts';
import {defaultRules,initialHousehold,localDate,addDays} from '../src/households.ts';
import {initializeAgent,agentState,commitAgent,agentHash} from '../src/agent-state.ts';
import type {MessageDraft} from '../src/agent-state.ts';
import {AgentWorkspace} from '../src/agent-tools.ts';
import {VoiceReply} from '../src/voice-reply.ts';
import {AzureReply} from '../src/ai-reply.ts';
import {Coordinator} from '../src/coordinator.ts';
import {callAgent} from '../src/agent-model.ts';
import type {AgentRequest,AgentResult} from '../src/agent-model.ts';
import {recipientReviewApproved} from '../src/recipient-policy.ts';

if(process.argv[2]!=='--approved')throw new Error('Explicit paid-evaluation approval required.');
loadEnvironment();process.umask(0o077);const settings=new Settings(privateDirectory());
const root=mkdtempSync(join(privateDirectory(),'recipient-language-probe-'));
console.log(JSON.stringify({evidenceDirectory:root,noWhatsAppSends:true}));
const outputs:unknown[]=[];const stores:Journal[]=[];let passed=0;
async function run(label:string,text:string,role:'owner'|'cook',injectBadDraft=false){
  const store=new Journal(join(root,`${label}.jsonl`));stores.push(store);let serial=0;
  const now=Math.floor(Date.now()/1000)*1000,date=addDays(localDate(new Date(now).toISOString(),'Asia/Kolkata'),1);
  const owner='10000000001',cook='10000000002';
  const config:RuntimeConfig={accessToken:'fixture',appSecret:'fixture',verifyToken:'fixture',phoneNumberId:'10001',wabaId:'10002',graphVersion:'v25.0',allowedSenders:[owner]};
  const roles=new ParticipantRoles(store,()=>config,()=>now);await roles.initialize();await roles.bindCook(cook,true);
  const receive=(who:'owner'|'cook',body:string)=>{const id=`source-${++serial}`,message={id,from:who==='owner'?owner:cook,type:'text',text:{body},timestamp:String(now/1000)};
    return store.append({kind:'message_received',key:`10001:${id}`,phoneNumberId:'10001',...roles.stamp(message),message});};
  for(const who of ['owner','cook'] as const){const e=receive(who,'Hi');store.append({kind:'reply_complete',key:e.key});}
  await new Kitchen(store,roles,()=>settings.azure()).initialize(initialHousehold,{...defaultRules,inventoryBaselineMode:'needed'},[
    {id:'B01',kind:'meal',version:1,status:'enabled',name:'Dosa',category:'breakfast',evidence:'synthetic'},
    {id:'L01',kind:'meal',version:1,status:'enabled',name:'Lentil soup',category:'lunch',evidence:'synthetic'}]);
  await initializeAgent(store,roles,initialHousehold);
  const seed='Dosa for breakfast and lentil soup for lunch tomorrow. Rice 500 g and lentils 250 g. This is the complete ingredient list.';
  const source=receive('owner',seed),evidence=[{messageKey:source.key!,quote:seed}];
  const workspace=new AgentWorkspace(agentState(store.events,initialHousehold)!,source,[{key:source.key!,role:'owner',text:seed,at:source.at,status:'current'}],roles,new Date(now).toISOString());
  const started=await workspace.execute('start_task',{goal:'Coordinate meals and ingredients',date,categories:['breakfast','lunch'],mealIds:['B01','L01'],evidence});
  const taskId=(started.task as {id:string}).id;
  const ingredients=await workspace.execute('set_task_ingredients',{taskId,mode:'replace',items:[{name:'rice',quantity:'500 g',evidence},{name:'lentils',quantity:'250 g',evidence}],confirmed:true,catalogAction:'save_usual',evidence});
  if(!ingredients.ok)throw new Error('Seed failed');
  await store.append({kind:'coordination_review',key:'synthetic-seed',householdId:initialHousehold,status:'approved',draftHash:agentHash(workspace.changesArray),stateRevision:workspace.before.revision});
  await commitAgent(store,workspace.before,workspace.changesArray,'synthetic-seed-commit',{reviewId:'synthetic-seed'});store.append({kind:'reply_complete',key:source.key});
  const current=receive(role,text),voice=new VoiceReply(store,()=>settings.voice(),()=>config,new AzureReply(store,()=>settings.azure()));
  let draftStep=0;const mock=(text:string,output:Record<string,unknown>[]=[]):AgentResult=>({status:'completed',text,output,durationMs:0});
  const model=async(c:AzureConfig,r:AgentRequest):Promise<AgentResult>=>{
    // Inject the observed failure pattern ONLY in this test; production review and repair still use the real model.
    if(injectBadDraft&&r.text?.format?.name==='coordination_turn'){
      if(draftStep++===0)return mock('',[
        {type:'function_call',call_id:'need',name:'record_need',arguments:JSON.stringify({id:null,name:'sesame oil',quantity:'',status:'needed',evidence:[{messageKey:current.key,quote:text}]})},
        {type:'function_call',call_id:'owner-message',name:'propose_message',arguments:JSON.stringify({recipientRole:'owner',taskId,purpose:'notification',text:'Kal ka menu confirm kar dijiye. Owner-confirmed ingredients rice 500 g aur lentils 250 g hain. Cook ne sesame oil khatam bataya hai.',buttons:[]})}]);
      return mock(JSON.stringify({goal:'Record shortage and inform owner',message:'Sesame oil ki kami note kar li hai. Unhe bata dungi.',taskId,waitingOn:'none'}));
    }
    return callAgent(c,r);
  };
  const before=agentHash(agentState(store.events,initialHousehold)!.records.filter(r=>r.kind==='task'));
  const at=Date.now();let complete=true,reason:string|undefined;
  try{await new Coordinator(store,roles,()=>settings.azure(),voice,model).handle(current);}catch(e){complete=false;reason=e instanceof Error?e.message:'unknown';}
  const state=agentState(store.events,initialHousehold)!;
  const messages=state.records.filter((r):r is MessageDraft=>r.kind==='message');
  const reviews=store.events.filter(e=>e.kind==='coordination_review'&&e.key!=='synthetic-seed');
  const approved=reviews.at(-1);
  const reviewed=!!approved&&recipientReviewApproved(approved.verdict as any,messages);
  const both=messages.some(m=>m.recipientRole==='owner')&&messages.some(m=>m.recipientRole==='cook');
  const repaired=store.events.some(e=>e.kind==='coordination_text_repair');
  const preserved=agentHash(state.records.filter(r=>r.kind==='task'))===before;
  const ok=complete&&reviewed&&both&&(!injectBadDraft||repaired&&preserved);
  if(ok)passed++;else process.exitCode=1;
  outputs.push({label,input:text,role,complete,reason,messages:messages.map(m=>({recipient:m.recipientRole,text:m.text})),reviews:reviews.map(r=>r.verdict),taskPreserved:preserved});
  writeFileSync(join(root,'outputs.json'),JSON.stringify(outputs,null,2),{mode:0o600});
  console.log(JSON.stringify({label,passed:ok,complete,reason,messages:messages.length,reviewed,bothRecipients:both,repaired,taskPreserved:preserved,durationMs:Date.now()-at}));
}
try{
  await run('cook-notification','Til ka tel khatam hai. Jo menu aur ingredients decide ho chuke hain unke saath owner ko is kami ke baare mein bata dijiye.','cook');
  await run('owner-hindi','कल का मेन्यू और सामग्री तय हैं। कुक से पूछ लीजिए कि दी हुई सामग्री घर में उपलब्ध है या नहीं।','owner');
  await run('forced-owner-repair','Til ka tel khatam hai, owner ko bata dijiye.','cook',true);
}finally{
  const events=stores.flatMap(s=>s.events);console.log(JSON.stringify({cases:3,passed,modelCalls:events.filter(e=>e.kind==='model_result').length,reportedTokens:events.filter(e=>e.kind==='model_result').reduce((n,e)=>n+Number((e.usage as any)?.totalTokens||0),0),whatsappSends:0}));
  stores.forEach(s=>s.close());
}
