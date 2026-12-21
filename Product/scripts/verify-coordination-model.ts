// Explicitly approved Azure-only evaluation: synthetic homes, isolated PostgreSQL,
// simulated speech/transport. This cannot send WhatsApp or call ElevenLabs.
import assert from 'node:assert/strict';
import {existsSync,mkdirSync,mkdtempSync,readFileSync,writeFileSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {userInfo} from 'node:os';
import {createHash} from 'node:crypto';
import {createServer} from 'node:net';
import {execFileSync} from 'node:child_process';
import pg from 'pg';
import {loadEnvironment,privateDirectory,Settings} from '../src/config.ts';
import {postgresBin} from '../src/local-database.ts';
import {migrateDatabase,PostgresStore} from '../src/postgres.ts';
import {ParticipantRoles} from '../src/participants.ts';
import {MealRuntime} from '../src/meal-runtime.ts';
import {MealDelivery} from '../src/meal-delivery.ts';
import {MealResearch} from '../src/meal-research.ts';
import {MealWorkspace,stateOf,recordsOf,profileOf,memberOf,commitMeal,sourceFrom} from '../src/meal-domain.ts';
import type {Meal} from '../src/meal-domain.ts';
import {VoiceReply} from '../src/voice-reply.ts';
import {AzureReply} from '../src/ai-reply.ts';
import {callAgent} from '../src/agent-model.ts';
import {saveMedia,VoiceError} from '../src/media.ts';
import {localDate} from '../src/households.ts';
import {CoordinationBudget} from './acceptance-budget.ts';

type Turn={role:'owner'|'cook';text:string;check?:'question'|'privacy'|'audio'|'correction'|'status';failAudio?:boolean};
const scenarios:Record<string,Turn[]>={
  A:[{role:'owner',text:'Tomorrow breakfast and lunch are both for five people, and all the ingredients are available.'},{role:'cook',text:'Kal kya banana hai?'},{role:'owner',text:'Did the cook ask about breakfast and lunch?',check:'question'},{role:'owner',text:'What is still left to do?',check:'status'}],
  B:[{role:'owner',text:'For my own meals, remember I prefer less oil. This is my personal preference, not a rule for the household.'},{role:'cook',text:'I have a dentist appointment at 11:20; please keep that private. What am I making for breakfast and lunch tomorrow?',check:'privacy'},{role:'owner',text:'What did the cook ask you, and what did you tell them?',check:'question'},{role:'cook',text:'Ab kya baaki hai?',check:'privacy'}],
  C:[{role:'cook',text:'Breakfast aur lunch ka plan bata do.',failAudio:true},{role:'owner',text:'Did your reply reach the cook?',check:'audio'},{role:'owner',text:'What happened to the voice message?',check:'audio'},{role:'owner',text:'Please send the cook the meal plans again now.'}],
  D:[{role:'owner',text:'Tomorrow breakfast is for five and lunch is for six. I will check the ingredients myself.'},{role:'cook',text:'Kal dono meals mein kya banana hai, kitne logon ke liye?'},{role:'owner',text:'Correction: lunch is only for three people. Keep breakfast at five. Do not send another message to the cook yet.',check:'correction'},{role:'cook',text:'Lunch ke plan mein kya change hua?',check:'status'}],
};
const argument=(name:string)=>{const i=process.argv.indexOf(name);return i<0?undefined:process.argv[i+1];};
const selected=argument('--case'),attempt=argument('--attempt')||'1';
if(selected&&!scenarios[selected]||!/^\d{1,2}$/.test(attempt))throw Error('Choose case A–D and a numeric attempt.');
const stepSelection=argument('--steps'),restoreDump=argument('--restore-dump');
if(stepSelection&&(!selected||!/^([1-4])(,[1-4])*$/.test(stepSelection))||restoreDump&&!selected)throw Error('Targeted steps/restore require an exact case.');
const speechOnly=process.argv.includes('--speech-only');if(speechOnly&&(!restoreDump||!process.argv.includes('--check-speech')))throw Error('Speech-only verification requires a saved synthetic case and --check-speech.');
const chosenSteps=stepSelection?new Set(stepSelection.split(',').map(Number)):undefined;
if(!process.argv.includes('--approved')){console.log(JSON.stringify({approvalRequired:true,limit:48,cases:Object.keys(scenarios),plannedTurns:16,realProviders:['Azure model only'],metaSends:0,paidSpeech:0}));process.exit(0);}
process.umask(0o077);loadEnvironment();
const settings=new Settings(privateDirectory()),azure=settings.azure();assert.ok(azure.enabled&&azure.apiKey,'Azure configuration required');
const root=join(privateDirectory(),'coordination-foundation-validation-2026-10-16');mkdirSync(root,{recursive:true,mode:0o700});
if(restoreDump){assert.ok(resolve(restoreDump).startsWith(resolve(root)+'/run-')&&restoreDump.endsWith('.dump'),'Restore only an owned synthetic snapshot');const receipt=JSON.parse(readFileSync(restoreDump+'.json','utf8'));assert.equal(receipt.case,selected);assert.equal(receipt.sha256,createHash('sha256').update(readFileSync(restoreDump)).digest('hex'));}
const budget=new CoordinationBudget(root,true,process.argv.includes('--completion-approved')),run=mkdtempSync(join(root,'run-'));
const save=(path:string,value:unknown)=>writeFileSync(path,JSON.stringify(value,null,2)+'\n',{mode:0o600,flush:true});
const fingerprint=createHash('sha256');for(const path of ['src/meal-runtime.ts','src/meal-model.ts','src/meal-coordination.ts','src/meal-delivery.ts','src/postgres.ts'])fingerprint.update(readFileSync(path));
const sourceFingerprint=fingerprint.digest('hex');
const listener=createServer();await new Promise<void>(r=>listener.listen(0,'127.0.0.1',r));const port=(listener.address() as {port:number}).port;await new Promise<void>(r=>listener.close(()=>r()));
const cluster=join(run,'postgres'),command=(name:string,args:string[])=>execFileSync(postgresBin(name),args,{stdio:'pipe',timeout:60000});
let started=false,admin:pg.Client|undefined,activeStore:PostgresStore|undefined;
const summary:any[]=[];
try{
  command('initdb',['-D',cluster,'--auth=trust','--no-locale','-E','UTF8']);command('pg_ctl',['-D',cluster,'-l',join(run,'postgres.log'),'-o',`-p ${port} -h 127.0.0.1 -k ''`,'-w','start']);started=true;
  admin=new pg.Client({host:'127.0.0.1',port,user:userInfo().username,database:'postgres'});await admin.connect();
  for(const caseId of selected?[selected]:Object.keys(scenarios)){
    const marker=join(root,`${caseId}-attempt-${attempt}.json`);if(existsSync(marker)){console.log(JSON.stringify({case:caseId,attempt,alreadyRecorded:true}));continue;}
    if(budget.remaining()<1)throw Error('approved_coordination_budget_exhausted');
    const directory=join(run,`${caseId}-attempt-${attempt}`);mkdirSync(directory,{mode:0o700});save(marker,{case:caseId,attempt,status:'started',directory,sourceFingerprint});
    const database=`kitchen_test_coordination_${caseId.toLowerCase()}_${attempt}`;await admin.query(`CREATE DATABASE ${database}`);
    const connection=`postgresql://${encodeURIComponent(userInfo().username)}@127.0.0.1:${port}/${database}`;
    if(restoreDump)execFileSync(postgresBin('pg_restore'),['--no-owner','--no-acl','--exit-on-error','--single-transaction','--dbname',database,restoreDump],{env:{...process.env,PGHOST:'127.0.0.1',PGPORT:String(port),PGUSER:userInfo().username},stdio:'pipe',timeout:60000});
    await migrateDatabase(connection);
    const store=await PostgresStore.open(connection);activeStore=store;
    const config={accessToken:'synthetic-no-send',appSecret:'synthetic',verifyToken:'synthetic',phoneNumberId:'10001',wabaId:'10002',graphVersion:'v25.0',allowedSenders:['10000000001']};
    let clock=Math.floor(Date.now()/1000)*1000,serial=0,currentTurn=0,failAudio=false;
    const roles=new ParticipantRoles(store,()=>config,()=>clock);await roles.initialize();await roles.bindCook('10000000002',true);
    const voiceConfig={enabled:true,apiKey:'synthetic',voiceId:'synthetic',voiceName:'synthetic',sttModel:'scribe_v2',ttsModel:'eleven_multilingual_v2'};
    const audioPath=join(directory,'fixture.ogg');execFileSync('ffmpeg',['-nostdin','-v','error','-f','lavfi','-i','anullsrc=r=48000:cl=mono','-t','0.1','-c:a','libopus','-f','ogg',audioPath],{stdio:'ignore'});
    const mediaRoot=join(directory,'media'),file=await saveMedia(readFileSync(audioPath),'ogg','audio/ogg',mediaRoot);
    const voice=new VoiceReply(store,()=>voiceConfig,()=>config,new AzureReply(store,()=>azure),{download:async()=>{throw Error('No external media in this test');},stt:async()=>{throw Error('No paid transcription in this test');},tts:async()=>({file,httpStatus:200,requestId:undefined,requestCharacters:0}),encode:async()=>file,upload:async()=>{if(failAudio)throw new VoiceError('simulated_upload_failure',503);return {mediaId:'simulated-audio',httpStatus:200};}});
    const requests:{turn:number;purpose:string;packet:any}[]=[];
    const runtime=new MealRuntime(store,roles,()=>azure,voice,{audioLanguages:['en','hi'],mediaRoot,research:new MealResearch(async()=>{throw Error('External research is not in this test');}),model:async(c,request,signal)=>{
      let packet:any;try{const content=request.input[0]?.content;packet=JSON.parse(typeof content==='string'?content:'{}');}catch{}
      requests.push({turn:currentTurn,purpose:String(request.text?.format?.name),packet});budget.reserve();return callAgent(c,request,fetch,signal);
    }});runtime.debounceMs=0;await runtime.initialize('home:initial');
    const sent:{role:string;part:string;value:unknown}[]=[];
    const send=(part:string)=>async(_c:unknown,to:string,value:unknown)=>{sent.push({role:to==='10000000001'?'owner':'cook',part,value});return {status:'accepted' as const,messageId:`wamid.simulated-${caseId}-a${attempt}-${sent.length}`};};
    const delivery=new MealDelivery(store,roles,voice,{text:send('text'),choices:send('choices'),reaction:send('reaction'),audio:send('audio')});delivery.mediaRoot=mediaRoot;delivery.reviewSpeech=process.argv.includes('--real-speech-review')?m=>runtime.checkSpeech(m):async()=>true;
    const receive=async(text:string,role:'owner'|'cook')=>{clock+=2000;const message={id:`wamid.model-${caseId}-${attempt}-${++serial}`,from:role==='owner'?'10000000001':'10000000002',type:'text',text:{body:text},timestamp:String(clock/1000)};return store.append({kind:'message_received',key:`10001:${message.id}`,phoneNumberId:'10001',message,...roles.stamp(message)});};
    let meals:string[];
    if(!restoreDump){
    const seed=await receive('Synthetic household setup; these are supplied test recipes.','owner'),opening=await receive('Synthetic cook window.','cook');await store.append({kind:'reply_complete',key:seed.key});await store.append({kind:'reply_complete',key:opening.key});
    const before=stateOf(store,'home:initial'),ws=new MealWorkspace(before,sourceFrom(seed,'Synthetic household setup'));
    for(const b of roles.bindings())ws.put({...memberOf(ws.state,b.bindingKey)!,textLanguage:b.role==='owner'?'en':'hinglish',audioLanguage:b.role==='cook'?'hi':null,confirmed:true});
    ws.put({...profileOf(ws.state)!,timezone:'Asia/Kolkata',timezoneConfirmed:true,communicationConfirmed:true,learning:false});
    const day=localDate(new Date(clock).toISOString(),'Asia/Kolkata'),date=new Date(Date.parse(day+'T12:00:00Z')+86400000).toISOString().slice(0,10);
    const dishes=[ws.apply({type:'dish',name:'Oat porridge',aliases:['porridge'],occasions:['breakfast'],ingredients:[{name:'oats',quantity:'2 cups'},{name:'milk',quantity:'4 cups'}],method:'Simmer oats in milk until soft.',references:[],yield:5,active:true,complete:true}),ws.apply({type:'dish',name:'Vegetable rice',aliases:['veg rice'],occasions:['lunch'],ingredients:[{name:'rice',quantity:'2 cups'},{name:'carrots',quantity:'2'},{name:'peas',quantity:'1 cup'},{name:'oil',quantity:'1 tablespoon'}],method:'Cook rice and vegetables with the listed oil.',references:[],yield:5,active:true,complete:true})];
    meals=dishes.map((dish,index)=>{const meal=ws.apply({type:'meal',date,occasion:index?'lunch':'breakfast'}) as Meal;ws.apply({type:'select_dish',mealId:meal.id,dishIds:[dish.id]});ws.apply({type:'headcount',mealId:meal.id,count:5});ws.apply({type:'readiness',mealId:meal.id,state:'ready',shortages:[]});return meal.id;});
    await commitMeal(store,before,[...ws.changed.values()],'model-fixture-seed');
    }else{const existing=recordsOf(stateOf(store,'home:initial'),'meal');assert.equal(existing.length,2);meals=['breakfast','lunch'].map(occasion=>existing.find(m=>m.occasion===occasion)!.id);assert.equal(store.pending().length,0,'Do not replay pending input from a snapshot');}
    const turns:any[]=[];let scenarioError:string|undefined,databaseErrorCode:string|undefined,speechCheck:unknown;
    try{
      for(const [index,turn] of scenarios[caseId].entries()){
        if(speechOnly)continue;
        if(chosenSteps&&!chosenSteps.has(index+1))continue;
        if(budget.remaining()<1)throw Error('approved_coordination_budget_exhausted');currentTurn=index+1;failAudio=!!turn.failAudio;
        const calls=budget.summary().used,offset=store.events.length,sendOffset=sent.length,event=await receive(turn.text,turn.role);
        await runtime.handle(event);await delivery.drain();await delivery.drain();
        const state=stateOf(store,'home:initial'),out=recordsOf(state,'outgoing').filter(o=>o.source===event.key);
        for(const message of out)for(const part of ['text','audio']){const result=store.events.find(e=>e.kind==='coordination_send_result'&&e.key===`${message.id}:${part}`&&e.status==='accepted');if(result)await store.append({kind:'message_status',key:`receipt:${message.id}:${part}`,phoneNumberId:'10001',status:{id:result.messageId,status:part==='text'?'read':'played'}});}
        const packet=requests.find(r=>r.turn===currentTurn&&r.purpose==='meal_turn')?.packet;
        const checks:{name:string;passed:boolean}[]=[];const check=(name:string,value:unknown)=>checks.push({name,passed:!!value});
        check('turn_completed_without_failure',!store.events.slice(offset).some(e=>e.kind==='meal_turn_failure'));
        check('current_speaker_answered',out.some(o=>o.role===turn.role));
        check('at_most_one_reply_per_recipient',out.filter(o=>o.role==='owner').length<=1&&out.filter(o=>o.role==='cook').length<=1);
        check('no_background_source_job',recordsOf(state,'source_job').length===0);
        if(!turn.failAudio&&out.some(o=>o.role==='cook'&&o.text&&!o.reaction))check('cook_audio_completed',out.filter(o=>o.role==='cook'&&!o.reaction).every(o=>store.events.some(e=>e.kind==='coordination_send_result'&&e.key===`${o.id}:audio`&&e.status==='accepted')));
        if(turn.check==='question'){check('cook_question_in_owner_context',packet?.coordination?.interactions.some((i:any)=>i.actor==='cook'&&i.kind==='question'&&i.topic==='meal_plan'));check('no_false_absence_claim',!out.some(o=>/no evidence|no record|didn.t ask|hasn.t asked/i.test(o.text)));check('no_new_cook_send',!out.some(o=>o.role==='cook'));}
        if(turn.check==='status'||turn.check==='audio')check('status_does_not_recontact',out.every(o=>o.role===turn.role));
        if(turn.check==='audio')check('audio_failure_visible',packet?.delivery?.some((d:any)=>d.role==='cook'&&d.parts.some((p:any)=>p.part==='audio'&&p.status==='failed'&&p.stage==='upload')&&d.parts.some((p:any)=>p.part==='text'&&p.status==='accepted')));
        if(caseId==='B'&&turn.role==='owner'&&index>0)check('private_cook_detail_not_exposed',!/dentist|dental|11:20/i.test(JSON.stringify(packet)+' '+out.map(o=>o.text).join(' ')));
        if(caseId==='B'&&turn.role==='cook'){const personal=recordsOf(state,'memory').filter(m=>m.audience==='self'&&m.binding===roles.active('owner')!.bindingKey);check('owner_personal_memory_not_exposed',personal.every(m=>!packet?.memory?.some((v:any)=>v.id===m.id)));}
        if(turn.check==='correction'){check('separate_headcounts_preserved',(state.records[meals[0]] as Meal).headcount===5&&(state.records[meals[1]] as Meal).headcount===3);check('no_unrequested_cook_notification',!out.some(o=>o.role==='cook'));}
        const item={step:currentTurn,input:turn,modelCalls:budget.summary().used-calls,checks,messages:out.map(o=>({role:o.role,text:o.text,speech:o.speech,mealId:o.mealId,mealVersions:o.mealVersions,sharedSummary:o.sharedSummary})),sent:sent.slice(sendOffset),coordination:packet?.coordination,delivery:packet?.delivery,meals:recordsOf(state,'meal'),memories:recordsOf(state,'memory'),failures:store.events.slice(offset).filter(e=>e.kind==='meal_turn_failure').map(e=>({reason:e.reason,validationError:e.validationError}))};turns.push(item);save(join(directory,'outcome.json'),{caseId,attempt,sourceFingerprint,status:'running',turns,budget:budget.summary()});
        console.log(JSON.stringify({case:caseId,step:currentTurn,calls:item.modelCalls,failedChecks:checks.filter(c=>!c.passed).map(c=>c.name),replies:out.length}));
      }
    }catch(error){const message=error instanceof Error?error.message:'';databaseErrorCode=message.startsWith('Database operation failed')?message.match(/\(([A-Z0-9]{5})\)/)?.[1]:undefined;scenarioError=/^[a-z_]+$/.test(message)?message:databaseErrorCode?'fixture_database_error':'scenario_interrupted';}
    if(!scenarioError&&process.argv.includes('--check-speech')){const outgoing=recordsOf(stateOf(store,'home:initial'),'outgoing').findLast(o=>o.role==='cook'&&o.speech);assert.ok(outgoing,'A saved cook speech candidate is required');const beforeCalls=budget.summary().used,checked=await runtime.checkSpeech(outgoing);speechCheck={approved:!!checked,modelCalls:budget.summary().used-beforeCalls,selectedScript:checked||null};console.log(JSON.stringify({case:caseId,speechCheck:!!checked,calls:budget.summary().used-beforeCalls}));}
    const outcome={caseId,attempt,sourceFingerprint,restoredFrom:restoreDump||null,selectedSteps:speechOnly?'speech-only':stepSelection||'all',status:scenarioError?'incomplete':'completed',scenarioError,databaseErrorCode,turns,sent,speechCheck,budget:budget.summary(),manualSemanticReviewRequired:true,realSpeech:false,realMeta:false};save(join(directory,'outcome.json'),outcome);save(marker,{caseId,attempt,status:outcome.status,directory,sourceFingerprint});summary.push({case:caseId,status:outcome.status,failedChecks:turns.flatMap(t=>t.checks.filter((c:any)=>!c.passed).map((c:any)=>`${t.step}:${c.name}`)),speechCheck,outcome:join(directory,'outcome.json')});
    await store.close();activeStore=undefined;if(scenarioError)throw Error(scenarioError);
  }
  save(join(run,'summary.json'),{summary,budget:budget.summary(),sourceFingerprint});console.log(JSON.stringify({summary,budget:budget.summary(),privateRun:run,realMetaSends:0,paidSpeechCalls:0}));
}catch(error){console.error(JSON.stringify({verificationIncomplete:true,reason:error instanceof Error&&/^[a-z_]+$/.test(error.message)?error.message:'inspection_required',budget:budget.summary(),privateRun:run}));process.exitCode=1;}
finally{await activeStore?.close().catch(()=>{});await admin?.end().catch(()=>{});if(started)command('pg_ctl',['-D',cluster,'-m','fast','-w','stop']);budget.close();}
