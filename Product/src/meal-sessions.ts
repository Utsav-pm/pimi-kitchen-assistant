import type {EventStore} from './store.ts';
import type {JournalEvent} from './journal.ts';
import {recordsOf,sourceDay,profileOf} from './meal-domain.ts';
import type {MealState,MealSession,Outgoing,SourceJob,Dish,RecordValue} from './meal-domain.ts';
import {flowBasis,handoffReady} from './owner-meal-flow.ts';
import type {OwnerPrompt} from './owner-meal-flow.ts';
import {flowHeld,validFlowControls} from './meal-flow-control.ts';

export const householdContract='household-led-v2';
// Preserve the pre-existing saved catalog as existing household memory. New
// session-only dishes explicitly carry durable=false and never enter that catalog.
export const reusableDish=(dish:Dish)=>dish.status==='active'&&dish.durable!==false;
export function isMealSession(value:any):value is MealSession{
  const actions=['inform','ask_ingredients','relay_recipe','relay_link','start_cooking','provide_recipe','cook_recipe','model_recipe','search_recipe'];
  if(value?.recipeKnowledgeSource!==undefined||value?.recipeKnowledgeBinding!==undefined){
    if(value.recipeKnown!==null&&typeof value.recipeKnown!=='boolean'||typeof value.recipeKnowledgeSource!=='string'||!Array.isArray(value.sources)||!value.sources.includes(value.recipeKnowledgeSource)||![value.ownerBinding,value.cookBinding].includes(value.recipeKnowledgeBinding))return false;
  }
  if(value?.recipeChoices!==undefined){
    if(!Array.isArray(value.recipeChoices)||!Array.isArray(value.sources)||value.recipeChoices.length>24||new Set(value.recipeChoices.map((c:any)=>c?.dishId)).size!==value.recipeChoices.length)return false;
    if(value.recipeChoices.some((c:any)=>!c||typeof c.dishId!=='string'||!['stored','new','owner','cook','search'].includes(c.mode)||!value.sources?.includes(c.source)||c.binding!==value.ownerBinding||(c.recipeId===null?c.recipeHash!==null||c.mode==='stored':c.recipeId!==c.dishId||typeof c.recipeHash!=='string'||!/^[a-f0-9]{64}$/.test(c.recipeHash))))return false;
  }
  if(value?.recipeFlow!==undefined){
    const f=value.recipeFlow,text=(v:any,max:number)=>v===null||typeof v==='string'&&v.length>0&&v.length<=max;
    if(!f||typeof f!=='object'||![null,'cook','owner','library'].includes(f.source)||!text(f.steps,8000)||!text(f.ingredients,4000)||!text(f.recipe,300)||!Array.isArray(f.options)||f.options.length>3||f.options.some((o:any)=>typeof o!=='string'||!o||o.length>500)||![null,'ready','missing'].includes(f.stock)||!(f.sentAt===null||typeof f.sentAt==='string'&&Number.isFinite(Date.parse(f.sentAt)))||typeof f.notFound!=='boolean'
      ||f.draft!==undefined&&f.draft!==null&&(typeof f.draft!=='object'||!text(f.draft.text,8000)||f.draft.text===null||typeof f.draft.source!=='string'||!f.draft.source||!value.sources?.includes(f.draft.source))
      ||f.cookMessageId!==undefined&&f.cookMessageId!==null&&(typeof f.cookMessageId!=='string'||!f.cookMessageId))return false;
  }
  if(!validFlowControls(value))return false;
  return !!value&&value.kind==='session'&&typeof value.id==='string'&&/^session:[A-Za-z0-9_-]+$/.test(value.id)&&typeof value.date==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(value.date)&&Number.isFinite(Date.parse(value.date))&&new Date(value.date+'T12:00:00Z').toISOString().slice(0,10)===value.date&&typeof value.occasion==='string'&&value.occasion.length>0&&value.occasion.length<=40&&['open','handed_off','closed'].includes(value.status)&&typeof value.ownerBinding==='string'&&value.ownerBinding.length>0&&(value.cookBinding===null||typeof value.cookBinding==='string')&&Array.isArray(value.mealIds)&&value.mealIds.every((id:any)=>typeof id==='string')&&Array.isArray(value.sources)&&value.sources.every((key:any)=>typeof key==='string')&&new Set(value.sources).size===value.sources.length&&Array.isArray(value.permissions)&&value.permissions.every((p:any)=>p&&actions.includes(p.action)&&typeof p.source==='string'&&value.sources.includes(p.source)&&p.binding===value.ownerBinding&&(p.mealId===null||value.mealIds.includes(p.mealId)))&&typeof value.recipeFinalized==='boolean'&&typeof value.methodFinalized==='boolean'&&(value.recipeKnown===null||typeof value.recipeKnown==='boolean');
}
export function sessionRecipeReferences(session:MealSession,records:Record<string,RecordValue>){
  const selected=session.mealIds.flatMap(id=>records[id]?.kind==='meal'?records[id].dishIds:[]);
  return (session.recipeChoices||[]).every(c=>selected.includes(c.dishId)&&records[c.dishId]?.kind==='dish'&&(c.recipeId===null||records[c.recipeId]?.kind==='dish'));
}
export type SessionOutgoing=Outgoing & {contract?:string;sessionId?:string;conversationId?:string;audioRequested?:boolean;action?:string;authorizationSource?:string;questionId?:string;completionBasis?:string;deferredNotice?:boolean;ownerPrompt?:OwnerPrompt;handoff?:'recipe'|'start';handoffBasis?:string;recipeBasis?:string;handoffPart?:{index:number;count:number}};
export type SessionSource=SourceJob & {sessionId?:string};
export function sessionUsable(state:MealState,id:string|undefined,at:string,allowHandedOff=false):boolean{
  const s=id?state.records[id]:undefined,p=profileOf(state);
  return s?.kind==='session'&&s.status!=='closed'&&(allowHandedOff||s.status==='open')&&s.date>=sourceDay(state,at)&&s.cookBinding===(p?.cookBinding||null)&&(!p?.primaryOwner||s.ownerBinding===p.primaryOwner);
}
export function sessionDelivered(store:EventStore,state:MealState,s:MealSession){
  return recordsOf(state,'outgoing').some(o=>o.role==='cook'&&(o as SessionOutgoing).sessionId===s.id&&(o as SessionOutgoing).action==='start_cooking'&&store.events.some(e=>e.kind==='coordination_send_result'&&e.key===`${o.id}:text`&&e.status==='accepted'));
}
export function sessionDispatchAllowed(state:MealState,message:SessionOutgoing,at:string):boolean{
  const controlled=message.sessionId?state.records[message.sessionId]:undefined;
  if(controlled?.kind==='session'&&flowHeld(controlled)&&(message.handoff||['start_cooking','relay_recipe'].includes(message.action||'')))return false;
  if(message.handoff){
    const task=message.sessionId&&state.records[message.sessionId];
    if(!task||task.kind!=='session'||!sessionUsable(state,task.id,at,true)||!handoffReady(state,task,message.handoff==='start')||flowBasis(state,task)!==message.handoffBasis)return false;
  }
  if(message.role==='cook'&&message.sessionId&&['inform','return_answer'].includes(message.action||'')){
    const s=state.records[message.sessionId];return s?.kind==='session'&&!!message.authorizationSource&&s.permissions.some(p=>p.action==='inform'&&p.source===message.authorizationSource&&p.binding===s.ownerBinding);
  }
  if(['ask_cook','ask_owner_menu','inform','return_answer','report_completion'].includes(message.action||''))return true;
  if(!message.sessionId)return message.action==='reply'||message.action==='ask_owner_menu';
  if(message.action==='reply')return true;
  if(!sessionUsable(state,message.sessionId,at,true))return false;
  if(message.role==='cook'&&['start_cooking','relay_recipe','relay_link','ask_ingredients'].includes(message.action||'')){
    const s=state.records[message.sessionId] as MealSession;
    return !!message.authorizationSource&&s.permissions.some(p=>p.action===message.action&&p.source===message.authorizationSource&&p.binding===s.ownerBinding);
  }
  return true;
}
export function sessionView(state:MealState,session?:MealSession):MealState{
  const ids=new Set(session?.mealIds||[]),sources=new Set(session?.sources||[]);
  const dishes=new Set(recordsOf(state,'meal').filter(m=>ids.has(m.id)).flatMap(m=>m.dishIds));
  const keep=Object.values(state.records).filter(r=>r.kind==='profile'||r.kind==='member'||r.kind==='session'&&r.id===session?.id||r.kind==='meal'&&ids.has(r.id)||r.kind==='dish'&&(reusableDish(r)||dishes.has(r.id)||!!session&&r.sessionId===session.id)||r.kind==='memory'&&r.basis==='explicit'&&!r.mealId&&!r.expiresOn||r.kind==='outgoing'&&!!session&&(r as SessionOutgoing).sessionId===session.id||r.kind==='source_job'&&!!session&&(r as SessionSource).sessionId===session.id);
  // This is an ephemeral view. The full immutable history stays in storage.
  return {...state,records:Object.fromEntries(keep.map(r=>[r.id,r]))};
}
export function sessionEvents(store:EventStore,home:string,session:MealSession|undefined):JournalEvent[]{
  if(!session)return [];
  const sources=new Set(session.sources),outgoing=new Set(recordsOf(sessionView({home,revision:0,records:Object.fromEntries(store.events.filter(e=>e.kind==='meal_commit'&&e.householdId===home).flatMap(e=>e.records as any[]).map(r=>[r.id,r]))},session),'outgoing').map(o=>o.id));
  return store.events.filter(e=>e.householdId===home&&(sources.has(e.key||'')||sources.has(String(e.sourceKey))||sources.has(String(e.sourceMessageId).replace(/^in:/,''))||e.kind==='meal_commit'&&(e.consumedKeys as string[]||[]).some(k=>sources.has(k))||[...outgoing].some(id=>e.key===id||e.key?.startsWith(`${id}:`))));
}
