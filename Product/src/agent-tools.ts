import {randomUUID} from 'node:crypto';
import type {AgentTool} from './agent-model.ts';
import {strictObject,stringSchema as s,nullableString as ns,enumSchema as en,arraySchema as arr} from './agent-model.ts';
import type {AgentState,AgentRecord,AgentItem,Evidence,MessageDraft} from './agent-state.ts';
import {agentHash} from './agent-state.ts';
import type {ParticipantRoles} from './participants.ts';
import type {JournalEvent} from './journal.ts';
import {quantityKey,household,localDate} from './households.ts';
import {purchaseView,coordinationContext} from './coordination-context.ts';
import {messageCoordinationSchema,threadPolicy,linkedMessages,threadContext,messageProgress,threadProgress} from './coordination-threads.ts';
import type {MessageCoordination,ThreadAnswer,ThreadLink} from './coordination-threads.ts';
import {ownerPlanHash,ownerStockDecision,effectiveShopping,cookCommunicationPolicy} from './cook-communication.ts';
import {memoryTools,memoryMutation,memoryBrief,MemoryMetadataError} from './learned-memory.ts';
import {preferenceTool,participantPreferences,validatePreferences,preferencePolicy} from './participant-preferences.ts';
import {communicationIntent,intentPolicy} from './communication-intents.ts';
import {currentWorkContext,taskRelevance,recordRelevance,threadWorkContext} from './current-work.ts';

