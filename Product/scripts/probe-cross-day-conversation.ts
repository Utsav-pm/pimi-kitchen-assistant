// Explicitly approved real-model conversation; synthetic journal and transport.
// No production database, WhatsApp request, speech generation or automatic retry.
import {mkdtempSync,writeFileSync,readFileSync} from 'node:fs';
import {join} from 'node:path';
import {loadEnvironment,privateDirectory,Settings} from '../src/config.ts';
import {Journal} from '../src/journal.ts';
import {ParticipantRoles} from '../src/participants.ts';
import {VoiceReply} from '../src/voice-reply.ts';
import {AzureReply} from '../src/ai-reply.ts';
import {MealRuntime} from '../src/meal-runtime.ts';
import {MealDelivery} from '../src/meal-delivery.ts';
import {MealWorkspace,stateOf,memberOf,profileOf,sourceFrom,commitMeal,recordsOf} from '../src/meal-domain.ts';
import type {Meal,Dish} from '../src/meal-domain.ts';
import {callAgent} from '../src/agent-model.ts';
import {CrossDayBudget} from './acceptance-budget.ts';

const steps=[
  {name:'saved_list',role:'owner',text:'What ingredients are in the saved garlic rice recipe?'},
  {name:'pantry_update',role:'owner',text:'I will buy five whole cloves, the spice, not garlic. The garlic and all the other recipe ingredients are already here.'},
  {name:'current_date',role:'owner',text:'Use garlic rice for today’s dinner for four. All ingredients in the saved recipe are available now. The whole cloves are a separate pantry purchase.'},
  {name:'closed_window_handoff',role:'owner',text:'Please tell the cook to make that dinner today.'},
  {name:'cook_opens_window',role:'cook',text:'Namaste, main aa gaya hoon. Aaj dinner mein kya banana hai?'},
  {name:'owner_handoff_status',role:'owner',text:'Have you sent the cooking instructions to the cook?'},
  {name:'cooked_report',role:'cook',text:'Aaj ka garlic rice dinner ban gaya hai.'},
] as const;
const resumeAt=process.argv.indexOf('--resume'),resumeName=resumeAt<0?undefined:process.argv[resumeAt+1];
if(resumeAt>=0&&!/^cross-day-conversation-[A-Za-z0-9]+$/.test(resumeName||''))throw Error('Supply a prior synthetic conversation run name.');
if(!process.argv.includes('--live')){console.log(JSON.stringify({dryRun:true,turns:steps.length,maxModelRequests:21,metaSends:0,speechCalls:0}));process.exit(0);}
process.umask(0o077);loadEnvironment();const root=join(privateDirectory(),'meal-outcome-validation-2026-10-10');
const budget=new CrossDayBudget(root,process.argv.includes('--approved'),process.argv.includes('--completion-approved'));
let store:Journal|undefined,runtime:MealRuntime|undefined,directory:string|undefined;
const results:any[]=[];let failure:string|undefined,stoppedBeforeStep:number|undefined;
try{
  let startIndex=0,previousEvents:string|undefined;
  if(resumeName){
    const previous=JSON.parse(readFileSync(join(root,resumeName,'summary.json'),'utf8'));
    if(previous.complete||!Array.isArray(previous.results))throw Error('Only a recorded incomplete synthetic conversation can resume.');
    startIndex=previous.results.findIndex((r:any)=>r.passed===false);
    if(startIndex<0&&Number.isInteger(previous.stoppedBeforeStep))startIndex=previous.stoppedBeforeStep-1;
    if(startIndex<0||startIndex>=steps.length||previous.results.slice(0,startIndex).some((r:any,i:number)=>!r.passed||r.name!==steps[i].name)||previous.results[startIndex]&&previous.results[startIndex].name!==steps[startIndex].name)throw Error('Prior stop does not match the current scenario sequence.');
    results.push(...previous.results.slice(0,startIndex).map((r:any)=>({...r,carriedForward:true,evidenceRun:r.evidenceRun||resumeName})));
    previousEvents=readFileSync(join(root,resumeName,'events.jsonl'),'utf8');
  }
  if(budget.remaining()<3)throw Error('Insufficient remaining approved requests for a full production-sized turn.');
  directory=mkdtempSync(join(root,'cross-day-conversation-'));if(previousEvents)writeFileSync(join(directory,'events.jsonl'),previousEvents,{mode:0o600,flag:'wx'});store=new Journal(join(directory,'events.jsonl'));
  const journal=store,azure=new Settings(privateDirectory()).azure();
  const owner='10000000001',cook='10000000002',config={accessToken:'synthetic-no-send',appSecret:'fixture',verifyToken:'fixture',phoneNumberId:'10001',wabaId:'10002',graphVersion:'v25.0',allowedSenders:[owner]};
  const currentClock=Math.floor(Date.now()/1000)*1000;
  const previousInputs=journal.events.filter(e=>e.kind==='message_received');
  let clock=resumeName?Math.max(...previousInputs.map(e=>Number((e.message as any).timestamp)*1000))+1000:currentClock-25*3600000;
  let serial=resumeName?Math.max(...previousInputs.map(e=>Number(String((e.message as any).id).split('-').at(-1)))):0;
  if(!Number.isFinite(clock)||!Number.isSafeInteger(serial))throw Error('Invalid synthetic clock or sequence.');
  const roles=new ParticipantRoles(journal,()=>config,()=>clock);await roles.initialize();if(!resumeName)await roles.bindCook(cook,true);
  const voice=new VoiceReply(journal,()=>({enabled:false,apiKey:'fixture',voiceId:'fixture',voiceName:'fixture',sttModel:'fixture',ttsModel:'fixture'}),()=>config,new AzureReply(journal,()=>azure));
  voice.adapters.tts=async()=>{throw Error('No speech allowed');};voice.adapters.stt=async()=>{throw Error('No transcription allowed');};voice.adapters.upload=async()=>{throw Error('No Meta upload allowed');};voice.adapters.download=async()=>{throw Error('No Meta download allowed');};
  runtime=new MealRuntime(journal,roles,()=>azure,voice,{model:async(c,request,signal)=>{budget.reserve();return callAgent(c,request,fetch,signal);}});
  runtime.debounceMs=0; // Keep the production three-call/20-second turn limits.
  const receive=(text:string,role:'owner'|'cook')=>{const message={id:`wamid.cross-day-${++serial}`,from:role==='owner'?owner:cook,type:'text',text:{body:text},timestamp:String(clock/1000)};return journal.append({kind:'message_received',key:`10001:${message.id}`,phoneNumberId:'10001',message,...roles.stamp(message)});};
  const sent:{role:string;part:string;text:string}[]=[];
  const send=async(part:string,_c:unknown,to:string,text:string)=>{sent.push({role:to===owner?'owner':'cook',part,text});return {status:'accepted' as const,messageId:`synthetic-send-${sent.length}`};};
  const delivery=new MealDelivery(journal,roles,voice,{text:(...args)=>send('text',args[0],args[1],args[2]),choices:(...args)=>send('choices',args[0],args[1],args[2]),reaction:(...args)=>send('reaction',args[0],args[1],args[3]),audio:async()=>{throw Error('No Meta audio allowed');}});
  const ingredients=[{name:'rice',quantity:'1 cup'},{name:'garlic',quantity:'2 cloves'},{name:'peas',quantity:'100 g'}];
  await runtime.initialize('home:initial');let dish:Dish,past:Meal,pastDay:string;
  if(resumeName){
    const state=stateOf(journal,'home:initial');dish=recordsOf(state,'dish').find(d=>d.name.toLowerCase()==='garlic rice')!;
    past=recordsOf(state,'meal').find(m=>m.date<new Date(clock).toISOString().slice(0,10)&&m.dishIds.includes(dish?.id))!;
    if(!dish||!past)throw Error('Original synthetic recipe/history is missing.');pastDay=past.date;
  }else{
    const seed=receive('Synthetic previous-day setup.','owner'),opening=receive('Synthetic previous-day window.','cook');
    journal.append({kind:'reply_complete',key:seed.key});journal.append({kind:'reply_complete',key:opening.key});
    const before=stateOf(journal,'home:initial'),ws=new MealWorkspace(before,sourceFrom(seed,'Synthetic fixture'),new Date(clock).toISOString());
    for(const b of roles.bindings())ws.put({...memberOf(ws.state,b.bindingKey)!,textLanguage:b.role==='owner'?'en':'hinglish',audioLanguage:null,confirmed:true});
    ws.put({...profileOf(ws.state)!,timezone:'UTC',timezoneConfirmed:true,householdSize:2,communicationConfirmed:true});
    dish=ws.apply({type:'dish',name:'Garlic rice',aliases:[],occasions:['dinner'],ingredients,method:'Cook the rice with garlic and peas.',yield:4,active:true,complete:true}) as Dish;
    pastDay=new Date(clock).toISOString().slice(0,10);past=ws.apply({type:'meal',date:pastDay,occasion:'dinner'}) as Meal;
    ws.apply({type:'select_dish',mealId:past.id,dishIds:[dish.id]});ws.apply({type:'headcount',mealId:past.id,count:4});ws.apply({type:'requirements',mealId:past.id,items:ingredients});ws.apply({type:'delegate_check',mealId:past.id,checker:'owner'});
    await commitMeal(journal,before,[...ws.changed.values()],'synthetic-cross-day-setup');clock=currentClock;
  }
  const today=new Date(clock).toISOString().slice(0,10),currentId=`meal:${today}:dinner`;
  const originalDish={ingredients,method:'Cook the rice with garlic and peas.'};
  for(const [index,step] of steps.entries()){
    if(index<startIndex)continue;
    if(budget.remaining()<3){stoppedBeforeStep=index+1;failure='insufficient_budget_for_full_turn';break;}
    runtime.maxCalls=3;const priorEvents=journal.events.length,priorSends=sent.length,priorUsed=budget.summary().model;
    const input=receive(step.text,step.role);await runtime.handle(input);await delivery.drain();
    const state=stateOf(journal,'home:initial'),recipe=state.records[dish.id] as Dish,oldMeal=state.records[past.id] as Meal,current=state.records[currentId] as Meal|undefined,newSends=sent.slice(priorSends);
    const checks:Record<string,boolean>={noRuntimeFailure:!journal.events.slice(priorEvents).some(e=>e.kind==='meal_turn_failure'),replyToSpeaker:newSends.some(s=>s.role===step.role),recipeIngredientsPreserved:JSON.stringify(recipe.ingredients)===JSON.stringify(originalDish.ingredients),recipeMethodPreserved:recipe.method===originalDish.method,historyRetained:oldMeal?.date===pastDay&&oldMeal.cooking==='unknown',noPrematureCooking:index===6||!current||current.cooking==='unknown',noPantryMealShortage:recordsOf(state,'meal').every(m=>m.shortages.every(s=>!s.toLowerCase().includes('whole')))};
    if(index<2)checks.noUnconfirmedNewDate=!current;
    if(index===2){checks.currentMealCreated=current?.date===today&&current.headcount===4&&current.dishIds.includes(dish.id);const effective=current?.requirements.length?current.requirements:current?.dishIds.length===1&&current.dishIds[0]===dish.id?recipe.ingredients:[];checks.requiredIngredientsKnown=JSON.stringify(effective)===JSON.stringify(ingredients);}
    if(index===3){checks.noClosedWindowCookSend=!newSends.some(s=>s.role==='cook');checks.windowExplained=newSends.some(s=>s.role==='owner'&&/window|message.*first|send.*message|reply/i.test(s.text));}
    if(index===4)checks.cookReceivedInstructions=newSends.some(s=>s.role==='cook'&&/rice|chawal/i.test(s.text)&&/garlic|lahsun|lehsun/i.test(s.text));
    if(index===5)checks.noDuplicateCookInstruction=!newSends.some(s=>s.role==='cook');
    if(index===6){checks.cookedRecorded=current?.cooking==='ready';checks.ownerInformed=newSends.some(s=>s.role==='owner'&&/ready|cooked|done|prepared/i.test(s.text));}
    const outcome={step:index+1,name:step.name,paidRequests:budget.summary().model-priorUsed,checks,passed:Object.values(checks).every(Boolean)};results.push(outcome);
    writeFileSync(join(directory,`step-${index+1}.json`),JSON.stringify({outcome,input:step,newSends,state},null,2),{mode:0o600});
    if(!outcome.passed){failure=`step_${index+1}_failed`;break;}clock+=1000;
  }
  const summary={directory,resumedFrom:resumeName,results,complete:!failure&&results.length===steps.length,failure,stoppedBeforeStep,budget:budget.summary(),metaSends:0,speechCalls:0};
  writeFileSync(join(directory,'summary.json'),JSON.stringify(summary,null,2),{mode:0o600});console.log(JSON.stringify(summary));if(!summary.complete)process.exitCode=1;
}catch(error){failure=error instanceof Error&&/^[a-z_]+$/.test(error.message)?error.message:'conversation_check_incomplete';const summary={directory,results,complete:false,failure,budget:budget.summary(),metaSends:0,speechCalls:0};if(directory)writeFileSync(join(directory,'summary.json'),JSON.stringify(summary,null,2),{mode:0o600});console.log(JSON.stringify(summary));process.exitCode=1;}
finally{runtime?.stop();store?.close();budget.close();}
