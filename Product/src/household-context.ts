import type {EventStore} from './store.ts';
import type {JournalEvent} from './journal.ts';
import type {ParticipantRoles} from './participants.ts';
import {conversationText} from './ai-reply.ts';
import {fingerprint,recordsOf,profileOf,recipeState} from './meal-domain.ts';
import type {MealState,MealSession,Meal,Source,Outgoing} from './meal-domain.ts';
import {deliveryParts} from './meal-coordination.ts';
import {reusableDish,sessionUsable} from './meal-sessions.ts';
import {handoffReady,ownerGuidance,recipeDeliveryBasis,savedRecipes,taskDishes} from './owner-meal-flow.ts';

export const conversationGapMs=2*60*60*1000;
export type ConversationWindow={id:string;home:string;startedAt:string;lastHumanAt:string;sources:JournalEvent[];previousId:string|null};
const receipt=(e:JournalEvent)=>String(e.receivedAt||e.at);

// Identity follows immutable admitted messages, never a model's meal/topic label.
export function conversationWindows(store:EventStore,roles:ParticipantRoles,home:string):ConversationWindow[]{
  const windows:ConversationWindow[]=[],seen=new Set<string>();
  for(const e of store.events){
    if(e.kind!=='message_received'||e.householdId!==home||!e.key||seen.has(e.key)||!roles.historicalSourceCurrent(e))continue;
    seen.add(e.key);const at=receipt(e);if(!Number.isFinite(Date.parse(at)))continue;
    let current=windows.at(-1);
    if(!current||Date.parse(at)-Date.parse(current.lastHumanAt)>conversationGapMs){
      current={id:`conversation:${fingerprint([home,e.key]).slice(0,24)}`,home,startedAt:at,lastHumanAt:at,sources:[],previousId:current?.id||null};windows.push(current);
    }
    current.sources.push(e);if(at>current.lastHumanAt)current.lastHumanAt=at;
  }
  return windows;
}
export function windowFor(store:EventStore,roles:ParticipantRoles,home:string,key:string){return conversationWindows(store,roles,home).find(w=>w.sources.some(e=>e.key===key));}
export function windowTranscript(store:EventStore,state:MealState,window:ConversationWindow){
  const forgotten=new Set(recordsOf(state,'memory').filter(m=>m.status==='forgotten').flatMap(m=>m.support));
  const rows:Record<string,unknown>[]=[];
  for(const e of window.sources){
    if(forgotten.has(e.key!))continue;
    rows.push({order:store.events.indexOf(e),source:e.key,role:e.participantRole,at:receipt(e),text:conversationText(store.events,e)||'',type:(e.message as any)?.type});
    for(const o of recordsOf(state,'outgoing').filter(o=>o.source===e.key)){
      const sent=store.events.find(a=>a.kind==='coordination_send_attempt'&&a.key===`${o.id}:text`);
      const written=sent||store.events.find(c=>c.kind==='meal_commit'&&(c.records as any[]||[]).some(r=>r.id===o.id));
      rows.push({order:written?store.events.indexOf(written):store.events.length,source:o.id,role:'pimi',recipient:o.role,at:sent?.at||o.updatedAt,text:sent?.text||o.text,delivery:deliveryParts(store,o).map(({messageId,...p})=>p)});
    }
  }
  return rows.sort((a,b)=>Number(a.order)-Number(b.order)).map(({order,...row})=>row);
}
export function previousSummary(store:EventStore,state:MealState,window:ConversationWindow){
  const keys=new Set(window.sources.map(e=>e.key));
  const taskIds=new Set(recordsOf(state,'session').filter(s=>s.sources.some(k=>keys.has(k))).flatMap(s=>s.mealIds));
  for(const e of store.events.filter(e=>e.kind==='meal_commit'&&e.householdId===state.home&&(e.consumedKeys as string[]||[]).some(k=>keys.has(k))))for(const r of e.records as any[]||[])if(r.kind==='meal')taskIds.add(r.id);
  const learned=store.events.findLast(e=>e.kind==='conversation_memory_result'&&e.key===window.id&&e.status==='completed');
  return {id:window.id,startedAt:window.startedAt,lastHumanAt:window.lastHumanAt,summary:typeof learned?.summary==='string'?learned.summary:null,
    summaryStatus:learned?'completed':'factual_fallback',
    questions:recordsOf(state,'question').filter(q=>keys.has(q.requestSource)||keys.has(q.answerSource||'')).map(q=>({requesterRole:q.requesterRole||'owner',question:q.text,answer:q.returnId?(state.records[q.returnId] as any)?.text:null,status:q.status,returnDelivery:q.returnId&&state.records[q.returnId]?.kind==='outgoing'?deliveryParts(store,state.records[q.returnId] as any).map(({messageId,...p})=>p):[]})),
    lastReply:recordsOf(state,'outgoing').filter(o=>keys.has(o.source)).at(-1)?.text||null,
    meals:[...taskIds].flatMap(id=>{const m=state.records[id];return m?.kind==='meal'?[{id,date:m.date,occasion:m.occasion,headcount:m.headcount,dishes:m.dishIds.map(id=>(state.records[id] as any)?.name),cooking:m.cooking,readiness:m.readiness,procurement:m.procurement}]:[];}),
    deliveries:recordsOf(state,'outgoing').filter(o=>keys.has(o.source)).map(o=>({recipient:o.role,topic:o.topic,parts:deliveryParts(store,o).map(({messageId,...p})=>p)})),
    completionRule:'Only a recorded cook completion report establishes cooked status. Delivery does not. Current recorded meal facts and newer corrections override historical summary wording.'};
}
export function householdContext(store:EventStore,roles:ParticipantRoles,state:MealState,source:Source,referencedTaskId?:string){
  const windows=conversationWindows(store,roles,state.home),current=windows.find(w=>w.sources.some(e=>e.key===source.key));
  const previous=current?.previousId?windows.find(w=>w.id===current.previousId):undefined;
  const currentKeys=new Set(current?.sources.map(e=>e.key)||[]),previousKeys=new Set(previous?.sources.map(e=>e.key)||[]);
  const currentQuestions=recordsOf(state,'question').filter(q=>roles.bindings().some(b=>b.bindingKey===q.respondentBinding)&&roles.bindings().some(b=>b.bindingKey===q.requesterBinding));
  const questions=currentQuestions.filter(q=>q.status==='waiting');
  const related=recordsOf(state,'session').filter(s=>s.id===referencedTaskId||s.sources.some(k=>currentKeys.has(k)||previousKeys.has(k))||questions.some(q=>q.taskId===s.id)||s.flowControls?.length&&sessionUsable(state,s.id,source.at,true));
  return {
    currentSpeaker:source.role,
    recipientContracts:roles.bindings().filter(b=>b.householdId===state.home).map(b=>{const m=recordsOf(state,'member').find(m=>m.binding===b.bindingKey);return {role:b.role,textLanguage:m?.textLanguage,languageName:({en:'English',hinglish:'Roman Hindi-English in Latin script',hi:'Hindi in Devanagari',kn:'Kannada',ta:'Tamil'} as Record<string,string>)[m?.textLanguage||'en'],audioLanguage:m?.audioLanguage||null};}),
    householdMemory:{profile:profileOf(state),memories:recordsOf(state,'memory').filter(m=>m.status==='active'&&!m.expiresOn&&!m.mealId&&(m.audience==='shared'||m.binding===source.binding)),recipes:recordsOf(state,'dish').filter(reusableDish)},
    previousSessionSummary:previous?previousSummary(store,state,previous):null,
    currentSession:current?{id:current.id,startedAt:current.startedAt,lastHumanAt:current.lastHumanAt,messages:windowTranscript(store,state,current).filter(m=>m.source!==source.key)}:null,
    tasks:related.map(s=>({id:s.id,date:s.date,occasion:s.occasion,progress:mealProgress(store,state,s),flowControls:s.flowControls||[],ownerGuidance:s.recipeChoices!==undefined?ownerGuidance(state,s):null,recipeChoices:s.recipeChoices||[],recipeOptions:taskDishes(state,s).map(d=>({dishId:d.id,name:d.name,recipes:savedRecipes(state,d)})),recipeFinalized:s.recipeFinalized,methodFinalized:s.methodFinalized,cookKnows:s.recipeKnown,cookKnowledgeSource:s.recipeKnowledgeSource||null,recipeHandoff:cookRecipeHandoff(store,state,s),permissions:s.permissions.map(p=>({...p,action:p.action==='cook_recipe'?'provide_recipe':p.action})),meals:s.mealIds.map(id=>state.records[id]),dishes:recordsOf(state,'dish').filter(d=>d.sessionId===s.id||s.mealIds.some(id=>(state.records[id] as any)?.dishIds.includes(d.id)))})),
    pendingQuestions:questions.map(q=>{const task=q.taskId?state.records[q.taskId]:undefined;return {id:q.id,requesterRole:q.requesterRole||'owner',question:q.text,taskId:q.taskId,mealId:q.mealId,requestSource:q.requestSource,askedAt:q.updatedAt,waitForRecipe:(q.purpose==='menu'||q.requesterRole==='cook'&&q.mealId===null)&&task?.kind==='session'&&task.recipeChoices!==undefined&&!handoffReady(state,task),delivery:state.records[q.outgoingId]?.kind==='outgoing'?deliveryParts(store,state.records[q.outgoingId] as any).map(({messageId,...p})=>p):[]};}),
    questionOutcomes:currentQuestions.filter(q=>q.status==='waiting'||currentKeys.has(q.requestSource)||currentKeys.has(q.answerSource||'')||related.some(t=>t.id===q.taskId)).map(q=>({id:q.id,requesterRole:q.requesterRole||'owner',question:q.text,status:q.status,taskId:q.taskId,answerSource:q.answerSource,answer:q.returnId?(state.records[q.returnId] as any)?.text||null:null,returnDelivery:q.returnId&&state.records[q.returnId]?.kind==='outgoing'?deliveryParts(store,state.records[q.returnId] as any).map(({messageId,...p})=>p):[]})),
    incoming:{source:source.key,role:source.role,at:source.at,text:source.text}
  };
}