export type SourceTurn={key:string;role:'owner'|'cook';text:string;at:string;status:string};
const evidenceSchema=arr(strictObject({messageKey:s,quote:s}));
const itemSchema=strictObject({name:s,quantity:s,evidence:evidenceSchema});
const spec=(name:string,description:string,props:Record<string,unknown>):AgentTool=>({type:'function',name,description,parameters:strictObject(props),strict:true});
export const coordinatorTools:AgentTool[]=[
  ...memoryTools,
  preferenceTool,
  spec('set_catalog_permission','OWNER explicitly grants/revokes scoped standing recipe reuse or cook ingredient-supply authority. Reuse binds one exact active recipe/version; supply binds exact mealIds. Memory prose never grants permission. taskId/validUntil optionally narrow the grant.',
    {id:ns,capability:en(['reuse_recipe','supply_ingredients']),beneficiary:en(['owner','cook']),recipeId:ns,recipeVersion:{type:['integer','null']},mealIds:arr(s),taskId:ns,validUntil:ns,status:en(['active','revoked']),evidence:evidenceSchema}),
  spec('record_ingredient_knowledge','COOK supplies an exact source-backed ingredient list for named meals. Without a matching owner delegation it stays attributed/unconfirmed and cannot be used as a recipe. No pantry deductions or generated items.',
    {mealIds:arr(s),taskId:ns,items:arr(itemSchema),evidence:evidenceSchema}),
  spec('resolve_no_purchase','Resolve the meal purchasing goal from a fully confirmed available ingredient list without claiming an order. Other independent household needs and all undelivered thread returns remain open.',{taskId:s,evidence:evidenceSchema}),
  spec('discard_staged_changes','Discard an inappropriate proposal during review repair. Only affects this turn\'s uncommitted scratch changes; cannot delete committed data. Use exact staged record IDs.',{recordIds:arr(s)}),
  spec('get_context','Consult household rules, meals, tasks, coordination threads or source history. Existing task dates are authoritative; ingredient edits never need to repeat them.',{domain:en(['rules','meals','tasks','threads','history']),query:s}),
  spec('record_thread_response','Record how this input relates to an existing coordination thread. Complete/partial answers create a versioned obligation to return the answer to its requester. Unrelated/ambiguous/unchanged assessments prevent repeated supervisor handling without inventing closure. Only the actual responder can supply a new answer.',
    {threadId:s,relation:en(['complete','partial','unrelated','ambiguous','unchanged']),summary:s,evidence:evidenceSchema}),
  spec('cancel_thread','Cancel a coordination thread only from an explicit involved-person instruction. Keep history and delivery evidence.',{threadId:s,evidence:evidenceSchema}),
  spec('set_waiting_disposition','Retain why this obligation is waiting and the new event that can justify reconsideration. Does not send, cancel or mark delivered. Contact restrictions keep answers pending.',{threadId:s,reason:s,reconsiderOn:en(['new_input','new_answer','contact_change']),evidence:evidenceSchema}),
  spec('set_cook_update_disposition','Explicitly defer a non-actionable partial answer owed to the cook while the owner settles it, or release that deferral. Never defers an owner-directed answer or marks delivery. Record the answer first; a newer answer supersedes the deferral.',
    {threadId:s,disposition:en(['defer','release']),reason:s,evidence:evidenceSchema}),
  spec('propose_rule','Rules steward: propose/update/revoke an instruction. Unknown scope/meaning remains pending. Only explicit owner evidence can activate it; ask targeted follow-ups until settled. Household means future tasks, task means this task only.',
    {id:ns,title:s,instruction:s,audience:en(['owner','shared']),scope:en(['unknown','household','task']),taskId:ns,confirmed:{type:'boolean'},unresolved:arr(s),status:en(['pending','active','revoked']),evidence:evidenceSchema}),
  spec('set_meal','Catalog steward: create or edit an owner-supplied named meal, never generate a recipe. Keep distinct dishes distinct. Existing IDs come from context.',{id:ns,name:s,category:en(['breakfast','lunch','dinner']),aliases:arr(s),evidence:evidenceSchema}),
  spec('set_usual_ingredients','Catalog steward: maintain a usual recipe only after owner clearly wants a reusable/default list or approves a first complete recipe. A one-time edit must not change the usual recipe. Multiple meal IDs mean a combination, not every individual meal.',
    {id:ns,mealIds:arr(s),items:arr(itemSchema),status:en(['active','deleted']),evidence:evidenceSchema}),
  spec('start_task','Task steward: create a meal coordination goal. Use known household date/group rules unless the user explicitly changes them. Date is YYYY-MM-DD, derived from the source-local date and confirmed rules. Reuse an existing matching task.',
    {goal:s,date:s,categories:arr(en(['breakfast','lunch','dinner'])),mealIds:arr(s),evidence:evidenceSchema}),
  spec('amend_task','Create/reuse an owner-led linked amendment of a communicated or ordered plan. Preserve unchanged dishes in the FULL intended mealIds, or keep the old set while clarifying. Carry prior ingredients as an unconfirmed baseline and preserve order/stock history. settled=true only for clear scope. Returns the actual follow-up task; never rewrite the original order.',
    {baseTaskId:s,mealIds:arr(s),settled:{type:'boolean'},summary:s,evidence:evidenceSchema}),
  spec('set_owner_plan_status','Record whether an owner plan is still being clarified or is settled. Clear natural instructions can settle it without another ritual confirmation. Pending owner decisions must not be sent as cook instructions.',
    {taskId:s,status:en(['clarifying','settled']),summary:s,evidence:evidenceSchema}),
  spec('record_owner_stock_decision','Record OWNER authority for this confirmed list. Use all_available for an explicit all-stock-available claim EVEN IF checking is also waived. proceed_without_check is ONLY a waiver without an all-available claim; purchases may remain needed. request_cook_check revokes bypass. No fabricated cook observation/merchant receipt. Cancels obsolete stock threads and prepares the shopping view.',
    {taskId:s,decision:en(['all_available','proceed_without_check','request_cook_check']),summary:s,evidence:evidenceSchema}),
  spec('correct_order_report','Record an explicit OWNER correction identifying items that were not actually ordered. Preserve the original report and link the correction into pending amendments; never undo unrelated orders or fabricate purchases.',
    {taskId:s,notOrderedItemNames:arr(s),reason:s,evidence:evidenceSchema}),
  spec('update_task','Update known task selections, progress or waiting party. Pass null mealIds to preserve choices. Never use this to claim ordering or change dates.',
    {taskId:s,mealIds:{type:['array','null'],items:s},status:en(['active','waiting','ready','cancelled']),waitingOn:en(['owner','cook','none']),note:s,evidence:evidenceSchema}),
  spec('change_task_date','Change a task date only when the owner explicitly requests a new date. Never call merely to repeat its inherited date.',{taskId:s,date:s,evidence:evidenceSchema}),
  spec('set_task_ingredients','Set/append/remove current-task ingredients, or confirm the collected list. Evidence uses exact original text. Use empty quantity when not stated. catalogAction=save_usual for a first completed baseline or explicit usual-list correction, once for one-time changes, keep while collecting. Historical reuse requires an owner-confirmed proposal, not just selecting the same meals.',
    {taskId:s,mode:en(['append','replace','remove','confirm']),items:arr(itemSchema),confirmed:{type:'boolean'},catalogAction:en(['save_usual','once','keep']),evidence:evidenceSchema}),
  spec('use_usual_ingredients','Copy an exact recipe version into a task. With confirmed=false propose it for approval; with true require owner confirmation of that displayed list. Do not change quantities or use an ambiguous dish combination.',
    {taskId:s,recipeId:s,version:{type:'integer'},confirmed:{type:'boolean'},evidence:evidenceSchema}),
  spec('report_stock','Record cook availability for exact checklist items. quantity is the COOK-REPORTED stock quantity: use empty string unless this cook input explicitly states an amount; do not copy the owner requirement into it. Required purchase amounts remain in task.items. Use uncertain for partial/conflicting stock. Do not duplicate missing checklist items as household needs.',
      {taskId:s,items:arr(strictObject({name:s,quantity:s,state:en(['available','needed','uncertain']),evidence:evidenceSchema})),checkComplete:{type:'boolean'},evidence:evidenceSchema}),
  spec('record_partial_stock_update','Stage a valid PARTIAL cook update as one unit: clear stock observations, genuine extra needs, partial thread answer and a natural English owner notification; optionally ask the current cook one short Hinglish clarification. Never completes stock or orders. threadId may be null for a single active stock thread on this task. Texts are authored by the conversational model, not templates. Use source refs/keys and verbatim quotes.',
    {taskId:s,threadId:ns,stock:arr(strictObject({name:s,quantity:s,state:en(['available','needed','uncertain']),evidence:evidenceSchema})),
      extras:arr(itemSchema),extrasAnswer:en(['unanswered','none','reported']),summary:s,ownerMessage:s,cookQuestion:ns,evidence:evidenceSchema}),
  spec('record_additional_purchases','Retain the cook answer about any other kitchen purchases for this task, including none. This is an answer, not a recipe edit. Use record_need as well for actual named extra items. Do not infer none from silence.',
    {taskId:s,status:en(['none','reported','unclear']),evidence:evidenceSchema}),
  spec('record_need','Record a genuinely independent household shortage or its ordered/received/cancelled status. Do NOT create this for an item merely missing in the current checklist: report_stock already covers that purchase with its owner-supplied quantity. Use empty quantity when the current source gives none. Resolve clear aliases, keep different oils distinct; ordering is owner-only.',
    {id:ns,name:s,quantity:s,status:en(['needed','ordered','received','cancelled']),evidence:evidenceSchema}),
  spec('prepare_shopping','Build the current shopping proposal from owner-confirmed ingredients, cook stock reports and open household needs. Ask if checking is incomplete unless owner explicitly wants to proceed. Returns facts for a natural message; does not send or order.',
    {taskId:s,ownerAcceptsCurrentStock:{type:'boolean'},evidence:evidenceSchema}),
  spec('record_order','Record what the OWNER reports ordering from this task shopping proposal. all=true only if explicitly all; otherwise exact item names. A future intention is not an order. Completes only fully ordered shopping items.',
    {taskId:s,all:{type:'boolean'},itemNames:arr(s),evidence:evidenceSchema}),
  spec('record_question','Keep a specific unresolved question so later replies can answer it. Update an existing ID when answered. Do not ask repeatedly for already known facts. Task/rule references must come from context.',
    {id:ns,targetId:ns,question:s,topic:en(['ingredients','rule_scope','stock','order','other']),waitingOn:en(['owner','cook']),status:en(['open','answered']),evidence:evidenceSchema}),
  spec('schedule_followup','Schedule one follow-up ONLY when the owner explicitly requests it or an applicable confirmed household instruction authorizes it. This is NOT stock-check finalization. Clarify what happens and one-time/household scope first. Never schedule repeated nagging.',
    {taskId:s,recipientRole:en(['owner','cook']),delayMinutes:{type:'integer'},purpose:s,evidence:evidenceSchema}),
  spec('cancel_followup','Cancel a specific requested follow-up without cancelling the meal or changing the shopping list. Owner instruction required; use the reminder ID from task context.',{reminderId:s,evidence:evidenceSchema}),
  spec('propose_message','Draft a message to the other participant, or an optional button message. It will be reviewed before sending. Calling again for the same recipient/task/purpose replaces that staged draft; separate meal-category menus can coexist. Owner text is English; cook text is Roman Hinglish. Include only permitted shared facts. Do not claim delivery or duplicate the final reply to the current speaker.',
      {recipientRole:en(['owner','cook']),taskId:ns,purpose:en(['meal_choices','stock_check','shopping','clarify','notification','order_update','urgent_correction']),text:s,coordination:messageCoordinationSchema,buttons:arr(strictObject({title:s,action:en(['select_meal','confirm_ingredients','edit_ingredients','rule_once','rule_household']),targetId:s,value:ns}))}),
];
export const norm=(v:string)=>v.normalize('NFKC').trim().toLowerCase().replace(/\s+/g,' ');
export const taskContentHash=(t:AgentRecord)=>agentHash({date:t.date,mealIds:t.mealIds,items:t.items,shopping:t.shopping,ownerPlanning:t.ownerPlanning,ownerStockDecision:t.ownerStockDecision,activeAmendmentId:t.activeAmendmentId});
function validateArguments(schema:any,value:unknown):boolean{
  if(schema.anyOf)return schema.anyOf.some((option:any)=>validateArguments(option,value));
  if(schema.enum&&!schema.enum.includes(value))return false;
  const types=Array.isArray(schema.type)?schema.type:[schema.type];
  if(value===null)return types.includes('null');
  if(types.includes('object')){if(!value||typeof value!=='object'||Array.isArray(value))return false;const obj=value as Record<string,unknown>;
    return (schema.required||[]).every((k:string)=>k in obj)&&Object.keys(obj).every(k=>schema.properties?.[k]&&validateArguments(schema.properties[k],obj[k]));}
  if(Array.isArray(value))return types.includes('array')&&value.every(v=>validateArguments(schema.items,v));
  if(types.includes('integer'))return Number.isInteger(value);
  return types.includes(typeof value);
}
const id=(kind:string)=>`${kind}:${randomUUID()}`;
export function buttonFingerprint(record:AgentRecord,action:string,value:string|null,records:AgentRecord[]):string{
  if(action==='select_meal'){
    const category=records.find(r=>r.kind==='meal'&&r.id===value)?.category;
    return agentHash({date:record.date,status:record.status==='cancelled'||record.status==='completed'?record.status:'open',
      selected:(record.mealIds as string[] || []).filter(mid=>records.find(r=>r.id===mid)?.category===category)});
  }
  return agentHash({version:record.version,items:record.items,status:record.status});
}
export class AgentWorkspace {
  readonly before:AgentState;working:AgentState;changes=new Map<string,AgentRecord>();
  readonly current:JournalEvent;readonly sources:SourceTurn[];readonly roles:ParticipantRoles;readonly now:string;
  requiredSelection?:{taskId:string;mealId:string};
  currentSourceKeys:Set<string>;
  learner=false;
  memoryEnabled=true;
  constructor(state:AgentState,current:JournalEvent,sources:SourceTurn[],roles:ParticipantRoles,now:string,currentKeys:string[]=[current.key!]){
    this.before=structuredClone(state);this.working=structuredClone(state);this.current=current;this.sources=sources;this.roles=roles;this.now=now;
    this.currentSourceKeys=new Set(currentKeys);
  }
  get actor(){return this.current.participantRole as 'owner'|'cook';}
  get records(){return this.working.records;}
  get changesArray(){return [...this.changes.values()];}
  memory(query='',taskId?:string|null,actor=this.actor){return memoryBrief(this.memoryEnabled?this.records:[],this.roles,this.before.householdId,actor,this.now,query,taskId);}
  preferences(role=this.actor,taskId?:string|null){return participantPreferences(this.records,this.roles,this.before.householdId,role,this.now,taskId);}
  workClock(){const timezone=household(this.roles.store.events,this.before.householdId)?.rules.timezone||'UTC';
    return {timezone,sourceLocalDate:localDate(String(this.current.serviceWindowAt||this.current.at),timezone),responseLocalDate:localDate(this.now,timezone),
      bindings:{owner:this.roles.active('owner',this.before.householdId)?.bindingKey,cook:this.roles.active('cook',this.before.householdId)?.bindingKey}};}
  currentWork(actor=this.actor){return currentWorkContext(this.records,this.roles.store.events,actor,this.workClock());}
  coordination(actor=this.actor,taskId?:string){return coordinationContext(this.records,this.roles.store.events,actor,this.before.householdId,taskId,this.workClock());}
  sourceRef(key:string){const index=this.sources.findIndex(source=>source.key===key);return index<0?key:`@${index+1}`;}
  modelSources(){return this.sources.map(source=>({...source,ref:this.sourceRef(source.key)}));}
  safe<T>(value:T,includeOwnQuotes=true):T{
    const allowed=new Set(includeOwnQuotes?this.sources.map(s=>s.key):[]);
    const visit=(v:any):any=>Array.isArray(v)?v.map(visit):v&&typeof v==='object'?
      Object.fromEntries(Object.entries(v).filter(([k])=>!(k==='quote'&&typeof v.messageKey==='string'&&!allowed.has(v.messageKey))).map(([k,x])=>[k,visit(x)])):v;
    return visit(value);
  }
  rewriteDraft(ref:string,text:string){const draft=this.changes.get(ref);if(!draft||draft.kind!=='message')throw new Error('not_a_staged_message');
    const body=this.text(text,draft.recipientRole==='cook'?2800:3800);if(/[\u0900-\u097f]/.test(body))throw new Error('written_output_must_use_latin_script');
    if((draft.buttons as unknown[]).length&&body.length>1024)throw new Error('message_too_long_for_buttons');this.put({...draft,text:body});}
  silenceFinalReply(){for(const r of this.changesArray.filter(r=>r.kind==='message'&&r.recipientRole===this.actor&&r.purpose==='reply')){
    this.changes.delete(r.id);this.working.records=this.records.filter(p=>p.id!==r.id);
  }this.removeOrphanStagedThreads();}
  omitCookDraft(ref:string){const r=this.changes.get(ref);if(!r||r.kind!=='message'||r.recipientRole!=='cook')throw new Error('not_a_staged_cook_message');
    this.changes.delete(ref);this.working.records=this.records.filter(r=>r.id!==ref);this.removeOrphanStagedThreads();}
  restore(records:AgentRecord[]){this.working=structuredClone(this.before);this.changes.clear();for(const r of structuredClone(records))this.put(r);}
  validateBundle(){
    for(const r of this.changesArray){
      if(r.taskId)this.find(String(r.taskId),'task');
      if(r.kind==='recipe')for(const mid of r.mealIds as string[])this.find(mid,'meal');
      if(r.kind==='question'&&r.targetId)this.find(String(r.targetId));
      if(r.kind==='message'&&this.roles.active(r.recipientRole as 'owner'|'cook',this.before.householdId)?.bindingKey!==r.binding)throw new Error('recipient_binding_changed');
      if(r.kind==='thread'&&!this.before.records.some(p=>p.id===r.id)&&!linkedMessages(this.records,r.id).length)throw new Error('thread_request_message_required');
      if(r.kind==='message')for(const link of r.threadLinks as ThreadLink[]||[]){const thread=this.thread(link.threadId);
        if(link.kind==='answer'&&((thread.answers as ThreadAnswer[]||[]).at(-1)?.version!==link.answerVersion||r.recipientRole!==thread.requesterRole))throw new Error('thread_answer_link_invalid');}
      if(r.kind==='message'&&r.contextThreadId){const thread=this.thread(String(r.contextThreadId));if(r.speakerRelation!=='current_speaker'||thread.responderBinding!==r.binding)throw new Error('invalid_direct_reply_context');}
    }
  }
  private find(ref:string,kind?:AgentRecord['kind']){const r=this.records.find(r=>r.id===ref&&(!kind||r.kind===kind));if(!r)throw new Error('unknown_record_reference');return r;}
  private owner(){if(this.actor!=='owner')throw new Error('owner_confirmation_required');}
  private text(value:unknown,max=2000):string{if(typeof value!=='string'||!value.trim()||value.length>max)throw new Error('invalid_text_value');return value.trim();}
  private evidence(value:unknown,owner=false):Evidence[]{
    if(!Array.isArray(value)||!value.length||value.length>20)throw new Error('source_evidence_required');
    return value.map(e=>{const source=this.sources.find(s=>s.key===e?.messageKey)||(/^@[1-9][0-9]*$/.test(String(e?.messageKey))?this.sources[Number(e.messageKey.slice(1))-1]:undefined);
      if(!source||typeof e.quote!=='string'||!e.quote.trim()||!source.text.includes(e.quote)||(owner&&source.role!=='owner'))throw new Error('source_evidence_not_available');
      return {messageKey:source.key,quote:e.quote};});
  }
  private items(value:unknown,owner=true):AgentItem[]{
    if(!Array.isArray(value)||value.length>40)throw new Error('invalid_ingredient_list');
    return value.map(i=>{const evidence=this.evidence(i.evidence,owner);const quantity=typeof i.quantity==='string'?i.quantity:'';
      if(quantity.length>100||quantity&&!evidence.some(e=>e.quote.includes(quantity)))throw new Error('quantity_not_in_original_source');
      return {name:this.text(i.name,100),quantity,evidence};});
  }
  private put(r:AgentRecord){r={...r,version:(this.before.records.find(x=>x.id===r.id)?.version || 0)+1};
    const n=this.records.findIndex(x=>x.id===r.id);if(n<0)this.records.push(r);else this.records[n]=r;this.changes.set(r.id,r);return r;}
  private catalogPermission(capability:string,mealIds:string[],taskId?:string|null,recipe?:AgentRecord){
    return this.records.find(r=>r.kind==='delegation'&&r.status==='active'&&r.capability===capability&&r.beneficiaryBinding===this.current.participantBinding&&
      r.ownerBinding===this.roles.active('owner',this.before.householdId)?.bindingKey&&(!r.validUntil||String(r.validUntil)>this.now)&&(!r.taskId||r.taskId===taskId)&&
      [...r.mealIds as string[]].sort().join('|')===[...mealIds].sort().join('|')&&(!recipe||r.recipeId===recipe.id&&r.recipeVersion===recipe.version));
  }
  private removeOrphanStagedThreads(){
    for(const t of this.records.filter(r=>r.kind==='thread'&&!this.before.records.some(p=>p.id===r.id)&&!linkedMessages(this.records,r.id).length)){
      this.changes.delete(t.id);this.working.records=this.records.filter(r=>r.id!==t.id);
    }
  }
  private task(ref:string){const t=this.find(ref,'task');if(['cancelled','completed'].includes(t.status))throw new Error('task_closed_create_followup');
    if(t.ownerBinding!==this.roles.active('owner',this.before.householdId)?.bindingKey||t.cookBinding!==this.roles.active('cook',this.before.householdId)?.bindingKey)throw new Error('task_participant_changed');return t;}
  private thread(ref:string){const t=this.find(ref,'thread');if(t.status==='cancelled')throw new Error('thread_cancelled');
    if(this.roles.active(t.requesterRole as 'owner'|'cook',this.before.householdId)?.bindingKey!==t.requesterBinding||this.roles.active(t.responderRole as 'owner'|'cook',this.before.householdId)?.bindingKey!==t.responderBinding)throw new Error('thread_participant_changed');
    if(t.expiresOn&&String(t.expiresOn)<localDate(this.now,household(this.roles.store.events,this.before.householdId)?.rules.timezone||'UTC'))throw new Error('thread_scope_expired');return t;}
  private meals(ids:unknown):string[]{if(!Array.isArray(ids)||ids.length>6)throw new Error('invalid_meal_selection');
    for(const mid of ids){const meal=this.find(mid,'meal');if(meal.status!=='enabled')throw new Error('meal_not_enabled');}return [...new Set(ids)].sort();}
  private date(value:unknown){const date=this.text(value,10);if(!/^\d{4}-\d{2}-\d{2}$/.test(date)||new Date(`${date}T12:00:00Z`).toISOString().slice(0,10)!==date)throw new Error('invalid_date');return date;}
  context(domain:string,query=''){
    if(domain==='threads')return threadContext(this.records,this.roles.store.events,this.before.householdId,this.actor,
      localDate(this.now,household(this.roles.store.events,this.before.householdId)?.rules.timezone||'UTC'),
      {owner:this.roles.active('owner',this.before.householdId)?.bindingKey,cook:this.roles.active('cook',this.before.householdId)?.bindingKey},(this.current.message as any)?.context?.id,query)
      .map(t=>({...t,workAssessment:threadWorkContext(this.records.find(r=>r.id===t.id)!,this.records,this.roles.store.events,this.workClock())}));
    const visible=this.records.filter(r=>r.kind!=='message' && !(r.kind==='question'&&this.actor==='cook'&&this.records.some(t=>t.id===r.targetId&&t.kind==='rule'&&t.audience==='owner'))&& (r.kind!=='rule'||(r.status!=='revoked'&&(!r.validUntil||String(r.validUntil)>=this.now.slice(0,10))&&
      (!r.taskId||this.records.some(t=>t.kind==='task'&&t.id===r.taskId&&!['completed','cancelled'].includes(t.status)))&&
       (!r.audience||r.audience==='shared'||r.audience==='owner'&&this.actor==='owner'||r.binding===this.current.participantBinding))))
      .filter(r=>r.kind!=='setting'||r.status==='active'&&this.roles.bindings().some(b=>b.householdId===this.before.householdId&&b.bindingKey===r.binding)&&(!r.validUntil||String(r.validUntil)>this.now))
      .filter(r=>r.kind!=='delegation'||r.status==='active'&&r.ownerBinding===this.roles.active('owner',this.before.householdId)?.bindingKey&&this.roles.bindings().some(b=>b.householdId===this.before.householdId&&b.bindingKey===r.beneficiaryBinding)&&(!r.validUntil||String(r.validUntil)>this.now));
    if(domain==='history')return this.modelSources().filter(s=>!query||s.key===query||s.ref===query||norm(s.text).includes(norm(query))).slice(-20);
    const kinds=domain==='rules'?['rule','question','setting','delegation']:domain==='meals'?['meal','recipe','delegation']:['task','need','question','reminder'];
    return this.safe(visible.filter(r=>kinds.includes(r.kind)&&
      (domain!=='meals'||query||r.kind==='meal'&&r.status==='enabled'||r.kind==='recipe'&&r.status==='active'||r.kind==='delegation')&&
       (!query||r.id===query||norm(JSON.stringify(r)).includes(norm(query)))).map(r=>r.kind==='reminder'?{...r,relevance:recordRelevance(r,this.records,this.roles.store.events,this.workClock()),executionStatus:this.roles.store.events.find(e=>e.kind==='coordination_wake_result'&&e.key===r.id)?.status||r.status}:r.kind==='question'?{...r,relevance:recordRelevance(r,this.records,this.roles.store.events,this.workClock())}:r.kind!=='task'?r:{...r,
       relevance:taskRelevance(r,this.roles.store.events,this.workClock()),coordination:this.coordination(this.actor,r.id)[0],
       communications:this.records.filter(m=>m.kind==='message'&&m.taskId===r.id).slice(-6).map(m=>({recipient:m.recipientRole,purpose:m.purpose,
          status:this.roles.store.events.find(e=>e.kind==='coordination_delivery'&&e.key===m.id)?.status||'queued_not_yet_sent'}))}));
  }
  async execute(name:string,args:Record<string,any>):Promise<Record<string,unknown>>{
    const previous=structuredClone(this.working),changes=new Map(structuredClone([...this.changes]));
    try{const tool=coordinatorTools.find(t=>t.name===name);if(!tool||!validateArguments(tool.parameters,args))throw new Error('invalid_tool_arguments');
      const result=this.apply(name,args);return this.safe({ok:true,...result});}catch(error){this.working=previous;this.changes=changes;
      if(['remember','revise','forget'].includes(name))return {ok:false,error:error instanceof Error?error.message:'memory_tool_failed',
        ...(error instanceof MemoryMetadataError?{field:error.field,expected:error.expected,metadataFailure:true}:{}),
        sourceTime:this.current.serviceWindowAt||this.current.at,householdTimezone:household(this.roles.store.events,this.before.householdId)?.rules.timezone||'UTC',
        eligibleSources:this.modelSources().slice(-3),
        recovery:'No memory changes from this call. Correct the named field using expected. For an ordinary current preference use validFrom=null and validUntil=null. Use recall and exact id/version for corrections. Keep valid source evidence unchanged. Do not repeat the same rejected arguments or claim the preference was saved. If repair cannot succeed, give an honest unsaved outcome with normal review.'};
      return {ok:false,error:error instanceof Error?error.message:'tool_failed',eligibleSources:this.modelSources().slice(-3),
        knownTasks:this.records.filter(r=>r.kind==='task').map(r=>({id:r.id,date:r.date,goal:r.goal,mealIds:r.mealIds,status:r.status})),
        recovery:'No changes from this failed call. Use eligibleSources.ref or its exact canonical key for evidence.messageKey and quote original text verbatim. Keep quantity empty when unstated. For a partial cook reply, record_partial_stock_update can preserve clear needs and notify owner without final-shopping readiness. Do not repeat a failed final-list action with unchanged facts or discard valid staged answers.'};}
  }
  private apply(name:string,a:Record<string,any>):Record<string,unknown>{
    if(name==='recall')return this.memory(a.query,a.taskId);
    if(['remember','revise','forget'].includes(name)){
      const memory=memoryMutation(name,a,{records:this.records,roles:this.roles,current:this.current,now:this.now,evidence:this.evidence(a.evidence),currentKeys:this.currentSourceKeys,learner:this.learner});
      const result=this.put(memory);
      if(name==='forget'){
        const forgotten=new Set([result.id]);let found=true;
        while(found){found=false;for(const dependent of this.records.filter(r=>r.kind==='memory'&&r.status==='active'&&(r.dependencies as {id:string}[]||[]).some(d=>forgotten.has(d.id)))){
          this.put({...dependent,status:'forgotten',value:'',suppressedSources:[...new Set([...(dependent.suppressedSources as string[]||[]),...(dependent.sourceKeys as string[]||[])])],sourceKeys:[],evidence:result.evidence});forgotten.add(dependent.id);found=true;
        }}
      }
      return {memory:result,staged:true,brief:this.memory('',a.taskId)};
    }
    if(name==='discard_staged_changes'){
      for(const ref of a.recordIds){if(!this.changes.has(ref))throw new Error('not_a_staged_record');this.changes.delete(ref);this.working.records=this.records.filter(r=>r.id!==ref);
        const old=this.before.records.find(r=>r.id===ref);if(old)this.working.records.push(structuredClone(old));}
      this.removeOrphanStagedThreads();return {discarded:a.recordIds};
    }
    if(name==='get_context')return {records:this.context(a.domain,a.query)};
    if(name==='propose_message'){
      if(a.recipientRole===this.actor&&!a.buttons.length&&!a.coordination.replyTo)throw new Error('use_final_message_to_reply_to_current_speaker');
      return {draft:this.draft(a.recipientRole,a.text,a.taskId,a.buttons,a.purpose,a.coordination)};
    }
    const evidence=this.evidence(a.evidence);
    if(name==='set_catalog_permission'){
      this.owner();this.evidence(a.evidence,true);if(!evidence.some(e=>this.currentSourceKeys.has(e.messageKey)))throw Error('explicit_current_permission_required');
      const mealIds=this.meals(a.mealIds);if(!mealIds.length)throw Error('permission_meals_required');
      if(a.taskId)this.task(a.taskId);
      if(a.validUntil&&(!Number.isFinite(Date.parse(a.validUntil))||a.validUntil<=this.now))throw Error('invalid_permission_expiry');
      if(a.capability==='reuse_recipe'){const recipe=this.find(a.recipeId,'recipe');if(recipe.status!=='active'||recipe.confirmed!==true||recipe.version!==a.recipeVersion||[...recipe.mealIds as string[]].sort().join('|')!==mealIds.join('|'))throw Error('permission_requires_exact_confirmed_recipe');}
      else if(a.recipeId!==null||a.recipeVersion!==null||a.beneficiary!=='cook')throw Error('ingredient_delegation_requires_cook_and_meals');
      const beneficiary=this.roles.active(a.beneficiary,this.before.householdId);if(!beneficiary)throw Error('permission_recipient_unavailable');
      const old=a.id?this.find(a.id,'delegation'):undefined;
      return {permission:this.put({...old,id:old?.id||id('delegation'),kind:'delegation',version:1,status:a.status,capability:a.capability,recipeId:a.recipeId,recipeVersion:a.recipeVersion,
        mealIds,taskId:a.taskId,validUntil:a.validUntil,ownerBinding:this.current.participantBinding,beneficiaryBinding:beneficiary.bindingKey,evidence})};
    }
    if(name==='record_ingredient_knowledge'){
      if(this.actor!=='cook')throw Error('cook_knowledge_required');const mealIds=this.meals(a.mealIds),items=this.items(a.items,false);
      if(!mealIds.length||!items.length)throw Error('ingredient_knowledge_requires_meals_and_items');
      if(a.taskId){const task=this.task(a.taskId);if([...task.mealIds as string[]].sort().join('|')!==mealIds.join('|'))throw Error('knowledge_task_meals_mismatch');}
      const permission=this.catalogPermission('supply_ingredients',mealIds,a.taskId),authorized=!!permission;
      const old=this.records.find(r=>r.kind==='recipe'&&r.status==='attributed'&&r.authorBinding===this.current.participantBinding&&[...r.mealIds as string[]].sort().join('|')===mealIds.join('|'));
      return {recipe:this.put({...old,id:old?.id||id('recipe'),kind:'recipe',version:1,status:authorized?'active':'attributed',confirmed:authorized,mealIds,items,
        authorBinding:this.current.participantBinding,attribution:'cook_supplied',taskId:a.taskId,validUntil:permission?.validUntil||null,permissionRef:permission?{id:permission.id,version:permission.version}:null,evidence})};
    }
    if(name==='set_waiting_disposition'){
      const thread=this.thread(a.threadId);
      return {thread:this.put({...thread,waitingDisposition:{reason:this.text(a.reason),reconsiderOn:a.reconsiderOn,answerVersion:(thread.answers as ThreadAnswer[]||[]).at(-1)?.version||0,sourceKeys:[...this.currentSourceKeys],at:this.now},evidence})};
    }
    if(name==='set_participant_preferences'){
      if(!evidence.some(e=>this.currentSourceKeys.has(e.messageKey))||this.learner)throw Error('preference_requires_current_explicit_input');
      const preferences=validatePreferences({language:a.language,media:a.media,contact:a.contact});
      if(a.taskId)this.task(a.taskId);
      if(a.validUntil&&(!Number.isFinite(Date.parse(a.validUntil))||a.validUntil<=this.now))throw Error('invalid_preference_expiry');
      const binding=String(this.current.participantBinding),ref=`setting:${binding}:${a.taskId||'standing'}`;
      const old=this.records.find(r=>r.kind==='setting'&&r.id===ref);
      const unchanged=old?.status==='active'&&agentHash(old.preferences)===agentHash(preferences)&&old.validUntil===a.validUntil;
      return {setting:unchanged?old:this.put({id:ref,kind:'setting',version:1,status:'active',householdId:this.before.householdId,binding,preferences,taskId:a.taskId,validUntil:a.validUntil,updatedAt:this.now,evidence,policy:preferencePolicy}),
        changed:!unchanged,persistedFields:['language','media','contact'],styleMemorySaved:false,
        guidance:'Brevity, bullet points, detail and tone are not stored here. Use remember/revise for a requested writing-style preference before claiming it is remembered.'};
    }
    if(name==='set_cook_update_disposition'){
      this.owner();const thread=this.thread(a.threadId),answer=(thread.answers as ThreadAnswer[]||[]).at(-1);
      if(thread.requesterRole!=='cook'||thread.responderRole!=='owner'||!answer||answer.complete)throw new Error('only_partial_cook_return_can_be_deferred');
      if(a.disposition==='defer'&&linkedMessages(this.records,thread.id,'answer',answer.version).some(m=>messageProgress(m,this.roles.store.events).attempted))throw new Error('cook_update_already_attempted');
      thread.cookDeferral={status:a.disposition==='defer'?'deferred':'released',answerVersion:answer.version,reason:this.text(a.reason),evidence,at:this.now,policy:cookCommunicationPolicy};
      return {thread:this.put(thread)};
    }
    if(name==='cancel_thread'){const thread=this.thread(a.threadId);return {thread:this.put({...thread,status:'cancelled',evidence})};}
    if(name==='record_thread_response'){
      const thread=this.thread(a.threadId),keys=[...new Set(evidence.map(e=>e.messageKey))].sort((a,b)=>this.sources.findIndex(s=>s.key===a)-this.sources.findIndex(s=>s.key===b));
      if(!thread.expectsResponse)throw new Error('thread_does_not_expect_response');
      if(!keys.some(k=>this.currentSourceKeys.has(k)))throw new Error('thread_response_requires_current_input');
      if(['complete','partial'].includes(a.relation))for(const key of keys.filter(k=>this.currentSourceKeys.has(k))){
        const quoted=(this.roles.store.events.find(e=>e.kind==='message_received'&&e.key===key)?.message as any)?.context?.id;
        const sent=quoted?this.roles.store.events.find(e=>e.kind==='coordination_send_result'&&e.messageId===quoted):undefined;
        const origin=sent?this.records.find(r=>r.kind==='message'&&r.recipientRole===this.actor&&r.binding===this.current.participantBinding&&String(sent.key).startsWith(`${r.id}:`)):undefined;
        const questions=(origin?.threadLinks as ThreadLink[]||[]).filter(l=>l.kind==='question');
        if((questions.length||origin?.contextThreadId)&&!questions.some(l=>l.threadId===thread.id)&&origin?.contextThreadId!==thread.id)throw new Error('quoted_reply_targets_different_thread');
      }
      const assessments=thread.assessments as any[]||[];
      const sameSource=(r:{sourceKeys:string[]})=>r.sourceKeys.length===keys.length&&keys.every(k=>r.sourceKeys.includes(k));
      const existing=assessments.find(sameSource),committed=this.before.records.find(r=>r.id===thread.id);
      if(existing&&((committed?.assessments as any[]||[]).some(sameSource)||a.relation==='unchanged'||existing.relation===a.relation&&existing.summary===a.summary))return {thread,alreadyAssessed:true};
      // Review may refine this turn's staged interpretation, never a committed historical answer.
      const answers=(thread.answers as ThreadAnswer[]||[]).filter(r=>!existing||!sameSource(r));
      if(['complete','partial','unchanged'].includes(a.relation)&&this.actor!==thread.responderRole)throw new Error('thread_responder_required');
      if(a.relation==='unchanged'&&!answers.length)throw new Error('no_previous_thread_answer');
      const summary=this.text(a.summary,2000);
      thread.answers=['complete','partial'].includes(a.relation)?[...answers,{version:(answers.at(-1)?.version||0)+1,summary,complete:a.relation==='complete',sourceKeys:keys,at:this.now}]:answers;
      thread.assessments=[...assessments.filter(r=>!existing||!sameSource(r)),{sourceKeys:keys,relation:a.relation,summary,at:this.now}];thread.evidence=evidence;
      return {thread:this.put(thread),returnMessageNeeded:['complete','partial'].includes(a.relation)};
    }
    if(name==='cancel_followup'){this.owner();const reminder=this.find(a.reminderId,'reminder');return {reminder:this.put({...reminder,status:'cancelled',evidence})};}
    if(name==='propose_rule'){
      if(a.id)this.owner(); // A cook can propose a new candidate, never downgrade/replace an owner's instruction.
      if(a.status==='active'||a.status==='revoked')this.owner();
      if(a.status==='active'&&(!a.confirmed||a.scope==='unknown'||a.unresolved?.length))throw new Error('instruction_scope_or_meaning_unresolved');
      if(a.scope==='task'&&!a.taskId)throw new Error('task_scope_requires_task');if(a.taskId)this.task(a.taskId);
      const old=a.id?this.find(a.id,'rule'):undefined;
      return {rule:this.put({...old,id:old?.id || id('rule'),kind:'rule',version:1,status:a.status,title:this.text(a.title,150),instruction:this.text(a.instruction),
        scope:a.scope,taskId:a.taskId,audience:a.audience,confirmed:a.confirmed&&this.actor==='owner',unresolved:a.unresolved,evidence})};
    }
    if(name==='set_meal'){
      this.owner();const old=a.id?this.find(a.id,'meal'):this.records.find(r=>r.kind==='meal'&&norm(String(r.name))===norm(a.name));
      return {meal:this.put({...old,id:old?.id || id('meal'),kind:'meal',version:1,status:'enabled',name:this.text(a.name,150),category:a.category,aliases:a.aliases,evidence})};
    }
    if(name==='set_usual_ingredients'){
      this.owner();this.evidence(a.evidence,true);const mealIds=this.meals(a.mealIds);if(!mealIds.length)throw new Error('recipe_needs_meal');
      const old=a.id?this.find(a.id,'recipe'):this.records.find(r=>r.kind==='recipe'&&[...r.mealIds as string[]].sort().join('|')===[...mealIds].sort().join('|'));
      const items=this.items(a.items);if(a.status==='active'&&!items.length)throw new Error('recipe_items_required');
      return {recipe:this.put({...old,id:old?.id || id('recipe'),kind:'recipe',version:1,status:a.status,mealIds,items,confirmed:true,evidence})};
    }
    if(name==='amend_task'){
      this.owner();this.evidence(a.evidence,true);const base=this.find(a.baseTaskId,'task');
      if(base.status==='cancelled'||base.ownerBinding!==this.current.participantBinding||base.cookBinding!==this.roles.active('cook',this.before.householdId)?.bindingKey)throw new Error('amendment_participant_or_scope_invalid');
      const meals=this.meals(a.mealIds);if(!meals.length)throw new Error('amendment_meals_required');
      if(meals.some(mid=>!(base.categories as string[]).includes(String(this.find(mid,'meal').category))))throw new Error('meal_category_does_not_match_task');
      const existing=base.parentTaskId&&!['completed','cancelled'].includes(base.status)?base:this.records.find(r=>r.kind==='task'&&r.parentTaskId===base.id&&!['completed','cancelled'].includes(r.status));
      const parent=existing?this.find(String(existing.parentTaskId),'task'):base;
      const changed=!!existing&&JSON.stringify(existing.mealIds)!==JSON.stringify(meals);
      const target:AgentRecord=existing?{...existing,mealIds:meals,...changed?{ingredientsConfirmed:false,stockComplete:false,shopping:[],ownerStockDecision:undefined}:{}}:
        {id:id('task'),kind:'task',version:1,status:'waiting',goal:base.goal,date:base.date,categories:base.categories,mealIds:meals,items:structuredClone(base.items||[]),ingredientsConfirmed:false,
          stock:structuredClone(base.stock||[]),stockComplete:false,shopping:[],orderedItems:[],orderReports:[],additionalPurchases:structuredClone(base.additionalPurchases),
          ownerBinding:base.ownerBinding,cookBinding:base.cookBinding,parentTaskId:base.id,
          previousPlan:{taskId:base.id,version:base.version,date:base.date,mealIds:structuredClone(base.mealIds),items:structuredClone(base.items),stock:structuredClone(base.stock)},
          priorPurchases:structuredClone((base.shopping as unknown[]||[]).length?effectiveShopping(base):base.priorPurchases||[]),evidence};
      target.ownerPlanning={status:a.settled?'settled':'clarifying',summary:this.text(a.summary),evidence,at:this.now};target.waitingOn='owner';target.status='waiting';target.evidence=evidence;
      this.put({...parent,activeAmendmentId:target.id});return {task:this.put(target),previousTaskPreserved:true};
    }
    if(name==='correct_order_report'){
      this.owner();this.evidence(a.evidence,true);const requested=this.find(a.taskId,'task'),names=(a.notOrderedItemNames as string[]).map(norm);
      const task=requested.parentTaskId&&names.every(n=>!(requested.orderReports as any[]||[]).some(report=>report.items.some((i:any)=>norm(i.name)===n)))?this.find(String(requested.parentTaskId),'task'):requested;
      if(task.ownerBinding!==this.current.participantBinding)throw new Error('task_participant_changed');
      const rows=effectiveShopping(task);
      if(names.length&&names.every(n=>rows.some(r=>norm(r.name)===n&&r.orderCorrection)))return {task,alreadyRecorded:true,purchaseView:purchaseView(task)};
      if(!names.length||names.some(n=>!rows.some(r=>norm(r.name)===n&&r.state==='ordered')))throw new Error('correction_requires_current_reported_order_item');
      const correction={itemNames:names,reason:this.text(a.reason),at:this.now,evidence};task.orderCorrections=[...(task.orderCorrections as unknown[]||[]),correction];this.put(task);
      for(const row of rows.filter(r=>names.includes(norm(r.name))&&r.needId)){const need=this.find(row.needId,'need');this.put({...need,status:'needed',orderCorrections:[...(need.orderCorrections as unknown[]||[]),correction],evidence});}
      for(const followup of this.records.filter(r=>r.kind==='task'&&r.parentTaskId===task.id&&!['completed','cancelled'].includes(r.status))){
        followup.priorPurchases=effectiveShopping(task);followup.shopping=[];this.put(followup);
        if(ownerStockDecision(followup)&&ownerStockDecision(followup).decision!=='request_cook_check')this.apply('prepare_shopping',{taskId:followup.id,ownerAcceptsCurrentStock:true,evidence});
      }
      return {task:this.find(task.id,'task'),purchaseView:purchaseView(task)};
    }
    if(name==='start_task'){
      const date=this.date(a.date),mealIds=this.meals(a.mealIds);if(this.actor==='cook'&&mealIds.length)throw new Error('owner_selects_meals');
      const categories=a.categories as string[];if(!Array.isArray(categories)||!categories.length||categories.length>3)throw new Error('meal_categories_required');
      const existing=this.records.find(r=>r.kind==='task'&&r.date===date&&![ 'completed','cancelled'].includes(r.status)&&[...r.categories as string[]].sort().join('|')===[...categories].sort().join('|'));
      if(existing)return {task:existing,reused:true};
      return {task:this.put({id:id('task'),kind:'task',version:1,status:'active',goal:this.text(a.goal),date,categories,mealIds,items:[],stock:[],shopping:[],orderedItems:[],
        ingredientsConfirmed:false,stockComplete:false,waitingOn:'owner',ownerBinding:this.roles.active('owner',this.before.householdId)?.bindingKey,
        cookBinding:this.roles.active('cook',this.before.householdId)?.bindingKey,evidence})};
    }
    if(name==='record_need'){
      if(a.status==='ordered')this.owner();const old=a.id?this.find(a.id,'need'):this.records.find(r=>r.kind==='need'&&['needed','ordered'].includes(r.status)&&norm(String(r.name))===norm(a.name));
      if(old?.status==='ordered'&&a.status==='needed')throw new Error('need_already_ordered_clarify_receipt_or_distinct_new_shortage');
      if(old?.quantity&&a.quantity&&quantityKey(String(old.quantity))!==quantityKey(a.quantity))throw new Error('need_quantity_conflict_clarify');
      if(a.quantity&&!evidence.some(e=>e.quote.includes(a.quantity)))throw new Error('quantity_not_in_original_source');
      return {need:this.put({...old,id:old?.id || id('need'),kind:'need',version:1,status:a.status,name:this.text(a.name,100),quantity:a.quantity||old?.quantity||'',evidence})};
    }
    if(name==='record_question'){
      if(a.targetId)this.find(a.targetId);const old=a.id?this.find(a.id,'question'):undefined;
      if(this.actor!=='owner'&&(old?.waitingOn==='owner'||a.status==='answered'&&a.waitingOn==='owner'))throw new Error('owner_must_resolve_owner_question');
      return {question:this.put({...old,id:old?.id||id('question'),kind:'question',version:1,status:a.status,targetId:a.targetId,question:this.text(a.question),topic:a.topic,waitingOn:a.waitingOn,evidence})};
    }
    if(name==='record_order'){
      this.owner();const previous=this.find(a.taskId,'task');
      if(previous.status==='completed'&&a.all||!a.all&&(a.itemNames as string[]).length>0&&(a.itemNames as string[]).every(n=>(previous.orderedItems as string[]||[]).includes(norm(n))))return {task:previous,alreadyRecorded:true,purchaseView:purchaseView(previous)};
    }
    const t=this.task(a.taskId);
    if(name==='resolve_no_purchase'){
      if(!t.ingredientsConfirmed||!(t.items as AgentItem[]||[]).length)throw Error('confirmed_ingredients_required');
      const decision=ownerStockDecision(t),stock=t.stock as {name:string;state:string}[]||[];
      if(decision?.decision!=='all_available'&&(!t.stockComplete||(t.items as AgentItem[]).some(i=>!stock.some(s=>norm(s.name)===norm(i.name)&&s.state==='available'))))throw Error('all_meal_items_must_be_available');
      if((t.orderedItems as string[]||[]).length)throw Error('use_existing_order_resolution');
      t.status='completed';t.waitingOn='none';t.resolution={kind:'no_purchase',evidence,at:this.now};t.evidence=evidence;
      return {task:this.put(t),independentNeeds:this.records.filter(r=>r.kind==='need'&&['needed','ordered'].includes(r.status)),remainingReturns:this.context('threads',t.id)};
    }else if(name==='record_partial_stock_update'){
      if(this.actor!=='cook')throw new Error('cook_stock_report_required');
      if(a.extras.some((extra:AgentItem)=>(t.items as AgentItem[]||[]).some(item=>norm(item.name)===norm(extra.name))))throw new Error('checklist_item_is_not_extra_need');
      if(a.extrasAnswer==='none'&&a.extras.length||a.extrasAnswer==='reported'&&!a.extras.length)throw new Error('extra_need_answer_mismatch');
      const today=localDate(this.now,household(this.roles.store.events,this.before.householdId)?.rules.timezone||'UTC');
      const candidates=this.records.filter(r=>r.kind==='thread'&&r.taskId===t.id&&r.purpose==='stock_check'&&r.requesterRole==='owner'&&r.responderRole==='cook'&&r.expectsResponse&&
        !['resolved','cancelled','expired'].includes(threadProgress(r,this.records,this.roles.store.events,today,{owner:this.roles.active('owner',this.before.householdId)?.bindingKey,cook:this.roles.active('cook',this.before.householdId)?.bindingKey}).phase));
      if(!a.threadId&&candidates.length>1)throw new Error('multiple_stock_threads_choose_exact_reference');
      const thread=a.threadId?this.thread(a.threadId):candidates[0];
      if(thread&&(thread.taskId!==t.id||thread.requesterRole!=='owner'||thread.responderRole!=='cook'||thread.purpose!=='stock_check'))throw new Error('thread_task_mismatch');
      const completeBefore=t.stockComplete===true;
      this.apply('report_stock',{taskId:t.id,items:a.stock,checkComplete:completeBefore,evidence});
      for(const extra of a.extras)this.apply('record_need',{id:null,name:extra.name,quantity:extra.quantity,status:'needed',evidence:extra.evidence});
      if(a.extras.length||a.extrasAnswer!=='unanswered')this.apply('record_additional_purchases',{taskId:t.id,status:a.extras.length?'reported':a.extrasAnswer,evidence});
      if(thread)this.apply('record_thread_response',{threadId:thread.id,relation:completeBefore?'complete':'partial',summary:a.summary,evidence});
      const owner=this.roles.active('owner',this.before.householdId);let ownerMessageId:string|null=null;
      if(owner&&this.roles.window(owner).open){const m=this.draft('owner',a.ownerMessage,t.id,[],'notification',{replyTo:thread?.id||null,request:null});ownerMessageId=m.id;}
      if(a.cookQuestion){const m=this.draft('cook',a.cookQuestion,t.id);if(thread&&!completeBefore)this.put({...m,contextThreadId:thread.id});}
      return {task:this.find(t.id,'task'),thread:thread?this.find(thread.id,'thread'):null,ownerMessageId,ownerDeliveryBlocked:!ownerMessageId,stockComplete:this.find(t.id,'task').stockComplete,needs:this.records.filter(r=>r.kind==='need'&&a.extras.some((e:AgentItem)=>norm(e.name)===norm(String(r.name))))};
    }else if(name==='set_owner_plan_status'){
      this.owner();this.evidence(a.evidence,true);t.ownerPlanning={status:a.status,summary:this.text(a.summary),evidence,at:this.now};t.waitingOn=a.status==='clarifying'?'owner':t.waitingOn;t.evidence=evidence;
    }else if(name==='record_owner_stock_decision'){
      this.owner();this.evidence(a.evidence,true);if(!t.ingredientsConfirmed)throw new Error('confirm_amended_ingredients_before_stock_decision');
      const priorDecision=ownerStockDecision(t),laterCookReport=priorDecision&&(t.stock as any[]||[]).some(r=>r.ownerDecisionSource===priorDecision.sourceKey&&!!priorDecision.sourceKey);
      if(priorDecision?.decision===a.decision&&!laterCookReport){
        if(a.decision!=='request_cook_check'&&!(t.shopping as unknown[]||[]).length)return this.apply('prepare_shopping',{taskId:t.id,ownerAcceptsCurrentStock:true,evidence});
        return {task:t,purchaseView:purchaseView(t),alreadyRecorded:true};
      }
      t.ownerStockDecision={decision:a.decision,planHash:ownerPlanHash(t),summary:this.text(a.summary),reportedBy:'owner',sourceKey:this.current.key,evidence,at:this.now};
      t.additionalPurchasesCheck={status:a.decision==='request_cook_check'?'enabled':'waived_by_owner',at:this.now,evidence};t.evidence=evidence;this.put(t);
      if(a.decision!=='request_cook_check'){
        if(a.decision==='all_available')for(const need of this.records.filter(r=>r.kind==='need'&&['needed','ordered'].includes(r.status)&&
          (t.items as AgentItem[]).some(i=>norm(i.name)===norm(String(r.name)))))
          this.put({...need,status:'available',availabilityConfirmation:{reportedBy:'owner',taskId:t.id,at:this.now,evidence},evidence});
        const affected=[t.id,t.parentTaskId].filter(Boolean),cancelledThreadIds:string[]=[];
        for(const thread of this.records.filter(r=>r.kind==='thread'&&r.status==='active'&&affected.includes(r.taskId)&&r.requesterRole==='owner'&&r.purpose==='stock_check')){
          const progress=threadProgress(thread,this.records,this.roles.store.events,localDate(this.now,household(this.roles.store.events,this.before.householdId)?.rules.timezone||'UTC'),{owner:this.roles.active('owner',this.before.householdId)?.bindingKey,cook:this.roles.active('cook',this.before.householdId)?.bindingKey});
          if(!['resolved','cancelled','expired'].includes(progress.phase)){this.put({...thread,status:'cancelled',cancellationReason:'owner_waived_verification_interaction',evidence});cancelledThreadIds.push(thread.id);}
        }
        for(const question of this.records.filter(r=>r.kind==='question'&&r.status==='open'&&r.topic==='stock'&&affected.includes(r.targetId)))this.put({...question,status:'cancelled',reason:'owner_waived_stock_check',evidence});
        return {...this.apply('prepare_shopping',{taskId:t.id,ownerAcceptsCurrentStock:true,evidence}),cancelledThreadIds,cookVerificationRequired:false,optionalExtrasQuestionWaived:true};
      }
      t.stockComplete=false;t.waitingOn='cook';
    }else if(name==='schedule_followup'){
      this.owner();this.evidence(a.evidence,true);if(a.delayMinutes<1||a.delayMinutes>10080)throw new Error('followup_time_out_of_range');
      return {reminder:this.put({id:id('reminder'),kind:'reminder',version:1,status:'scheduled',taskId:t.id,recipientRole:a.recipientRole,
        dueAt:new Date(Date.parse(this.now)+a.delayMinutes*60000).toISOString(),purpose:this.text(a.purpose),sourceKey:this.current.key,evidence})};
    }else if(name==='update_task'){
      if(a.mealIds!==null){this.owner();const ids=this.meals(a.mealIds);
        if(this.requiredSelection?.taskId===t.id&&!ids.includes(this.requiredSelection.mealId))throw new Error('selection_must_match_verified_button');
        if(ids.some(mid=>!(t.categories as string[]).includes(String(this.find(mid,'meal').category))))throw new Error('meal_category_does_not_match_task');
        if(JSON.stringify(ids)!==JSON.stringify(t.mealIds)&&(t.orderedItems as string[]||[]).length)throw new Error('ordered_meal_changes_need_a_separate_followup');
        if(JSON.stringify(ids)!==JSON.stringify(t.mealIds)){t.items=[];t.ingredientsConfirmed=false;t.stock=[];t.shopping=[];t.orderedItems=[];}t.mealIds=ids;}
      if(a.status==='cancelled')this.owner();t.status=a.status;t.waitingOn=a.waitingOn;t.note=this.text(a.note);t.evidence=evidence;
    }else if(name==='change_task_date'){this.owner();this.evidence(a.evidence,true);if((t.orderedItems as string[]||[]).length)throw new Error('ordered_meal_changes_need_a_separate_followup');
      t.date=this.date(a.date);t.evidence=evidence;t.stock=[];t.stockComplete=false;t.shopping=[];t.note='';
    }else if(name==='set_task_ingredients'){
      this.owner();this.evidence(a.evidence,true);if((t.orderedItems as string[] || []).length)throw new Error('ordered_list_requires_followup_task');
      const incoming=this.items(a.items),items=structuredClone(t.items as AgentItem[]);
      if(a.confirmed&&incoming.length&&incoming.every(i=>i.evidence.every(e=>!this.currentSourceKeys.has(e.messageKey)))&&!this.before.records.some(r=>r.kind==='task'&&r.id===t.id))throw new Error('historical_items_require_recipe_proposal_and_current_confirmation');
      if(a.mode==='remove')t.items=items.filter(i=>!incoming.some(x=>norm(x.name)===norm(i.name)));
      else if(a.mode==='replace')t.items=incoming;
      else if(a.mode==='append'){for(const item of incoming){const n=items.findIndex(i=>norm(i.name)===norm(item.name));if(n>=0)items[n]=item;else items.push(item);}t.items=items;}
      else if(a.mode!=='confirm')throw new Error('unknown_ingredient_operation');
      if((t.items as AgentItem[]).length>40)throw new Error('ingredient_list_too_long');
      if(a.confirmed&&!(t.items as AgentItem[]).length)throw new Error('cannot_confirm_empty_ingredients');
      t.ingredientsConfirmed=a.confirmed;t.shopping=[];t.stock=[];t.stockComplete=false;t.evidence=evidence;t.waitingOn=a.confirmed?'cook':'owner';t.note='';
      if(a.catalogAction==='save_usual'){
        if(!a.confirmed)throw new Error('only_completed_ingredients_can_be_usual');const mealIds=t.mealIds as string[];if(!mealIds.length)throw new Error('select_meals_before_usual_recipe');
        const recipe=this.records.find(r=>r.kind==='recipe'&&[...r.mealIds as string[]].sort().join('|')===[...mealIds].sort().join('|'));
        this.put({...recipe,id:recipe?.id||id('recipe'),kind:'recipe',version:1,status:'active',mealIds,items:structuredClone(t.items),confirmed:true,
          meaning:'Previously completed owner ingredient baseline, offered for future confirmation; not automatic permission to use it.',evidence});
      }
    }else if(name==='use_usual_ingredients'){
      const recipe=this.find(a.recipeId,'recipe');if(recipe.status!=='active'||recipe.confirmed!==true||recipe.version!==a.version)throw new Error('recipe_changed_retrieve_current');
      if(recipe.taskId&&recipe.taskId!==t.id||recipe.validUntil&&String(recipe.validUntil)<=this.now)throw Error('recipe_authority_outside_scope');
      if(recipe.attribution==='cook_supplied'){
        const ref=recipe.permissionRef as {id:string;version:number}|null,grant=ref?this.records.find(r=>r.kind==='delegation'&&r.id===ref.id&&r.version===ref.version&&r.status==='active'):undefined;
        if(!grant||grant.ownerBinding!==this.roles.active('owner',this.before.householdId)?.bindingKey||grant.beneficiaryBinding!==this.roles.active('cook',this.before.householdId)?.bindingKey||grant.taskId&&grant.taskId!==t.id||grant.validUntil&&String(grant.validUntil)<=this.now)throw Error('cook_ingredient_authority_requires_confirmation');
      }
      const permission=this.catalogPermission('reuse_recipe',t.mealIds as string[],t.id,recipe);
      if(!permission)this.owner();
      if([...(t.mealIds as string[])].sort().join('|')!==[...(recipe.mealIds as string[])].sort().join('|'))throw new Error('recipe_combination_does_not_match');
      if((t.orderedItems as string[] || []).length)throw new Error('ordered_list_requires_followup_task');
      t.items=structuredClone(recipe.items);t.recipeRef={id:recipe.id,version:recipe.version};t.ingredientsConfirmed=!!permission||a.confirmed;t.reusePermission=permission?{id:permission.id,version:permission.version}:null;t.evidence=evidence;t.waitingOn=t.ingredientsConfirmed?'cook':'owner';t.shopping=[];t.note='';
    }else if(name==='record_additional_purchases'){
      if(this.actor!=='cook')throw new Error('cook_purchase_answer_required');
      t.additionalPurchases={status:a.status,recordedAt:this.now,evidence};
    }else if(name==='report_stock'){
      if(this.actor!=='cook')throw new Error('cook_stock_report_required');if(!t.ingredientsConfirmed)throw new Error('owner_ingredients_not_confirmed');
      if((t.orderedItems as string[]||[]).length)throw new Error('order_already_reported_use_receipt_or_followup_not_rewrite');
      const stock=structuredClone(t.stock as any[] || []);
      for(const r of a.items){const reportEvidence=this.evidence(r.evidence);const item=(t.items as AgentItem[]).find(i=>norm(i.name)===norm(r.name));if(!item)throw new Error('unknown_checklist_item_use_record_need_for_extras');
        if(r.quantity&&!r.evidence.some((e:Evidence)=>e.quote.includes(r.quantity)))throw new Error('quantity_not_in_original_source');
        const state=r.quantity&&item.quantity&&quantityKey(r.quantity)!==quantityKey(item.quantity)?'uncertain':r.state;
        const entry={...r,evidence:reportEvidence,name:item.name,state,reportedAt:this.now,ownerDecisionSource:ownerStockDecision(t)?.sourceKey};const n=stock.findIndex(i=>norm(i.name)===norm(item.name));if(n>=0)stock[n]=entry;else stock.push(entry);}
      t.stock=stock;t.stockComplete=a.checkComplete;t.shopping=[];t.evidence=evidence;t.note='';
    }else if(name==='prepare_shopping'){
      if(!t.ingredientsConfirmed)throw new Error('owner_ingredients_not_confirmed');const decision=ownerStockDecision(t);
      if(!t.stockComplete && !(this.actor==='owner'&&a.ownerAcceptsCurrentStock)&&(!decision||decision.decision==='request_cook_check'))throw new Error('stock_check_not_complete_get_cook_completion_or_owner_direction');
      const shopping=(t.items as AgentItem[]).map(i=>{const observed=(t.stock as any[] || []).find(r=>norm(r.name)===norm(i.name));
        const prior=(t.priorPurchases as any[]||[]).find(r=>norm(r.name)===norm(i.name)&&['ordered','available'].includes(r.state));
        const compatible=prior&&(!prior.quantity||!i.quantity||quantityKey(prior.quantity)===quantityKey(i.quantity));
        const newerCook=observed&&decision?.sourceKey&&observed.ownerDecisionSource===decision.sourceKey;
         return {...i,state:newerCook?observed.state:decision?.decision==='all_available'?'available':observed?.state || (compatible?prior.state:prior?'uncertain':household(this.roles.store.events,this.before.householdId)?.rules.inventoryBaselineMode==='unconfirmed'?'uncertain':'needed'),needId:null as string|null,
          ...(newerCook?{availabilitySource:'cook_after_owner'}:decision?.decision==='all_available'?{availabilitySource:'owner',ownerDecisionAt:decision.at}:compatible?{carriedFromTask:t.parentTaskId}: {})};});
      for(const need of this.records.filter(r=>r.kind==='need'&&['needed','ordered'].includes(r.status)&&(!r.taskId||r.taskId===t.id))){
        const existing=shopping.find(i=>norm(i.name)===norm(String(need.name)));
        if(existing){existing.needId=need.id;if(existing.state==='available'||existing.quantity&&need.quantity&&quantityKey(existing.quantity)!==quantityKey(String(need.quantity)))existing.state='uncertain';else existing.state=need.status;}
        else shopping.push({name:String(need.name),quantity:String(need.quantity||''),evidence:need.evidence,state:need.status,needId:need.id});}
      for(const item of shopping)if((t.orderedItems as string[]||[]).includes(norm(item.name)))item.state='ordered';
      t.shopping=shopping;t.status='ready';t.waitingOn=shopping.some(i=>['needed','uncertain'].includes(i.state))?'owner':'none';t.evidence=evidence;t.note='';
    }else if(name==='record_order'){
      this.owner();this.evidence(a.evidence,true);const shopping=t.shopping as any[] || [];if(!shopping.length)throw new Error('shopping_proposal_required');
      const eligible=shopping.filter(i=>i.state==='needed');if(a.all&&shopping.some(i=>i.state==='uncertain'))throw new Error('resolve_uncertain_items_before_confirming_whole_order');
      const names=a.all?eligible.map(i=>i.name):a.itemNames;if(!Array.isArray(names)||!names.length)throw new Error('ordered_items_required');
      if(names.some(n=>!eligible.some(i=>norm(i.name)===norm(n))))throw new Error('ordered_item_not_in_proposal');
      const ordered=[...new Set([...(t.orderedItems as string[] || []),...names.map(norm)])];t.orderedItems=ordered;t.orderEvidence=evidence;
      t.orderReports=[...(t.orderReports as unknown[]||[]),{reportedAt:this.now,items:eligible.filter(i=>names.some(n=>norm(n)===norm(i.name))).map(i=>({name:i.name,quantity:i.quantity,needId:i.needId})),evidence}];
      for(const i of eligible.filter(i=>ordered.includes(norm(i.name)))){i.state='ordered';if(i.needId){const need=this.find(i.needId,'need');this.put({...need,status:'ordered',evidence});}}
      t.shopping=shopping;t.status=shopping.every(i=>['available','ordered'].includes(i.state))?'completed':'waiting';t.waitingOn=t.status==='completed'?'none':'owner';t.evidence=evidence;t.note='';
    }else throw new Error('unknown_tool');
    const topic=name==='set_task_ingredients'&&a.confirmed?'ingredients':name==='report_stock'&&a.checkComplete?'stock':name==='record_order'&&t.status==='completed'?'order':null;
    if(topic)for(const q of this.records.filter(r=>r.kind==='question'&&r.status==='open'&&r.targetId===t.id&&r.topic===topic))this.put({...q,status:'answered',evidence});
    if(name==='set_task_ingredients'&&a.confirmed&&ownerStockDecision(t)&&ownerStockDecision(t).decision!=='request_cook_check'){
      this.put(t);return this.apply('prepare_shopping',{taskId:t.id,ownerAcceptsCurrentStock:true,evidence});
    }
    return {task:this.put(t),...['prepare_shopping','record_order'].includes(name)?{purchaseView:purchaseView(t)}:{}};
  }
  draft(role:'owner'|'cook',text:string,taskId:string|null,buttons:any[]=[],purpose='reply',coordination?:MessageCoordination):MessageDraft{
    if(!['owner','cook'].includes(role))throw new Error('invalid_recipient');const binding=this.roles.active(role,this.before.householdId);if(!binding)throw new Error('recipient_unavailable');
    if(!this.roles.window(binding).open)throw new Error('recipient_window_closed_ask_them_to_message_pimi');
    const preferences=this.preferences(role,taskId);
    const directReply=role===this.actor&&!this.current.wake;
    if(preferences.contact==='no_followup'&&!directReply)throw Error('recipient_no_followup_preserve_waiting_answer');
    let body=this.text(text,role==='cook'?2800:3800);if(/[\u0900-\u097f]/.test(body))throw new Error('written_output_must_use_latin_script');
    if(taskId)this.find(taskId,'task');
    if(role==='cook'&&taskId&&this.find(taskId,'task').activeAmendmentId&&purpose!=='urgent_correction')throw new Error('use_current_amendment_for_cook_instruction');
    if(role==='cook'&&taskId&&(this.find(taskId,'task').ownerPlanning as any)?.status==='clarifying'&&!['urgent_correction','reply'].includes(purpose))throw new Error('settle_owner_plan_before_cook_instruction');
    if(purpose==='stock_check'&&(!taskId||!this.task(taskId).ingredientsConfirmed))throw new Error('ask_owner_for_ingredients_before_cook_stock_check');
    if(purpose==='stock_check'&&taskId&&ownerStockDecision(this.find(taskId,'task'))?.decision!=='request_cook_check'&&ownerStockDecision(this.find(taskId,'task')))throw new Error('owner_waived_stock_check');
    if(purpose==='stock_check'&&!(this.find(taskId!,'task').mealIds as string[]||[]).length)throw new Error('selected_meals_required_for_handoff');
    if(purpose==='shopping'&&(!taskId||!(this.task(taskId).shopping as unknown[])?.length))throw new Error('prepare_shopping_before_sharing_list');
    let orderFingerprint:string|undefined;
    if(purpose==='order_update'){
      if(role!=='cook'||!taskId)throw new Error('cook_order_update_requires_task');
      const task=this.find(taskId,'task');if(!(task.orderedItems as string[]||[]).length)throw new Error('owner_order_report_required');
      orderFingerprint=agentHash({taskId,date:task.date,meals:task.mealIds,orderedItems:[...(task.orderedItems as string[])].sort()});
      const previous=this.records.find((r):r is MessageDraft=>r.kind==='message'&&r.recipientRole==='cook'&&r.binding===binding.bindingKey&&r.orderFingerprint===orderFingerprint);
      if(previous){const delivery=this.roles.store.events.find(e=>e.kind==='coordination_delivery'&&e.key===previous.id);
        if(!delivery||!['blocked','incomplete'].includes(String(delivery.status)))return {...previous,alreadyRepresented:true,existingDelivery:delivery?.status||'not_sent'} as MessageDraft;
        const attempted=this.roles.store.events.some(e=>e.kind==='coordination_send_attempt'&&e.key===`${previous.id}:text`);
        if(attempted)return {...previous,alreadyRepresented:true,existingDelivery:delivery.status} as MessageDraft;
      }
    }
    const beforeDraft=structuredClone(this.changesArray);
    if(!Array.isArray(buttons)||buttons.length>3||buttons.length&&body.length>1024)throw new Error('invalid_button_count_or_body');
    const categories=[...new Set(buttons.filter(b=>b.action==='select_meal').map(b=>String(this.find(b.value,'meal').category)))];
    for(const previous of this.changesArray.filter(r=>r.kind==='message'&&r.recipientRole===role&&(purpose==='reply'||r.taskId===taskId)&&
      (r.purpose===purpose||role==='cook'&&this.actor==='owner'&&!!taskId&&purpose!=='reply'&&r.purpose!=='reply'))){
      const old=(previous.menuCategories as string[] || []);
      if(!categories.length||!old.length||categories.some(c=>old.includes(c))){this.changes.delete(previous.id);this.working.records=this.records.filter(r=>r.id!==previous.id);}
    }
    this.removeOrphanStagedThreads();
    if(this.changesArray.filter(r=>r.kind==='message').length>=4)throw new Error('too_many_messages_for_one_turn');
    const options=buttons.map(b=>{if(role!=='owner')throw new Error('choices_for_owner_only');const target=this.find(b.targetId);if(b.action==='select_meal')this.find(b.value,'meal');
      const full=this.text(b.title,150);let title=full;
      if([...full].length>20){const prefix=[...full].slice(0,18).join('');title=prefix.slice(0,prefix.lastIndexOf(' ')>5?prefix.lastIndexOf(' '):prefix.length)+'…';}
      if(b.action==='select_meal'){const name=String(this.find(b.value,'meal').name);if(!norm(body).includes(norm(name)))body+=`\n${title}: ${name}`;}
      return {id:randomUUID(),title,value:b.value,action:b.action,taskId:target.kind==='task'?target.id:null,targetId:target.id,
        version:target.version,fingerprint:buttonFingerprint(target,b.action,b.value,this.records)};});
    if(options.length&&body.length>1024)throw new Error('shorten_message_body_to_fit_full_choice_names');
    const draft:MessageDraft={id:id('message'),kind:'message',version:1,status:'queued',evidence:[],recipientRole:role,text:body,taskId,binding:binding.bindingKey,
      buttons:options,sourceKey:this.current.key!,purpose,menuCategories:categories,speakerRelation:role===this.actor?'current_speaker':'other_participant',
      media:preferences.media,preferenceSnapshot:preferences,directReply,intentPolicy,
      ...(orderFingerprint?{orderFingerprint}:{}),renderDate:localDate(this.now,household(this.roles.store.events,this.before.householdId)?.rules.timezone||'UTC')};
    if(coordination){
      const links:ThreadLink[]=[];
      if(role!==this.actor&&['meal_choices','stock_check'].includes(purpose)&&!coordination.request)throw new Error('request_thread_required_for_delegation');
      if(coordination.replyTo){const thread=this.thread(coordination.replyTo),answer=(thread.answers as ThreadAnswer[]||[]).at(-1);
        if(role!==thread.requesterRole||!answer)throw new Error('thread_return_requires_recorded_answer');
        if((thread.cookDeferral as any)?.status==='deferred'&&(thread.cookDeferral as any)?.answerVersion===answer.version)throw new Error('release_cook_deferral_before_message');
        const old=linkedMessages(this.records,thread.id,'answer',answer.version).find(m=>{const p=messageProgress(m,this.roles.store.events);return p.attempted||!['blocked','incomplete'].includes(String(p.status));});
        if(old&&!coordination.request){
          if(this.changes.has(old.id)&&!this.before.records.some(r=>r.id===old.id))return this.put({...old,text:body}) as MessageDraft;
          return {...old,alreadyRepresented:true} as MessageDraft;
        }
        if(!old)links.push({threadId:thread.id,kind:'answer',answerVersion:answer.version});
      }
      if(coordination.request){
        if(role===this.actor)throw new Error('delegation_requires_other_participant');
        const request=coordination.request,goal=this.text(request.goal,2000);if(request.expiresOn)this.date(request.expiresOn);
        const prior=request.threadId?this.thread(request.threadId):this.records.find(r=>r.kind==='thread'&&r.status==='active'&&r.taskId===taskId&&r.responderRole===role&&r.requesterRole===this.actor&&r.purpose===purpose&&
          (r.sourceKey===this.current.key||!!taskId&&['meal_choices','stock_check'].includes(purpose))&&!(r.answers as ThreadAnswer[]||[]).some(a=>a.complete));
        if(prior&&(prior.requesterRole!==this.actor||prior.responderRole!==role))throw new Error('thread_request_parties_mismatch');
        if(prior&&(prior.answers as ThreadAnswer[]||[]).at(-1)?.complete)throw new Error('thread_already_answered_start_new_request');
        if(prior?.expiresOn&&request.expiresOn&&prior.expiresOn!==request.expiresOn)throw new Error('changed_request_scope_needs_new_thread');
        const sources=this.sources.filter(s=>this.currentSourceKeys.has(s.key));
        const thread=this.put({...prior,id:prior?.id||id('thread'),kind:'thread',version:1,status:'active',policy:threadPolicy,taskId,purpose,goal:prior?.goal||goal,
          requestGoals:[...new Set([...(prior?.requestGoals as string[]||[]),goal])],requesterRole:this.actor,responderRole:role,
          requesterBinding:this.current.participantBinding,responderBinding:binding.bindingKey,expectsResponse:true,createdAt:prior?.createdAt||this.now,
          expiresOn:prior?.expiresOn||request.expiresOn,answers:prior?.answers||[],assessments:prior?.assessments||[],sourceKey:prior?.sourceKey||this.current.key,
          evidence:sources.map(s=>({messageKey:s.key,quote:s.text}))});links.push({threadId:thread.id,kind:'question',answerVersion:0});
      }else if(!coordination.replyTo&&role!==this.actor){
        const thread=this.put({id:id('thread'),kind:'thread',version:1,status:'active',policy:threadPolicy,taskId,purpose,goal:purpose,requesterRole:this.actor,responderRole:role,
          requesterBinding:this.current.participantBinding,responderBinding:binding.bindingKey,expectsResponse:false,createdAt:this.now,expiresOn:null,answers:[],assessments:[],sourceKey:this.current.key,evidence:[]});
        links.push({threadId:thread.id,kind:'notice',answerVersion:0});
      }
      draft.threadLinks=links;draft.threadPolicy=threadPolicy;
    }
    draft.intentKey=communicationIntent(draft,this.records,this.before.householdId,String(this.current.key),(this.current.wake as any)?.threadId);
    const existing=this.before.records.find((r):r is MessageDraft=>r.kind==='message'&&(r.intentKey===draft.intentKey||!r.intentKey&&r.binding===draft.binding&&r.purpose===draft.purpose&&
      (purpose==='reply'?r.sourceKey===draft.sourceKey:communicationIntent(r as MessageDraft,this.records,this.before.householdId,String(r.sourceKey))===draft.intentKey)));
    if(existing){this.restore(beforeDraft);return {...existing,alreadyRepresented:true,existingDelivery:this.roles.store.events.find(e=>e.kind==='coordination_delivery'&&e.key===existing.id)?.status||'queued'};}
    return this.put(draft) as MessageDraft;
  }
}
