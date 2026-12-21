// Owner-approved capped provider evaluation. Synthetic conversations; no Meta sends.
import {existsSync,mkdirSync,readFileSync,writeFileSync,openSync,closeSync,unlinkSync} from 'node:fs';
import {join} from 'node:path';
import {loadEnvironment,Settings,privateDirectory} from '../src/config.ts';
import {Journal} from '../src/journal.ts';
import {ParticipantRoles} from '../src/participants.ts';
import {VoiceReply} from '../src/voice-reply.ts';
import {AzureReply} from '../src/ai-reply.ts';
import {MealRuntime} from '../src/meal-runtime.ts';
import {MealWorkspace,commitMeal,stateOf,recordsOf,memberOf,profileOf,sourceFrom} from '../src/meal-domain.ts';
import {MealResearch} from '../src/meal-research.ts';
import {callAgent} from '../src/agent-model.ts';
import {synthesize,supportedSpeechLanguages} from '../src/elevenlabs.ts';
import {localDate} from '../src/households.ts';
process.umask(0o077);loadEnvironment();const live=new Settings(privateDirectory()),azure=live.azure(),speech=live.voice();
if(!process.argv.includes('--approved'))throw Error('Explicit bounded provider approval required.');
const root=join(privateDirectory(),'meal-outcome-validation-2026-10-10');mkdirSync(root,{recursive:true,mode:0o700});
const lock=join(root,'running.lock'),fd=openSync(lock,'wx',0o600);closeSync(fd);
const budgetPath=join(root,'budget.json');const budget=existsSync(budgetPath)?JSON.parse(readFileSync(budgetPath,'utf8')):{model:0,voice:0};
if(process.argv.includes('--additional-five-approved')){budget.modelLimit=35;writeFileSync(budgetPath,JSON.stringify(budget),{mode:0o600});}
// Reusing this approval flag cannot increase its reserved ceiling on a later retry.
if(process.argv.includes('--new-capabilities-thirty-approved')){budget.capabilitiesModelLimit??=budget.model+30;budget.modelLimit=budget.capabilitiesModelLimit;writeFileSync(budgetPath,JSON.stringify(budget),{mode:0o600});}
const modelLimit=budget.modelLimit||30;if(!Number.isInteger(modelLimit)||modelLimit>65)throw Error('Unexpected approved model ceiling.');
const reserve=(kind:'model'|'voice')=>{if(budget[kind]>=(kind==='model'?modelLimit:5))throw Error('approved_provider_budget_exhausted');budget[kind]++;writeFileSync(budgetPath,JSON.stringify(budget),{mode:0o600});};
const run=join(root,`run-${Date.now()}`);mkdirSync(run,{mode:0o700});process.env.KITCHEN_DATA_DIR=run;
const store=new Journal(join(run,'events.jsonl'));const outcomes:any[]=[];
try{
  const config={accessToken:'synthetic-no-send',appSecret:'synthetic',verifyToken:'synthetic',phoneNumberId:'10001',wabaId:'10002',graphVersion:'v25.0',allowedSenders:['10000000001']};
  const clock=Math.floor(Date.now()/1000)*1000;const roles=new ParticipantRoles(store,()=>config,()=>clock);await roles.initialize();await roles.bindCook('10000000002',true);
  const voice=new VoiceReply(store,()=>speech,()=>config,new AzureReply(store,()=>azure));
  const model=async(c:typeof azure,r:Parameters<typeof callAgent>[1],signal:AbortSignal)=>{reserve('model');return callAgent(c,r,fetch,signal);};
  const research=new MealResearch(async url=>({url,status:200,text:url.includes('bing.com')?'<rss><item><title>Vegetable couscous</title><link>https://example.com/vegetable-couscous</link><description>A quick vegetable dinner</description></item></rss>':'<script type="application/ld+json">{"@type":"Recipe","name":"Vegetable couscous","recipeYield":"4","recipeIngredient":["200 g couscous","2 carrots","1 onion"],"recipeInstructions":["Prepare the vegetables and couscous."]}</script>'}));
  const runtime=new MealRuntime(store,roles,()=>azure,voice,{model,research,audioLanguages:['en','hi']});await runtime.initialize('home:initial');
  let serial=0;const receive=(text:string,role:'owner'|'cook'='owner')=>{const message={id:`synthetic-${++serial}`,from:role==='owner'?'10000000001':'10000000002',type:'text',text:{body:text},timestamp:String(clock/1000)};return store.append({kind:'message_received',key:`10001:${message.id}`,phoneNumberId:'10001',message,...roles.stamp(message)});};
  const seed=receive('Synthetic evaluation setup');const before=stateOf(store,'home:initial'),ws=new MealWorkspace(before,sourceFrom(seed,'Synthetic evaluation setup'));
  const cookWindow=receive('Synthetic open messaging window','cook');store.append({kind:'reply_complete',key:cookWindow.key});
  for(const b of roles.bindings())ws.put({...memberOf(ws.state,b.bindingKey)!,textLanguage:b.role==='owner'?'en':'hinglish',audioLanguage:b.role==='cook'?'hi':null,confirmed:true});
  ws.put({...profileOf(ws.state)!,timezone:'Asia/Kolkata',timezoneConfirmed:true,communicationConfirmed:true});
  for(const name of ['Dal rice','Paneer with roti','Vegetable pulao'])ws.apply({type:'dish',name,aliases:[],occasions:['dinner'],ingredients:name==='Dal rice'?[{name:'dal',quantity:'200g'},{name:'rice',quantity:'300g'}]:[],method:'',references:[],yield:4,active:true,complete:name==='Dal rice'});
  if(process.argv.includes('--completion-only')){const date=localDate(new Date().toISOString(),'Asia/Kolkata'),meal=ws.apply({type:'meal',date,occasion:'dinner'});ws.apply({type:'select_dish',mealId:meal.id,dishIds:[recordsOf(ws.state,'dish').find(d=>d.name==='Dal rice')!.id]});ws.apply({type:'headcount',mealId:meal.id,count:5});ws.apply({type:'readiness',mealId:meal.id,state:'ready',shortages:[]});}
  await commitMeal(store,before,[...ws.changed.values()],'fixture-seed');store.append({kind:'reply_complete',key:seed.key});
  const step=async(label:string,text:string,role:'owner'|'cook'='owner')=>{
    if(budget.model>=modelLimit)throw Error('approved_provider_budget_exhausted');runtime.maxCalls=Math.min(3,modelLimit-budget.model);
    const start=Date.now(),calls=budget.model,eventStart=store.events.length,event=receive(text,role);await runtime.handle(event);
    if(process.argv.includes('--new-capabilities'))for(let i=0;i<4;i++){
      const work=recordsOf(stateOf(store,'home:initial'),'source_job').some(j=>j.requestSource===event.key&&(j.status==='queued'||['completed','failed'].includes(j.status)&&!store.has('meal_source_continued',j.id)));if(!work||budget.model>=modelLimit)break;
      await runtime.processSources();runtime.maxCalls=Math.min(3,modelLimit-budget.model);await runtime.tick();
    }
    const state=stateOf(store,'home:initial'),messages=recordsOf(state,'outgoing').filter(m=>m.source===event.key);
    for(const m of messages){store.append({kind:'coordination_send_attempt',key:`${m.id}:text`,sourceKey:event.key,synthetic:true});store.append({kind:'coordination_send_result',key:`${m.id}:text`,status:'accepted',messageId:`synthetic-${m.id}`,synthetic:true});store.append({kind:'meal_delivery',key:m.id,status:'accepted',synthetic:true});}
    const result={label,milliseconds:Date.now()-start,calls:budget.model-calls,failed:store.events.slice(eventStart).some(e=>e.kind==='meal_turn_failure'),messages:messages.map(m=>({role:m.role,text:m.text,speech:m.speech,choices:m.choices})),meals:recordsOf(state,'meal'),memories:recordsOf(state,'memory'),profile:profileOf(state),sources:recordsOf(state,'source_job').map(j=>({status:j.status,operation:j.operation,result:j.result}))};outcomes.push(result);writeFileSync(join(run,'outcomes.json'),JSON.stringify(outcomes,null,2));console.log(JSON.stringify({label,milliseconds:result.milliseconds,calls:result.calls,failed:result.failed,messages:messages.length,choices:messages.reduce((n,m)=>n+m.choices.length,0)}));
  };
  if(process.argv.includes('--research-only'))await step('research-options','Find a new vegetarian dinner with carrots for tomorrow, beyond my saved options. Inspect the recipe source and tell me what is actually known, without guessing preparation time.');
  else if(process.argv.includes('--completion-only'))await step('completion-language',process.argv.includes('--second-wording')?'Khana tayyar hai — aaj ka dinner, dal chawal.':'Aaj dinner ka dal rice ban gaya hai.','cook');
  else {
  if(!process.argv.includes('--focus'))await step('dinner-options','What could we cook for dinner tonight?');
  await step('select-and-headcount','Let us have dal rice for five people tonight.');
  await step('ready-and-instruct','Everything needed for dal rice is already here. Please tell the cook to make dinner.');
  await step('cooked-report','Aaj dinner ka dal rice ban gaya hai.','cook');
  if(process.argv.includes('--new-capabilities')){await step('scoped-memory','For dinner tomorrow only, make the food less spicy. Do not change my usual preference.');await step('occasion-checker','For dinner, always ask the cook to check stock. Do not change who checks lunch.');await step('contact-policy','Do not proactively message me between 10 PM and 7 AM India time. If a meal question goes unanswered, follow up after 30 minutes, at most once.');}
  if(!process.argv.includes('--focus')){await step('irrelevant-memory','I go by bike.');await step('research-options','I do not want these saved options tomorrow. Find a new quick vegetarian dinner with carrots.');}
  }
  if(process.argv.includes('--voice')){
    const supported=await supportedSpeechLanguages(speech);const samples:Record<string,string>={en:"Hi, I'm Pimi. I'll help coordinate your meals.",hi:'नमस्ते, मैं पिमी हूँ। मैं आपके खाने की व्यवस्था में मदद करूँगी।',ta:'வணக்கம், நான் பிமி. உங்கள் உணவு ஏற்பாடுகளில் உதவுகிறேன்.',kn:'ನಮಸ್ಕಾರ, ನಾನು ಪಿಮಿ. ನಿಮ್ಮ ಊಟದ ವ್ಯವಸ್ಥೆಯಲ್ಲಿ ಸಹಾಯ ಮಾಡುತ್ತೇನೆ.'};
    const results=[];for(const [language,text] of Object.entries(samples)){if(!supported.includes(language)){results.push({language,supported:false});continue;}reserve('voice');const audio=await synthesize(speech,text,fetch,join(run,'voice'));results.push({language,supported:true,file:audio.file});}
    writeFileSync(join(run,'voice-samples.json'),JSON.stringify(results,null,2));console.log(JSON.stringify({voiceSamples:results.map(r=>({language:r.language,supported:r.supported})),listeningAcceptance:false}));
  }
  console.log(JSON.stringify({providerBudgetUsed:budget,metaSends:0,privateEvidenceDirectory:run}));
}finally{store.close();unlinkSync(lock);}
