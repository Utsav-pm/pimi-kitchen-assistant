// Two isolated component checks using the remaining recorded acceptance budget.
// Each case makes at most one real model request; the other component is mocked.
// Synthetic data, mocked delivery, no speech, Meta traffic or live state writes.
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
import type {Meal} from '../src/meal-domain.ts';
import {callAgent} from '../src/agent-model.ts';
import {AcceptanceBudget} from './acceptance-budget.ts';

if(!process.argv.includes('--live')){console.log(JSON.stringify({dryRun:true,maxModelRequests:2,components:['coordinator','reviewer'],speechCalls:0,metaSends:0}));process.exit(0);}
process.umask(0o077);loadEnvironment();
const root=join(privateDirectory(),'meal-outcome-validation-2026-10-10'),budget=new AcceptanceBudget(root);
const results:any[]=[];
try{
  if(budget.remaining('model')<2)throw Error('Two existing approved model reservations are required.');
  const directory=mkdtempSync(join(root,'ingredient-handoff-'));
  const azure=new Settings(privateDirectory()).azure();
  const config={accessToken:'fixture',appSecret:'fixture',verifyToken:'fixture',phoneNumberId:'10001',wabaId:'10002',graphVersion:'v25.0',allowedSenders:['10000000001']};
  const items=[{name:'rice',quantity:'1 cup'},{name:'peas',quantity:'200 g'},{name:'oil',quantity:'1 tbsp'},{name:'salt',quantity:''}];
  for(const component of ['coordinator','reviewer']){
    const path=join(directory,component);mkdirSync(path,{mode:0o700});const store=new Journal(join(path,'events.jsonl'));
    const now=Math.floor(Date.now()/1000)*1000,day=new Date(now).toISOString().slice(0,10);
    const roles=new ParticipantRoles(store,()=>config,()=>now);await roles.initialize();
    const voice=new VoiceReply(store,()=>({enabled:false,apiKey:'fixture',voiceId:'fixture',voiceName:'fixture',sttModel:'fixture',ttsModel:'fixture'}),()=>config,new AzureReply(store,()=>azure));
    let serial=0,paid=0;const requests:any[]=[];
    const receive=(text:string)=>{const message={id:`wamid.handoff-${component}-${++serial}`,from:'10000000001',type:'text',text:{body:text},timestamp:String(now/1000)};return store.append({kind:'message_received',key:`10001:${message.id}`,phoneNumberId:'10001',message,...roles.stamp(message)});};
    const runtime=new MealRuntime(store,roles,()=>azure,voice,{model:async(c,request,signal)=>{
      requests.push(request);const reviewer=(request.text?.format as any)?.name==='meal_check';
      if(reviewer===(component==='reviewer')){
        if(paid>=1)throw Error('This component already used its one real request.');
        budget.reserve('model');paid++;return callAgent(c,request,fetch,signal);
      }
      return {status:'completed',text:JSON.stringify(reviewer?{approved:true,factsApproved:true,issues:[],rewrites:[],clarification:null}:{scope:'meal',decision:'reply',observations:[],messages:[{role:'owner',mealId:`meal:${day}:dinner`,topic:'stock_check',text:'Please check the listed ingredients and tell me what is missing.',speech:'',choices:[],reaction:null,contactClaims:[]}],requiresReview:false}),output:[],durationMs:1};
    }});runtime.debounceMs=0;runtime.maxCalls=2;runtime.deadlineMs=60000;
    const sent:string[]=[];const send=async(_c:unknown,_to:unknown,text:string)=>{sent.push(text);return {status:'accepted' as const,messageId:`fixture-send-${sent.length}`};};
    const delivery=new MealDelivery(store,roles,voice,{text:send,choices:send,reaction:async()=>{throw Error('Unexpected reaction');},audio:async()=>{throw Error('Unexpected speech');}});
    try{
      await runtime.initialize('home:initial');const seed=receive('Synthetic fixture setup');
      const before=stateOf(store,'home:initial'),ws=new MealWorkspace(before,sourceFrom(seed,'Synthetic setup'),new Date(now).toISOString());
      const binding=roles.active('owner')!.bindingKey;ws.put({...memberOf(ws.state,binding)!,textLanguage:'en',audioLanguage:null,confirmed:true});
      ws.put({...profileOf(ws.state)!,timezone:'UTC',timezoneConfirmed:true,communicationConfirmed:true});
      const dish=ws.apply({type:'dish',name:'Peas rice',ingredients:items,method:'Cook as agreed.',yield:4,active:true,complete:false});
      const meal=ws.apply({type:'meal',date:day,occasion:'dinner'}) as Meal;ws.apply({type:'select_dish',mealId:meal.id,dishIds:[dish.id]});
      ws.apply({type:'headcount',mealId:meal.id,count:4});ws.apply({type:'requirements',mealId:meal.id,items});ws.apply({type:'delegate_check',mealId:meal.id,checker:'owner'});
      await commitMeal(store,before,[...ws.changed.values()],'synthetic-handoff-setup');store.append({kind:'reply_complete',key:seed.key});
      await runtime.handle(receive('Please send the saved dinner ingredients and quantities for four, then ask me what is missing. Keep the unrecorded salt amount unknown.'));
      await delivery.drain();const state=stateOf(store,'home:initial'),current=state.records[meal.id] as Meal,text=sent.join('\n'),normal=text.toLowerCase().replace(/\s/g,'');
      const checks={onePaidRequest:paid===1,oneMessage:sent.length===1,allItems:items.every(i=>text.toLowerCase().includes(i.name)),knownQuantities:items.filter(i=>i.quantity).every(i=>normal.includes(i.quantity.replace(/\s/g,''))),unknownPreserved:/unknown|not specified|not recorded|unspecified|not saved|not provided|to confirm/i.test(text),noFailure:!store.events.some(e=>e.kind==='meal_turn_failure'),notInventedReady:current.readiness!=='ready'&&current.cooking==='unknown',requirementsUnchanged:JSON.stringify(current.requirements)===JSON.stringify(items)};
      writeFileSync(join(path,'review.json'),JSON.stringify({component,requests,sent,checks,state},null,2),{mode:0o600});
      results.push({component,paidRequests:paid,checks,passed:Object.values(checks).every(Boolean)});
    }finally{runtime.stop();store.close();}
  }
  const result={directory,results,budget:budget.summary(),componentChecksOnly:true,metaSends:0,speechCalls:0};
  writeFileSync(join(directory,'summary.json'),JSON.stringify(result,null,2),{mode:0o600});console.log(JSON.stringify(result));
  if(results.some(r=>!r.passed))process.exitCode=1;
}catch{console.error('Ingredient handoff check incomplete; inspect private evidence before retrying.');process.exitCode=1;}
finally{budget.close();}
