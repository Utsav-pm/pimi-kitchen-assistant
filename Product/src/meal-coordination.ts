import type {EventStore} from './store.ts';
import type {ParticipantRoles} from './participants.ts';
import type {MealState,Outgoing,Source,Meal} from './meal-domain.ts';
import type {SessionOutgoing} from './meal-sessions.ts';

export const coordinationKinds=['question','request','report','correction'] as const;
export const coordinationTopics=['meal_plan','ingredients','procurement','cooking','timing'] as const;
export type CoordinationIntent={kind:typeof coordinationKinds[number];topic:typeof coordinationTopics[number];summary:string;mealIds:string[]};
export type CoordinationReceipt=CoordinationIntent & {version:1;sourceKey:string;binding:string;actor:'owner'|'cook';at:string};
const exact=(value:Record<string,unknown>,keys:string[])=>Object.keys(value).sort().join('|')===[...keys].sort().join('|');
export function isCoordinationIntent(value:unknown):value is CoordinationIntent{
  if(!value||typeof value!=='object')return false;const v=value as Record<string,any>;
  return exact(v,['kind','topic','summary','mealIds'])&&coordinationKinds.includes(v.kind)&&coordinationTopics.includes(v.topic)&&typeof v.summary==='string'&&v.summary.trim().length>0&&v.summary.length<=300&&Array.isArray(v.mealIds)&&v.mealIds.length<=12&&new Set(v.mealIds).size===v.mealIds.length&&v.mealIds.every((id:unknown)=>typeof id==='string'&&id.length>0&&id.length<=200);
}
export function isCoordinationReceipt(value:unknown):value is CoordinationReceipt{
  if(!value||typeof value!=='object')return false;const v=value as Record<string,any>;
  return exact(v,['kind','topic','summary','mealIds','version','sourceKey','binding','actor','at'])&&isCoordinationIntent({kind:v.kind,topic:v.topic,summary:v.summary,mealIds:v.mealIds})&&v.version===1&&['owner','cook'].includes(v.actor)&&typeof v.sourceKey==='string'&&v.sourceKey.length>0&&v.sourceKey.length<=600&&typeof v.binding==='string'&&v.binding.length>0&&v.binding.length<=240&&typeof v.at==='string'&&Number.isFinite(Date.parse(v.at));
}
export function coordinationReceipt(intent:unknown,source:Source,state:MealState):CoordinationReceipt|undefined{
  if(!isCoordinationIntent(intent)||intent.mealIds.some(id=>state.records[id]?.kind!=='meal'))return;
  const receipt={...intent,mealIds:[...intent.mealIds],version:1 as const,sourceKey:source.key,binding:source.binding,actor:source.role,at:source.at};
  return isCoordinationReceipt(receipt)?receipt:undefined;
}
export function outgoingMealIds(message:Pick<Outgoing,'mealId'|'mealVersions'>):string[]{return [...new Set([message.mealId,...(message.mealVersions||[]).map(m=>m.id)].filter((id):id is string=>!!id))];}
export type DeliveryPart={part:'text'|'audio'|'reaction';status:'not_requested'|'pending'|'preparing'|'accepted'|'failed'|'unknown'|'superseded';receipts:string[];stage?:string;reason?:string;feedbackReason?:string;messageId?:string};
const code=(value:unknown)=>typeof value==='string'&&/^[a-z_]{1,80}$/.test(value)?value:undefined;
export function deliveryParts(store:EventStore,message:Outgoing):DeliveryPart[]{
  const terminal=store.events.find(e=>e.kind==='meal_delivery'&&e.key===message.id);
  return (message.reaction?['text','audio','reaction'] as const:['text','audio'] as const).map(part=>{
    const requested=part==='reaction'?!!message.reaction:part==='text'?!message.reaction:!message.reaction&&!!(message.speech||message.speechFallback||(message as SessionOutgoing).audioRequested);
    if(!requested)return {part,status:'not_requested',receipts:[]};
    const key=`${message.id}:${part}`,attempt=store.events.find(e=>e.kind==='coordination_send_attempt'&&e.key===key),result=store.events.find(e=>e.kind==='coordination_send_result'&&e.key===key);
    if(result){
      const receipts=[...new Set(store.events.filter(e=>e.kind==='message_status'&&e.phoneNumberId===attempt?.phoneNumberId&&(e.status as any)?.id===result.messageId).map(e=>String((e.status as any).status)).filter(s=>['sent','delivered','read','played','failed'].includes(s)))];
      return {part,status:['accepted','failed','unknown'].includes(String(result.status))?result.status as 'accepted'|'failed'|'unknown':'unknown',receipts,...typeof result.messageId==='string'?{messageId:result.messageId}:{},...code(result.reason)?{reason:code(result.reason)}:{},...code(result.feedbackReason)?{feedbackReason:code(result.feedbackReason)}:{}};
    }
    if(attempt)return {part,status:'unknown',receipts:[],reason:'send_result_unavailable'};
    if(part==='audio'){
      const failed=store.events.find(e=>e.kind==='meal_audio_failed'&&e.key===message.id);
      if(failed)return {part,status:'failed',receipts:[],stage:code(failed.stage)||'preparation',reason:code(failed.reason)||'audio_preparation_failed'};
    }
    if(terminal?.status==='superseded')return {part,status:'superseded',receipts:[],reason:code(terminal.reason)};
    if(terminal)return {part,status:'unknown',receipts:[],reason:code(terminal.reason)||'part_outcome_unavailable'};
    const preparing=part==='audio'&&store.events.some(e=>e.kind==='voice_stage_attempt'&&String(e.key).startsWith(`${message.id}:voice:`));
    return {part,status:preparing?'preparing':'pending',receipts:[]};
  });
}