// Stored recipe knowledge belongs to Pimi. Only a bound cook source or an
// explicit familiarity report establishes the cook's own knowledge here.
export function cookRecipeHandoff(store:EventStore,state:MealState,task:MealSession){
  if(task.recipeChoices===undefined&&task.recipeKnown===true)return [];
  const ids=new Set(task.mealIds.flatMap(id=>state.records[id]?.kind==='meal'?(state.records[id] as Meal).dishIds:[]));
  return recordsOf(state,'dish').filter(d=>ids.has(d.id)&&!store.events.some(e=>e.kind==='message_received'&&e.key===d.source&&e.householdId===state.home&&e.participantRole==='cook'&&e.participantBinding===task.cookBinding)).map(d=>d.id);
}

export function mealProgress(store:EventStore,state:MealState,task:MealSession){
  const known=recipeState(state,task),meals=task.mealIds.map(id=>state.records[id]).filter((m):m is Meal=>m?.kind==='meal');
  const availabilityConfirmed=known.menu&&meals.every(m=>m.readiness==='ready'),methodConfirmed=known.method||task.recipeChoices===undefined&&task.recipeKnown===true;
  const cooked=known.menu&&meals.every(m=>m.cooking==='ready');
  const instructionSent=recordsOf(state,'outgoing').some(o=>o.role==='cook'&&(o as any).sessionId===task.id&&(o as any).action==='start_cooking'&&task.permissions.some(p=>p.action==='start_cooking'&&p.source===(o as any).authorizationSource)&&deliveryParts(store,o).some(p=>p.part==='text'&&p.status==='accepted'));
  const recipeBasis=recipeDeliveryBasis(state,task),batches=new Map<string,Outgoing[]>();
  for(const out of recordsOf(state,'outgoing').filter(o=>o.role==='cook'&&(o as any).sessionId===task.id&&(o as any).handoff&&(o as any).recipeBasis===recipeBasis)){const group=batches.get(out.source)||[];group.push(out);batches.set(out.source,group);}
  const recipeSent=[...batches.values()].some(parts=>{const count=(parts[0] as any).handoffPart?.count||1;return parts.length===count&&new Set(parts.map(p=>(p as any).handoffPart?.index||0)).size===count&&parts.every(o=>deliveryParts(store,o).some(p=>p.part==='text'&&p.status==='accepted'));});
  const awaitingCook=instructionSent||recipeSent||meals.some(m=>m.cooking==='preparing');
  const checkComplete=known.menu&&meals.every(m=>['ready','missing'].includes(m.readiness));
  return {menuConfirmed:known.menu,ingredientsKnown:known.ingredients,availabilityConfirmed,ingredientCheckComplete:checkComplete,methodConfirmed,instructionSent,recipeSent,cooked,
    next:cooked?'complete':!known.menu?'confirm_menu':!known.ingredients||!(task.recipeChoices!==undefined?checkComplete:availabilityConfirmed)?'confirm_ingredients':!methodConfirmed?'confirm_method':!availabilityConfirmed?'await_ingredients':awaitingCook?'await_cook_report':'authorize_and_send',
    missing:known.menu?[...!known.ingredients?['ingredient_list']:[],...!availabilityConfirmed?['availability']:[],...!methodConfirmed?['method']:[],...meals.some(m=>m.headcount===null)?['servings']:[]]:['menu']};
}
