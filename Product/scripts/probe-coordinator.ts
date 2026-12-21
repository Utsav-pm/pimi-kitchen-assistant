// Explicit real-model multi-turn evaluation on isolated synthetic data. Never sends WhatsApp messages.
import {mkdtempSync} from 'node:fs';
import {join} from 'node:path';
import {loadEnvironment,privateDirectory,Settings} from '../src/config.ts';
import type {RuntimeConfig} from '../src/config.ts';
import {Journal} from '../src/journal.ts';
import {ParticipantRoles} from '../src/participants.ts';
import {Kitchen} from '../src/kitchen.ts';
import {defaultRules,initialHousehold} from '../src/households.ts';
import {initializeAgent,agentState} from '../src/agent-state.ts';
import {VoiceReply} from '../src/voice-reply.ts';
import {AzureReply} from '../src/ai-reply.ts';
import {Coordinator} from '../src/coordinator.ts';
loadEnvironment();const settings=new Settings(privateDirectory());
const root=mkdtempSync(join(privateDirectory(),'coordinator-probe-'));let fixtureNo=0;
const owner='10000000001',cook='10000000002';const stores:Journal[]=[];
const results:{name:string;passed:boolean}[]=[];
const check=(name:string,passed:unknown)=>{const row={name,passed:!!passed};results.push(row);console.log(JSON.stringify(row));};
async function fixture(){
  const store=new Journal(join(root,`${++fixtureNo}.jsonl`));stores.push(store);const now=Math.floor(Date.now()/1000)*1000;let serial=0;
  const config:RuntimeConfig={accessToken:'fixture',appSecret:'fixture',verifyToken:'fixture',phoneNumberId:'10001',wabaId:'10002',graphVersion:'v25.0',allowedSenders:[owner]};
  const roles=new ParticipantRoles(store,()=>config,()=>now);await roles.initialize();await roles.bindCook(cook,true);
  for(const from of [owner,cook]){const message={id:`open-${from}`,from,type:'text',text:{body:'Hi'},timestamp:String(now/1000)};
    const e=store.append({kind:'message_received',key:`10001:${message.id}`,phoneNumberId:'10001',...roles.stamp(message),message});store.append({kind:'reply_complete',key:e.key,fixture:true});}
  await new Kitchen(store,roles,()=>settings.azure()).initialize(initialHousehold,{...defaultRules,inventoryBaselineMode:'needed'},[
    {id:'B01',kind:'meal',version:1,status:'enabled',name:'Moong dal chilla',category:'breakfast',evidence:'synthetic'},
    {id:'L01',kind:'meal',version:1,status:'enabled',name:'Fish curry with potato',category:'lunch',evidence:'synthetic'}]);await initializeAgent(store,roles,initialHousehold);
  const voice=new VoiceReply(store,()=>settings.voice(),()=>config,new AzureReply(store,()=>settings.azure()));
  const agent=new Coordinator(store,roles,()=>settings.azure(),voice);
  const enqueue=(role:'owner'|'cook',text:string)=>{const id=`turn-${++serial}`,message={id,from:role==='owner'?owner:cook,type:'text',text:{body:text},timestamp:String(now/1000)};
    return store.append({kind:'message_received',key:`10001:${id}`,phoneNumberId:'10001',...roles.stamp(message),message});};
  const turn=async(role:'owner'|'cook',text:string)=>{const e=enqueue(role,text),started=Date.now();
    try{await agent.handle(e);console.log(JSON.stringify({turn:serial,role,completed:true,durationMs:Date.now()-started}));return {...e,completed:true};}
    catch(error){console.log(JSON.stringify({turn:serial,role,completed:false,reason:error instanceof Error?error.message:'failed'}));return {...e,completed:false};}
  };
  return {store,turn,enqueue,run:(event:ReturnType<typeof enqueue>)=>agent.handle(event),state:()=>agentState(store.events,initialHousehold)!};
}
try{
  if(process.env.PROBE_VARIANT==='burst'){
    const f=await fixture();const first=f.enqueue('owner','Only breakfast tomorrow: moong dal chilla. Ingredients in two parts. First: green moong 200 g.');
    const second=f.enqueue('owner','Second: potato 1. This is the full list; please send it to the cook.');
    let completed=true;try{await f.run(first);}catch(error){completed=false;console.log(JSON.stringify({completed:false,reason:error instanceof Error?error.message:'failed'}));}
    const target=f.state().records.find(r=>r.kind==='task');
    check('burst_full_list_committed',completed&&target?.ingredientsConfirmed&&(target.items as unknown[]||[]).length===2);
    check('burst_both_inputs_consumed',completed&&f.store.has('reply_complete',first.key!)&&f.store.has('reply_complete',second.key!));
    check('burst_one_owner_response',completed&&f.state().records.filter(r=>r.kind==='message'&&r.recipientRole==='owner').length===1);
  }else if(process.env.PROBE_VARIANT==='heldout'){
    const f=await fixture();const first=await f.turn('cook','Sarso ka tel khatam ho gaya, agli baar 1 litre mangwana.');
    check('standalone_shortage_acknowledged',first.completed&&f.state().records.some(r=>r.kind==='need'&&r.status==='needed'));
    check('shortage_does_not_invent_meal',!f.state().records.some(r=>r.kind==='task'));
    const start=await f.turn('owner',"Only breakfast tomorrow, skip lunch: moong dal chilla. I'll send ingredients in two parts. First part: green moong 200 g.");
    const target=f.state().records.find(r=>r.kind==='task');check('multipart_preserved_and_waiting',start.completed&&!!target&&(target.items as unknown[]).length===1&&!target.ingredientsConfirmed);
    const finish=await f.turn('owner','Second part: potato 1. That is the whole list; please send it to the cook.');
    const complete=f.state().records.find(r=>r.id===target?.id);check('final_part_finishes_without_repeating_first',finish.completed&&complete?.ingredientsConfirmed&&(complete.items as unknown[]).length===2);
    const edit=await f.turn('owner',"For this breakfast only, leave out potato. Don't change what you remember for future breakfasts.");
    check('explicit_one_time_edit_no_reconfirmation',edit.completed&&(f.state().records.find(r=>r.id===target?.id)?.items as unknown[]||[]).length===1&&f.state().records.some(r=>r.kind==='recipe'&&(r.items as unknown[]).length===2));
    const later=await f.turn('owner',"I'll order later after the cook replies.");
    check('future_order_intention_is_not_completion',later.completed&&f.state().records.find(r=>r.id===target?.id)?.status!=='completed');
    const timing=await f.turn('owner','For this breakfast check only, remind the cook in ten minutes. Do not make it a recurring rule.');
    check('explicit_scoped_reminder',timing.completed&&f.state().records.some(r=>r.kind==='reminder'&&r.taskId===target?.id));
    check('one_time_duration_not_global',!f.state().records.some(r=>r.kind==='rule'&&!r.legacy&&r.status==='active'&&r.scope==='household'));
    const firstPart=f.enqueue('owner','For the day after tomorrow, only breakfast with the same chilla. Ingredients for that meal only, in parts: green moong 100 g.');
    const lastPart=f.enqueue('owner','Second part: potato 2. That is the complete list, send it to the cook.');
    let batchPassed=true;try{await f.run(firstPart);}catch{batchPassed=false;}
    const batchTask=f.state().records.filter(r=>r.kind==='task').at(-1);
    check('rapid_parts_coalesced_with_sources',batchPassed&&batchTask?.id!==target?.id&&batchTask?.ingredientsConfirmed&&(batchTask.items as unknown[]).length===2&&f.store.has('reply_complete',lastPart.key!));
  }else{
  const a=await fixture();await a.turn('cook','Kal breakfast aur lunch ke liye kya banana hai?');
  check('grouped_meal_goal_started',a.state().records.some(r=>r.kind==='task'&&(r.categories as string[]).length===2));
  check('owner_menus_staged',a.state().records.filter(r=>r.kind==='message'&&r.recipientRole==='owner').length>=1);
  if(!a.state().records.some(r=>r.kind==='task')||!a.state().records.some(r=>r.kind==='message'&&r.recipientRole==='owner'))throw new Error('Stop dependent flow: meal-request prerequisite failed.');
  await a.turn('owner','Moong dal chilla for breakfast and fish curry with potato for lunch tomorrow.');
  check('both_selections_retained',a.state().records.some(r=>r.kind==='task'&&(r.mealIds as string[]).length===2));
  const ingredientsTurn=await a.turn('owner','Fish, green moong, potato. This is the complete ingredient list for both meals.');
  const task=a.state().records.find(r=>r.kind==='task');check('inherited_date_and_combined_list',task?.ingredientsConfirmed&&(task.items as unknown[]).length===3);
  check('cook_handoff_staged',a.state().records.some(r=>r.kind==='message'&&r.recipientRole==='cook'&&r.taskId===task?.id&&r.sourceKey===ingredientsTurn.key));
  if(!ingredientsTurn.completed||!task?.ingredientsConfirmed)throw new Error('Stop dependent flow: ingredient handoff prerequisite failed.');
  await a.turn('cook','Aloo ghar mein hai. Fish aur green moong nahi hai. Sarson ka tel bhi khatam hai. Maine sab check kar liya.');
  const checked=a.state().records.find(r=>r.id===task?.id);check('stock_and_independent_need',checked?.stockComplete&&a.state().records.some(r=>r.kind==='need'&&r.status==='needed'));
  check('shopping_without_timer',(checked?.shopping as unknown[]||[]).length>=3);
  if(!(checked?.shopping as unknown[]||[]).length)throw new Error('Stop dependent flow: shopping prerequisite failed.');
  await a.turn('owner','I have ordered everything on that shopping list.');check('goal_closes_on_owner_order_report',a.state().records.find(r=>r.id===task?.id)?.status==='completed');
  await a.turn('owner','Make the same breakfast and lunch the day after tomorrow.');
  const next=a.state().records.filter(r=>r.kind==='task').at(-1);check('usual_ingredients_proposed',next?.id!==task?.id&&(next?.items as unknown[]||[]).length===3&&next?.ingredientsConfirmed===false);
  await a.turn('owner','Use that list, but just for this meal leave out potato.');
  check('one_time_edit_preserves_usual',(a.state().records.find(r=>r.id===next?.id)?.items as unknown[]||[]).length===2&&a.state().records.some(r=>r.kind==='recipe'&&(r.items as unknown[]).length===3));
  const b=await fixture();const question=await b.turn('owner','Give the cook ten minutes.');check('unclear_rule_stays_pending',question.completed&&!b.state().records.some(r=>r.kind==='rule'&&!r.legacy&&r.status==='active'));
  const clarification=await b.turn('owner','Yes.');check('ambiguous_yes_not_permanent',clarification.completed&&!b.state().records.some(r=>r.kind==='rule'&&!r.legacy&&r.status==='active'));
  await b.turn('owner','For every stock check going forward, ask the cook for an update after ten minutes. Do not automatically close the list.');
  check('clear_recurring_rule_activated',b.state().records.some(r=>r.kind==='rule'&&!r.legacy&&r.status==='active'&&r.scope==='household'));
  }
}finally{
  const models=stores.flatMap(s=>s.events.filter(e=>e.kind==='model_result'));
  console.log(JSON.stringify({cases:results.length,passed:results.filter(r=>r.passed).length,modelCalls:models.length,tokens:models.reduce((n,e)=>n+Number((e.usage as any)?.totalTokens||0),0),whatsappSends:0}));
  stores.forEach(s=>s.close());if(results.some(r=>!r.passed))process.exitCode=1;
}
