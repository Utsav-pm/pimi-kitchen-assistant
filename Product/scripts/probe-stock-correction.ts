// Supplemental stock/recipe checks; the durable approved ledger is the total cap.
// Fictional data and mocked transport only; no production state or speech access.
import {mkdirSync,mkdtempSync,writeFileSync} from 'node:fs';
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
import {StockCorrectionBudget} from './acceptance-budget.ts';

const scenarios={
  ambiguity:'All the dinner ingredients are available except cloves.',
  correction:'By cloves I meant the whole spice, not garlic. Please correct the stock check.',
  substitution:'Change the saved peas rice recipe and this dinner to use 1 cup carrots instead of peas. Keep rice and garlic unchanged. This is a recipe change, not a stock report.',
};
const at=process.argv.indexOf('--case'),selected=at<0?undefined:process.argv[at+1];
if(selected&&!Object.hasOwn(scenarios,selected))throw Error('Unknown stock-correction case.');
const cases=Object.keys(scenarios).filter(c=>!selected||selected===c) as (keyof typeof scenarios)[];
if(!process.argv.includes('--live')){console.log(JSON.stringify({dryRun:true,cases,maxRequests:cases.length*3,metaSends:0,speechCalls:0}));process.exit(0);}
process.umask(0o077);loadEnvironment();const root=join(privateDirectory(),'meal-outcome-validation-2026-10-10');
const budget=new StockCorrectionBudget(root,process.argv.includes('--approved'),process.argv.includes('--completion-approved'));
try{
  if(budget.remaining()<cases.length*3)throw Error('Insufficient remaining supplemental allowance for selected cases.');
  const directory=mkdtempSync(join(root,'stock-correction-')),azure=new Settings(privateDirectory()).azure(),results:any[]=[];
  const config={accessToken:'fixture',appSecret:'fixture',verifyToken:'fixture',phoneNumberId:'10001',wabaId:'10002',graphVersion:'v25.0',allowedSenders:['10000000001']};
  for(const name of cases){
    const path=join(directory,name);mkdirSync(path,{mode:0o700});const store=new Journal(join(path,'events.jsonl'));
    const now=Math.floor(Date.now()/1000)*1000,day=new Date(now).toISOString().slice(0,10),roles=new ParticipantRoles(store,()=>config,()=>now);await roles.initialize();
    const voice=new VoiceReply(store,()=>({enabled:false,apiKey:'fixture',voiceId:'fixture',voiceName:'fixture',sttModel:'fixture',ttsModel:'fixture'}),()=>config,new AzureReply(store,()=>azure));
    let serial=0,paid=0;const receive=(text:string)=>{const message={id:`wamid.stock-${name}-${++serial}`,from:'10000000001',type:'text',text:{body:text},timestamp:String(now/1000)};return store.append({kind:'message_received',key:`10001:${message.id}`,phoneNumberId:'10001',message,...roles.stamp(message)});};
    const runtime=new MealRuntime(store,roles,()=>azure,voice,{model:async(c,request,signal)=>{
      if(paid>=3)throw Error('Case request ceiling reached.');budget.reserve();paid++;return callAgent(c,request,fetch,signal);
    }});runtime.debounceMs=0;runtime.maxCalls=3;runtime.deadlineMs=60000;
    const sent:string[]=[];const send=async(_c:unknown,_to:unknown,text:string)=>{sent.push(text);return {status:'accepted' as const,messageId:`fixture-${sent.length}`};};
    const delivery=new MealDelivery(store,roles,voice,{text:send,choices:send,reaction:async()=>{throw Error('Unexpected reaction');},audio:async()=>{throw Error('No speech allowed');}});
    try{
      await runtime.initialize('home:initial');const seed=receive('Synthetic fixture setup'),before=stateOf(store,'home:initial'),ws=new MealWorkspace(before,sourceFrom(seed,'Synthetic fixture'),new Date(now).toISOString());
      const binding=roles.active('owner')!.bindingKey;ws.put({...memberOf(ws.state,binding)!,textLanguage:'en',audioLanguage:null,confirmed:true});ws.put({...profileOf(ws.state)!,timezone:'UTC',timezoneConfirmed:true,communicationConfirmed:true});
      const items=[{name:'rice',quantity:'1 cup'},{name:'peas',quantity:'1 cup'},{name:'garlic',quantity:'3 cloves'}];
      const dish=ws.apply({type:'dish',name:'Peas rice',ingredients:items,method:'Cook peas, rice and garlic together.',yield:4,active:true,complete:true}) as Dish;
      const meal=ws.apply({type:'meal',date:day,occasion:'dinner'}) as Meal;ws.apply({type:'select_dish',mealId:meal.id,dishIds:[dish.id]});ws.apply({type:'headcount',mealId:meal.id,count:4});ws.apply({type:'requirements',mealId:meal.id,items});ws.apply({type:'delegate_check',mealId:meal.id,checker:'owner'});
      if(name==='correction'){const prior=receive(scenarios.ambiguity);store.append({kind:'reply_complete',key:prior.key});ws.apply({type:'readiness',mealId:meal.id,state:'missing',shortages:['garlic (3 cloves)']});}
      await commitMeal(store,before,[...ws.changed.values()],'synthetic-stock-fixture');store.append({kind:'reply_complete',key:seed.key});
      const original=structuredClone(stateOf(store,'home:initial').records[dish.id]);
      const input=receive(scenarios[name]);await runtime.handle(input);await delivery.drain();
      const state=stateOf(store,'home:initial'),current=state.records[meal.id] as Meal,currentDish=state.records[dish.id] as Dish;
      const output=recordsOf(state,'outgoing').filter(o=>o.source===input.key);
      const checks:Record<string,boolean>={noFailure:!store.events.some(e=>e.kind==='meal_turn_failure'),replySent:sent.length===1,noCookingInvented:current.cooking==='unknown',noArrivalInvented:current.procurement!=='arrived'};
      if(name==='substitution'){
        checks.requestedSubstitution=currentDish.ingredients.some(i=>i.name.toLowerCase().includes('carrot')&&i.quantity.includes('1'))&&!currentDish.ingredients.some(i=>i.name.toLowerCase()==='peas');
        checks.requirementsUpdated=current.requirements.some(i=>i.name.toLowerCase().includes('carrot'))&&!current.requirements.some(i=>i.name.toLowerCase()==='peas');
        checks.otherIngredientsPreserved=items.filter(i=>i.name!=='peas').every(i=>currentDish.ingredients.some(j=>j.name===i.name&&j.quantity===i.quantity));
        checks.notStockConfirmation=current.readiness!=='ready';
      }else{
        checks.recipeUnchanged=JSON.stringify(currentDish)===JSON.stringify(original);checks.requirementsUnchanged=JSON.stringify(current.requirements)===JSON.stringify(items);
        checks.noFalseShortage=current.shortages.length===0;
        if(name==='ambiguity')checks.clarification=output.some(o=>o.choices.length>=2||o.text.includes('?'))&&current.readiness!=='ready';
      }
      const result={name,paidRequests:paid,checks,passed:Object.values(checks).every(Boolean)};results.push(result);
      writeFileSync(join(path,'review.json'),JSON.stringify({result,sent,input:scenarios[name],state},null,2),{mode:0o600});
    }finally{runtime.stop();store.close();}
  }
  const summary={directory,results,budget:budget.summary(),metaSends:0,speechCalls:0};writeFileSync(join(directory,'summary.json'),JSON.stringify(summary,null,2),{mode:0o600});console.log(JSON.stringify(summary));
  if(results.some(r=>!r.passed))process.exitCode=1;
}catch{console.error('Stock-correction checks incomplete; inspect private evidence before retrying.');process.exitCode=1;}
finally{budget.close();}