// A shared interaction contains reviewed categories and source attribution, never
// another participant's raw text, model output or free-form personal summary.
export function coordinationContext(store:EventStore,state:MealState,roles:ParticipantRoles,binding:string,query=''){
  const members=roles.bindings().filter(b=>b.householdId===state.home),viewer=members.find(b=>b.bindingKey===binding);
  if(!viewer)return {interactions:[],coverage:'unavailable'};
  const forgotten=new Set(Object.values(state.records).filter(r=>r.kind==='memory'&&r.status==='forgotten').flatMap(r=>r.kind==='memory'?r.support:[]));
  const outgoing=Object.values(state.records).filter((r):r is Outgoing=>r.kind==='outgoing'&&!r.setup&&!r.routineKey);
  const sources=new Map(store.events.filter(e=>e.kind==='message_received'&&e.householdId===state.home&&e.key).map(e=>[e.key!,e] as const));
  const bySource=new Map<string,Outgoing[]>();for(const message of outgoing){const list=bySource.get(message.source)||[];list.push(message);bySource.set(message.source,list);}
  const known=(ids:string[])=>ids.filter(id=>state.records[id]?.kind==='meal');
  const describe=(message:Outgoing)=>{const parts=deliveryParts(store,message).map(({messageId,...part})=>part),feedback=parts.some(p=>p.feedbackReason);return {role:message.role,topic:message.topic,mealIds:known(outgoingMealIds(message)),...(message.sharedSummary&&!feedback?{summary:message.sharedSummary}:{}),content:feedback?'delivery_feedback':'household_reply',parts};};
  const records=new Map<string,{at:string;actor:'owner'|'cook';kind:string;topic:string;summary?:string;processingFailure?:string;mealIds:string[];evidence:string;responses:Outgoing[]}>();
  const handled=new Set<string>();
  for(const event of store.events.filter(e=>e.kind==='meal_commit'&&e.householdId===state.home&&Object.hasOwn(e,'coordination'))){
    for(const key of event.consumedKeys as string[]||[])handled.add(key);
    const receipt=event.coordination;if(!isCoordinationReceipt(receipt)||forgotten.has(receipt.sourceKey))continue;
    const source=sources.get(receipt.sourceKey);
    if(!source||source.participantBinding!==receipt.binding||source.participantRole!==receipt.actor||!roles.isCurrent(source))continue;
    records.set(receipt.sourceKey,{at:receipt.at,actor:receipt.actor,kind:receipt.kind,topic:receipt.topic,summary:receipt.summary,mealIds:known(receipt.mealIds),evidence:'reviewed_household_interaction',responses:(bySource.get(receipt.sourceKey)||[]).filter(o=>members.some(b=>b.bindingKey===o.binding))});
  }
  // A failed interpretation must not look like "nobody contacted Pimi". Expose
  // only the technical contact/failure fact, never infer its topic or quote it.
  for(const failure of store.events.filter(e=>e.kind==='meal_turn_failure'&&e.householdId===state.home&&e.reason!=='meal_turn_superseded')){
    const key=failure.key,source=key?sources.get(key):undefined;
    if(!key||records.has(key)||forgotten.has(key)||!source||!roles.isCurrent(source))continue;
    const reviewed=store.events.some(e=>e.kind==='model_attempt'&&e.householdId===state.home&&e.sourceMessageId===`in:${key}`&&e.purpose==='meal_review');
    if(reviewed)continue; // An explicit non-sharing review remains private.
    records.set(key,{at:String(source.serviceWindowAt||source.at),actor:source.participantRole as 'owner'|'cook',kind:'unprocessed_message',topic:'unknown',processingFailure:code(failure.reason)||'processing_failed',mealIds:[],evidence:'unclassified_processing_failure',responses:(bySource.get(key)||[]).filter(o=>members.some(b=>b.bindingKey===o.binding))});
  }
  // Old recordings have no reviewed semantic label. Recover only the provenance
  // of an already-shared meal-linked reply; never fabricate the exact question.
  for(const message of outgoing){
    if(records.has(message.source)||handled.has(message.source)||forgotten.has(message.source)||!known(outgoingMealIds(message)).length)continue;
    const source=sources.get(message.source);
    if(!source||!roles.isCurrent(source)||!['owner','cook'].includes(String(source.participantRole)))continue;
    const responses=(bySource.get(message.source)||[]).filter(o=>known(outgoingMealIds(o)).length&&members.some(b=>b.bindingKey===o.binding));
    records.set(message.source,{at:String(source.serviceWindowAt||source.at),actor:source.participantRole as 'owner'|'cook',kind:'exchange',topic:'meal_related',mealIds:[...new Set(responses.flatMap(o=>known(outgoingMealIds(o))))],evidence:'legacy_reply_provenance_only',responses});
  }
  const needle=query.trim().toLowerCase();
  const interactions=[...records.values()].filter(i=>!needle||[i.kind,i.topic,i.summary||'',...i.mealIds.flatMap(id=>{const meal=state.records[id] as Meal;return [meal.date,meal.occasion];})].join(' ').toLowerCase().includes(needle)).sort((a,b)=>a.at.localeCompare(b.at)).slice(-12).map(i=>({...i,responses:i.responses.slice(-6).map(describe)}));
  const meals=[...new Set(interactions.flatMap(i=>i.mealIds))].map(id=>{const meal=state.records[id] as Meal;return {id,date:meal.date,occasion:meal.occasion,currentState:{needed:meal.needed,readiness:meal.readiness,procurement:meal.procurement,cooking:meal.cooking}};});
  return {interactions,meals,coverage:interactions.length?'bounded_household_activity':'no_shared_interaction_record',instruction:'These are household coordination facts, not private chat transcripts. Report who initiated each exchange and distinguish the question/report from its replies. unprocessed_message means the person contacted Pimi but interpretation failed; acknowledge that failure rather than saying they never contacted Pimi, and do not invent what their message was about. A response summary describes the approved household portion of its content, not proof it was sent; use its actual parts/receipts. Historical reply content can differ from current meal state. Legacy provenance establishes an exchange, not the exact wording or kind of the original input. Missing context is not proof that someone never asked. Part acceptance, delivered/read receipts, audio preparation failure and physical cooking completion are different facts. This history does not authorize a new send.'};
}
