// Synthetic acceptance with the configured model; no Meta, speech or live state.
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
import {MealWorkspace,stateOf,recordsOf,profileOf,memberOf,sourceFrom,sourceDay,commitMeal} from '../src/meal-domain.ts';
import {mealProgress} from '../src/household-context.ts';

process.umask(0o077);
if(!process.argv.includes('--approved-16'))throw Error('Explicit 16-request approval required.');
const root=join(homedir(),'.config/gcloud/pimi-deploy'),ledgerPath=join(root,'core-meal-16-budget.json');
const lock=openSync(`${ledgerPath}.lock`,'wx',0o600);let journal:Journal|undefined;
try{
  if(!existsSync(ledgerPath))writeFileSync(ledgerPath,JSON.stringify({approval:'core-meal-flow-20261104-16',limit:16,used:0}),{mode:0o600,flag:'wx'});
  const ledger=JSON.parse(readFileSync(ledgerPath,'utf8'));assert.equal(ledger.approval,'core-meal-flow-20261104-16');
  const extra=process.argv.includes('--approved-extra-4');
  if(extra&&ledger.limit===16){assert.equal(ledger.extraApproval,undefined);ledger.limit=20;ledger.extraApproval='core-meal-flow-20261104-extra4';writeFileSync(ledgerPath,JSON.stringify(ledger),{mode:0o600,flush:true});}
  const handoff=process.argv.includes('--approved-handoff-4');
  if(handoff&&ledger.limit===20){assert.equal(ledger.used,20);assert.equal(ledger.handoffApproval,undefined);ledger.limit=24;ledger.handoffApproval='core-meal-flow-20261104-handoff4';writeFileSync(ledgerPath,JSON.stringify(ledger),{mode:0o600,flush:true});}
  assert.ok(ledger.limit===16||extra&&ledger.limit===20&&ledger.extraApproval==='core-meal-flow-20261104-extra4'||handoff&&ledger.limit===24&&ledger.handoffApproval==='core-meal-flow-20261104-handoff4');assert.ok(Number.isInteger(ledger.used)&&ledger.used>=0&&ledger.used<ledger.limit,'No approved requests remain.');
  const azure=JSON.parse(readFileSync(join(root,'pending-azure-november-release.json'),'utf8'));
  const resumeIndex=process.argv.indexOf('--resume'),resumeName=resumeIndex>=0?process.argv[resumeIndex+1]:undefined;
  if(resumeIndex>=0&&!/^core-meal-model-[A-Za-z0-9]+$/.test(resumeName||''))throw Error('Expected an existing synthetic core run.');
  const atIndex=process.argv.indexOf('--resume-at'),resumeAt=atIndex>=0?process.argv[atIndex+1]:'recipe_request';assert.ok(['recipe_request','cook_recipes','authorized_cooking','cook_completion'].includes(resumeAt));
  const branch=process.argv.includes('--branch-before-instruction');assert.ok(!branch||handoff&&resumeName&&resumeAt==='authorized_cooking');
  const run=resumeName&&!branch?join(root,resumeName):mkdtempSync(join(root,'core-meal-model-')),runId=Date.now();
  if(branch){
    const lines=readFileSync(join(root,resumeName!,'events.jsonl'),'utf8').trim().split('\n'),events=lines.map(line=>JSON.parse(line));
    const instruction=events.flatMap(e=>e.kind==='meal_commit'?e.records||[]:[]).find(r=>r.kind==='outgoing'&&r.action==='start_cooking');assert.ok(instruction);
    const boundary=events.findIndex(e=>e.kind==='message_received'&&e.key===instruction.source);assert.ok(boundary>0);
    writeFileSync(join(run,'events.jsonl'),lines.slice(0,boundary).join('\n')+'\n',{mode:0o600,flag:'wx'});
    writeFileSync(join(run,'branch.json'),JSON.stringify({sourceRun:resumeName,beforeSource:instruction.source,retainedEvents:boundary}),{mode:0o600,flag:'wx'});
  }
  journal=new Journal(join(run,'events.jsonl'));const store=journal;
  let serial=Math.max(0,...store.events.filter(e=>e.kind==='message_received').map(e=>Number(String((e.message as any)?.id).match(/core-(\d+)$/)?.[1]||0))),logical=0;const now=()=>Math.floor(Date.now()/1000)*1000;
  const config={accessToken:'synthetic',appSecret:'synthetic',verifyToken:'synthetic',phoneNumberId:'10001',wabaId:'10002',graphVersion:'v25.0',allowedSenders:['10000000001']};
  const roles=new ParticipantRoles(store,()=>config,now);await roles.initialize();await roles.bindCook('10000000002',true);
  const receive=(text:string,role='owner',extra:object={})=>{const message={id:`wamid.core-${++serial}`,from:role==='owner'?'10000000001':'10000000002',type:'text',text:{body:text},timestamp:String(Math.floor(now()/1000)),...extra};return store.append({kind:'message_received',key:`10001:${message.id}`,phoneNumberId:'10001',message,...roles.stamp(message)});};
  const voice=new VoiceReply(store,()=>({enabled:false,apiKey:'',voiceId:'',voiceName:'',sttModel:'scribe_v2',ttsModel:'eleven_multilingual_v2'}),()=>roles.configuration(),new AzureReply(store,()=>azure));
  const limitedFetch:typeof fetch=async(url,options)=>{
    if(ledger.used>=ledger.limit)throw Error('approved_budget_exhausted');assert.equal(new URL(String(url)).origin,new URL(azure.endpoint).origin);assert.ok(String(url).endsWith('/responses'));
    ledger.used++;writeFileSync(ledgerPath,JSON.stringify(ledger),{mode:0o600,flush:true});return fetch(url,options);
  };
  const runtime=new MealRuntime(store,roles,()=>azure,voice,{householdLed:true,model:(c,r,s)=>{logical++;return callAgent(c,r,limitedFetch,s);}});runtime.debounceMs=0;await runtime.initialize('home:initial');
  if(!resumeName){
    const setup=receive('Synthetic saved household recipe and preferences');store.append({kind:'reply_complete',key:setup.key});const before=stateOf(store,'home:initial'),ws=new MealWorkspace(before,sourceFrom(setup,'Synthetic saved recipe'));
    for(const b of roles.bindings())ws.put({...memberOf(ws.state,b.bindingKey)!,textLanguage:b.role==='owner'?'en':'hinglish',audioLanguage:null,confirmed:true});
    ws.put({...profileOf(ws.state)!,timezone:'Asia/Kolkata',timezoneConfirmed:true,communicationConfirmed:true});
    ws.apply({type:'dish',id:null,name:'Rice',aliases:['Steamed rice'],occasions:['lunch'],ingredients:[{name:'rice',quantity:'100 g'},{name:'water',quantity:'200 ml'},{name:'salt',quantity:'to taste'}],method:'Rinse rice, boil with the water and salt until tender, then rest.',references:[],yield:2,active:true,complete:true});await commitMeal(store,before,[...ws.changed.values()],'core-fixture');
  }
  const originalRice=structuredClone((store.events.find(e=>e.kind==='meal_commit'&&e.key==='core-fixture')!.records as any[]).find(d=>d.kind==='dish'&&d.name==='Rice')),rice=originalRice;
  const opened=receive('Synthetic cook window','cook');store.append({kind:'reply_complete',key:opened.key});
  let sendSerial=Math.max(0,...store.events.filter(e=>e.kind==='coordination_send_result').map(e=>Number(String(e.messageId).match(/core-sent-(\d+)$/)?.[1]||0)));
  const sends:any[]=[];const send=async(_c:unknown,to:string,text:string)=>{sends.push({role:to==='10000000001'?'owner':'cook',text});return {status:'accepted' as const,messageId:`core-sent-${++sendSerial}`};};
  const delivery=new MealDelivery(store,roles,voice,{text:send,choices:send,reaction:send,audio:send});delivery.sessionOnly=true;
  const results:any[]=[];let current='start';
  const stage=async(name:string,text:string,role='owner',extra:object={})=>{
    current=name;const calls=logical,used=ledger.used,started=performance.now(),source=receive(text,role,extra);await runtime.handle(source);await delivery.drain();
    const failures=store.events.filter(e=>e.kind==='meal_turn_failure'&&e.key===source.key).map(e=>e.reason),state=stateOf(store,'home:initial'),task=recordsOf(state,'session').at(-1);
    const item={name,logicalCalls:logical-calls,httpRequests:ledger.used-used,durationMs:Math.round(performance.now()-started),failures,progress:task?mealProgress(store,state,task):null};results.push(item);writeFileSync(join(run,`results-${runId}.json`),JSON.stringify({results,sends,budget:ledger.used,resumed:!!resumeName},null,2),{mode:0o600});console.log(JSON.stringify(item));assert.equal(failures.length,0,`stage_failed_${name}`);return source;
  };
  try{
    if(!resumeName){await stage('new_lunch','Hi, I want lunch today for two people.');
    await stage('tentative_menu','Maybe rice, spinach and lentil stew.');
    const offer=recordsOf(stateOf(store,'home:initial'),'outgoing').findLast(o=>o.role==='owner'&&o.choices.length);
    const choice=offer?.choices.find(c=>/yes|confirm|all three/i.test(c.label+' '+c.value));
    const receipt=offer&&store.events.find(e=>e.kind==='coordination_send_result'&&e.key===`${offer.id}:text`);
    await stage('confirm_menu','Yes, all three. Save that menu.','owner',choice&&receipt?{type:'interactive',context:{id:receipt.messageId},interactive:{button_reply:{id:choice.id,title:choice.label}}}:{});
    }
    let state=stateOf(store,'home:initial'),task=recordsOf(state,'session').at(-1)!;assert.ok(task);let meal=state.records[task.mealIds[0]] as any;
    assert.deepEqual(meal.dishIds.map((id:string)=>state.records[id].kind==='dish'?(state.records[id] as any).name.toLowerCase():null),['rice','spinach','lentil stew']);assert.deepEqual(state.records[rice.id],originalRice);assert.equal(sends.filter(s=>s.role==='cook').length,0,'menu_save_contacted_cook');
    if(!resumeName||resumeAt==='recipe_request'){await stage('recipe_and_check_request','Please ask the cook for her spinach and lentil stew ingredients and methods for two people, and have her check that all the ingredients for this lunch are available. Use the saved rice recipe.');assert.ok(sends.some(s=>s.role==='cook'),'cook_question_not_sent');}
    if(!resumeName||['recipe_request','cook_recipes'].includes(resumeAt))await stage('cook_recipes_and_availability','For two people: spinach uses spinach 200 g, oil 1 teaspoon and salt to taste; wash and sauté it in the oil with salt. Lentil stew uses lentils 100 g, water 300 ml and salt to taste; boil them together until soft. These are the complete lists and methods. I checked everything for the rice, spinach and lentil stew; all ingredients are available.','cook');
    state=stateOf(store,'home:initial');task=recordsOf(state,'session').at(-1)!;const progress=mealProgress(store,state,task);assert.ok(progress.ingredientsKnown&&progress.availabilityConfirmed&&progress.methodConfirmed,'prerequisites_not_recorded');
    if(!resumeName||resumeAt!=='cook_completion'){await stage('authorized_cooking','Tell the cook to prepare this lunch now for the two people, using those confirmed recipes.');state=stateOf(store,'home:initial');task=recordsOf(state,'session').at(-1)!;assert.ok(mealProgress(store,state,task).instructionSent,'instruction_not_sent');assert.match(sends.filter(s=>s.role==='cook').map(s=>s.text).join('\n'),/200\s*ml/i,'saved_rice_quantities_not_supplied_to_cook');}
    if(ledger.limit-ledger.used<2){current='cook_completion';throw Error('insufficient_remaining_budget_for_completion_review');}
    const done=await stage('cook_completion','Lunch is ready. Rice, spinach and lentil stew are all cooked.','cook');state=stateOf(store,'home:initial');task=recordsOf(state,'session').at(-1)!;assert.ok(mealProgress(store,state,task).cooked);assert.ok(recordsOf(state,'outgoing').some(o=>o.role==='owner'&&o.source===done.key),'owner_completion_missing');assert.deepEqual(state.records[rice.id],originalRice);
    if(ledger.used<=ledger.limit-2){const completed=structuredClone(state.records[task.mealIds[0]]),cookCount=sends.filter(s=>s.role==='cook').length;await stage('fresh_next_day_menu','For tomorrow’s lunch, save rice, cabbage and lentil stew for two people.');const next=stateOf(store,'home:initial'),nextTask=recordsOf(next,'session').at(-1)!;assert.equal(nextTask.date,sourceDay(next,new Date(now()+86400000).toISOString()));assert.equal((next.records[nextTask.mealIds[0]] as any).dishIds.length,3);assert.deepEqual(next.records[completed.id],completed);assert.equal(sends.filter(s=>s.role==='cook').length,cookCount);}
    const summaryPath=join(run,`summary-${runId}.json`);writeFileSync(summaryPath,JSON.stringify({passed:true,resumed:!!resumeName,resumeAt,results,httpRequestsUsed:ledger.used,limit:ledger.limit,realWhatsAppSends:0,voiceCalls:0},null,2),{mode:0o600});console.log(JSON.stringify({passed:true,resumed:!!resumeName,httpRequestsUsed:ledger.used,limit:ledger.limit,privateRun:run,summaryPath}));
  }catch(error){const summaryPath=join(run,`summary-${runId}.json`);writeFileSync(summaryPath,JSON.stringify({passed:false,resumed:!!resumeName,resumeAt,stage:current,reason:error instanceof Error?error.message:'unknown',results,httpRequestsUsed:ledger.used,limit:ledger.limit},null,2),{mode:0o600});console.log(JSON.stringify({passed:false,stage:current,httpRequestsUsed:ledger.used,limit:ledger.limit,privateRun:run,summaryPath}));process.exitCode=1;}
}finally{journal?.close();closeSync(lock);unlinkSync(`${ledgerPath}.lock`);}
