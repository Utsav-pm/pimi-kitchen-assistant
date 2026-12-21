// Approved synthetic model verification. No Meta, speech, live store or imported chats.
import {readFileSync,writeFileSync,existsSync,mkdtempSync,openSync,closeSync,unlinkSync} from 'node:fs';
import {homedir} from 'node:os';
import {join} from 'node:path';
import assert from 'node:assert/strict';
import {Journal} from '../src/journal.ts';
import {ParticipantRoles} from '../src/participants.ts';
import {MealRuntime} from '../src/meal-runtime.ts';
import {MealDelivery} from '../src/meal-delivery.ts';
import {VoiceReply} from '../src/voice-reply.ts';
import {AzureReply} from '../src/ai-reply.ts';
import {callAgent} from '../src/agent-model.ts';
import {MealWorkspace,stateOf,recordsOf,profileOf,memberOf,sourceFrom,sourceDay,commitMeal,fingerprint} from '../src/meal-domain.ts';
import type {MealSession} from '../src/meal-domain.ts';
import {householdContext,conversationGapMs} from '../src/household-context.ts';

process.umask(0o077);
if(!process.argv.includes('--approved-24'))throw Error('Explicit approved 24-request scope required.');
const root=join(homedir(),'.config/gcloud/pimi-deploy'),ledgerPath=join(root,'session-context-24-budget.json');
const lock=openSync(`${ledgerPath}.lock`,'wx',0o600);
let store:Journal|undefined;
try{
  if(!existsSync(ledgerPath))writeFileSync(ledgerPath,JSON.stringify({approval:'session-context-20261103',limit:24,used:0}),{mode:0o600,flag:'wx'});
  const ledger=JSON.parse(readFileSync(ledgerPath,'utf8'));assert.equal(ledger.approval,'session-context-20261103');assert.equal(ledger.limit,24);assert.ok(Number.isInteger(ledger.used)&&ledger.used>=0&&ledger.used<=24);
  const azure=JSON.parse(readFileSync(join(root,'pending-azure-november-release.json'),'utf8'));
  const resumeIndex=process.argv.indexOf('--resume'),resumeName=resumeIndex>=0?process.argv[resumeIndex+1]:undefined;
  if(resumeIndex>=0&&!/^context-model-[A-Za-z0-9]+$/.test(resumeName||''))throw Error('A saved synthetic context run is required.');
  const resumeAt=process.argv.includes('--resume-at')?process.argv[process.argv.indexOf('--resume-at')+1]:'authorized_start';
  if(!['authorized_start','tomato_answer','arrival_question','arrival_history'].includes(resumeAt))throw Error('Unsupported synthetic resume point.');
  const run=resumeName?join(root,resumeName):mkdtempSync(join(root,'context-model-')),runId=Date.now();store=new Journal(join(run,'events.jsonl'));const journal=store;
  let now=Math.floor(Date.now()/1000)*1000,serial=Math.max(0,...journal.events.filter(e=>e.kind==='message_received').map(e=>Number(String((e.message as any)?.id).match(/synthetic-(\d+)$/)?.[1]||0)));
  const config={accessToken:'synthetic',appSecret:'synthetic',verifyToken:'synthetic',phoneNumberId:'10001',wabaId:'10002',graphVersion:'v25.0',allowedSenders:['10000000001']};
  const roles=new ParticipantRoles(journal,()=>config,()=>now);await roles.initialize();await roles.bindCook('10000000002',true);
  const voice=new VoiceReply(journal,()=>({enabled:false,apiKey:'',voiceId:'',voiceName:'',sttModel:'scribe_v2',ttsModel:'eleven_multilingual_v2'}),()=>roles.configuration(),new AzureReply(journal,()=>azure));
  const requests:any[]=[];
  const limitedFetch:typeof fetch=async(url,options)=>{
    if(ledger.used>=24)throw Error('approved_budget_exhausted');
    assert.ok(String(url).startsWith(new URL(azure.endpoint).origin));assert.ok(String(url).endsWith('/responses'));
    ledger.used++;writeFileSync(ledgerPath,JSON.stringify(ledger),{mode:0o600,flush:true});
    return fetch(url,options);
  };
  const runtime=new MealRuntime(journal,roles,()=>azure,voice,{householdLed:true,model:async(c,r,s)=>{requests.push(r);return callAgent(c,r,limitedFetch,s);}});runtime.debounceMs=0;await runtime.initialize('home:initial');
  const receive=(text:string,role='owner')=>{const message={id:`wamid.synthetic-${++serial}`,from:role==='owner'?'10000000001':'10000000002',type:'text',text:{body:text},timestamp:String(now/1000)};return journal.append({kind:'message_received',key:`10001:${message.id}`,phoneNumberId:'10001',message,...roles.stamp(message)});};
  const setup=receive('Synthetic household setup');journal.append({kind:'reply_complete',key:setup.key});
  const initial=stateOf(journal,'home:initial'),ws=new MealWorkspace(initial,sourceFrom(setup,'Synthetic household setup'),new Date(now).toISOString());
  for(const b of roles.bindings())ws.put({...memberOf(ws.state,b.bindingKey)!,textLanguage:b.role==='owner'?'en':'hinglish',audioLanguage:null,confirmed:true});
  ws.put({...profileOf(ws.state)!,timezone:'Asia/Kolkata',timezoneConfirmed:true,communicationConfirmed:true});await commitMeal(journal,initial,[...ws.changed.values()],'synthetic-settings');
  const cookOpen=receive('Synthetic cook window','cook');journal.append({kind:'reply_complete',key:cookOpen.key});
  const sends:any[]=[];const send=async(_c:any,to:string,text:string)=>{sends.push({role:to==='10000000001'?'owner':'cook',text});return {status:'accepted' as const,messageId:`synthetic-sent-${sends.length}`};};
  const delivery=new MealDelivery(journal,roles,voice,{text:send,choices:send,reaction:send,audio:send});delivery.sessionOnly=true;
  const results:any[]=[];let currentStage='start';
  const stage=async(name:string,text:string,role='owner')=>{
    currentStage=name;now+=1000;const count=requests.length,http=ledger.used,start=performance.now(),source=receive(text,role);
    await runtime.handle(source);await delivery.drain();
    const failures=journal.events.filter(e=>e.kind==='meal_turn_failure'&&e.key===source.key).map(e=>e.reason);
    const entry={name,role,logicalCalls:requests.length-count,httpRequests:ledger.used-http,durationMs:Math.round(performance.now()-start),failures};results.push(entry);writeFileSync(join(run,`results-${runId}.json`),JSON.stringify({results,budget:ledger.used},null,2),{mode:0o600});console.log(JSON.stringify(entry));
    assert.equal(failures.length,0,`stage_failed_${name}`);return source;
  };
  try{
    if(!resumeName){await stage('dish','I want vegetable pulao. For all future meals I prefer mild spice.');await stage('meal_details','Make it for lunch today, for five people.');assert.ok(JSON.stringify(requests.at(-1)?.input).includes('vegetable pulao'));}
    if(!resumeName)await stage('recipe','For this pulao use rice 300 g, peas 100 g, water 600 ml. Rinse the rice, then boil it with the peas and water until cooked. This is the complete ingredient list and method.');
    else{
      const prior=stateOf(journal,'home:initial'),task=recordsOf(prior,'session').find(s=>s.occasion==='lunch'&&s.recipeFinalized&&s.methodFinalized);assert.ok(task,'resume_requires_recorded_recipe');
      const correction=receive('Synthetic fixture correction: the earlier failed start did not dispatch; cooking remains unconfirmed.');journal.append({kind:'reply_complete',key:correction.key});
      const corrected=new MealWorkspace(prior,sourceFrom(correction,'Synthetic fixture correction'),new Date(now).toISOString());for(const id of task.mealIds)corrected.apply({type:'cooking',mealId:id,state:'unknown'});corrected.put({...task,recipeKnown:null});await commitMeal(journal,prior,[...corrected.changed.values()],`fixture-progress-${runId}`);
    }
    if(!resumeName||resumeAt==='authorized_start'){
      await stage('authorized_start','All the listed ingredients are available. Tell the cook to prepare this lunch now using that method.');assert.ok(sends.some(s=>s.role==='cook'),'cooking_instruction_missing');
      await stage('tomato_question','Ask the cook whether tomatoes are present.');
    }
    if(['authorized_start','tomato_answer'].includes(resumeAt)){const answer=await stage('tomato_answer','Yes, tomatoes are available.','cook');assert.ok(recordsOf(stateOf(journal,'home:initial'),'question').some(q=>q.status==='answered'&&q.answerSource===answer.key));}
    if(resumeAt==='arrival_history'){
      await stage('arrival_history','What time did the cook say she would arrive? Please tell me her answer without asking her again.');assert.ok(sends.some(s=>s.role==='owner'&&/(6|six)/i.test(s.text)));assert.equal(sends.filter(s=>s.role==='cook').length,0);
    }else{
    const arrival=await stage('arrival_question','Ask the cook what time she will arrive today.');
    assert.ok(recordsOf(stateOf(journal,'home:initial'),'question').some(q=>q.requestSource===arrival.key&&q.status==='waiting'),'arrival_question_not_sent');
    const answer=await stage('arrival_answer','I will arrive at 6 pm today.','cook');assert.ok(recordsOf(stateOf(journal,'home:initial'),'question').some(q=>q.status==='answered'&&q.answerSource===answer.key),'arrival_answer_not_returned');
    }
    const questionsOnly=process.argv.includes('--questions-only');
    if(!questionsOnly){
    const meal=recordsOf(stateOf(journal,'home:initial'),'meal').find(m=>m.occasion==='lunch')!;assert.ok(meal);
    await stage('meal_status_question','Ask the cook whether this lunch is made.');now+=conversationGapMs+1;
    await stage('late_meal_answer','Yes, lunch is ready.','cook');assert.equal((stateOf(journal,'home:initial').records[meal.id] as any).cooking,'ready');
    }
    currentStage='background_memory';const memoryRequested=process.argv.includes('--memory-check');const memoryModelTest=(!questionsOnly||memoryRequested)&&ledger.used<=22;
    if(questionsOnly&&memoryModelTest)now+=conversationGapMs+1;
    if(memoryModelTest){await runtime.learn();assert.ok(recordsOf(stateOf(journal,'home:initial'),'memory').some(m=>/mild/i.test(m.value)),'memory_not_consolidated');}
    if(!questionsOnly){const latest=journal.events.findLast(e=>e.kind==='message_received')!;const context=householdContext(journal,roles,stateOf(journal,'home:initial'),sourceFrom(latest,'Yes, lunch is ready.'));assert.ok(context.previousSessionSummary);assert.ok(!JSON.stringify(context.currentSession).includes('For all future meals'));}
    const receipt={passed:true,coverage:questionsOnly?resumeAt==='arrival_history'?'arrival_context_answer':'arrival_round_trip':'full_script',results,httpRequestsUsed:ledger.used,limit:24,memoryModelTest,simulatedSends:sends.length,realWhatsAppSends:0,voiceCalls:0,sourceFingerprint:fingerprint(['src/household-conversation.ts','src/household-context.ts','src/conversation-memory.ts'].map(p=>readFileSync(p,'utf8')))};
    writeFileSync(join(run,`summary-${runId}.json`),JSON.stringify({...receipt,resumed:!!resumeName},null,2),{mode:0o600});console.log(JSON.stringify({...receipt,results:undefined,resumed:!!resumeName,privateRun:run}));
  }catch(error){writeFileSync(join(run,`summary-${runId}.json`),JSON.stringify({passed:false,stage:currentStage,results,httpRequestsUsed:ledger.used,reason:error instanceof Error?error.message:'unknown'},null,2),{mode:0o600});console.log(JSON.stringify({passed:false,stage:currentStage,httpRequestsUsed:ledger.used,privateRun:run}));process.exitCode=1;}
}finally{store?.close();closeSync(lock);unlinkSync(`${ledgerPath}.lock`);}
