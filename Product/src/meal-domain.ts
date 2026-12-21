import {createHash,randomUUID} from 'node:crypto';
import type {EventStore} from './store.ts';
import type {JournalEvent} from './journal.ts';
import type {ParticipantRole,ParticipantRoles} from './participants.ts';
import {localDate} from './households.ts';
import {indexedEvents} from './event-index.ts';
import {isCoordinationReceipt} from './meal-coordination.ts';
import type {CoordinationReceipt} from './meal-coordination.ts';
import {isMealSession,sessionRecipeReferences} from './meal-sessions.ts';
import {deferredTurns,validDeferred} from './household-continuation.ts';
import type {TurnExtension} from './household-continuation.ts';

export const mealPolicy='meal-outcome-v1';
export const mealStateMeaning={
  cooking:{unknown:'No cooking progress has been reported.',preparing:'A person reported that cooking/preparation has started and is in progress; it is not complete.',ready:'A person reported that the meal is cooked/ready.',issue:'There is a reported preparation problem or conflicting change.'},
  readiness:'Ingredient availability for this meal, not whether the cooked meal is ready.',
  procurement:'Purchasing/delivery progress, separate from ingredient availability and cooking.',
  requirementChanges:'Changing meal requirements invalidates their old ingredient check: readiness becomes unknown, shortages clear and stockAt clears. Derived needed/not_needed procurement becomes unknown; actual ordered/arrived history is preserved. These are conservative invalidations, not reports of new availability or purchase events. Unchanged requirements do not invalidate a check.',
  neededFalse:'The meal is skipped/cancelled in the plan; this does not prove that a cook has physically stopped.',
};
export const textLanguages=['en','hinglish','hi','kn','ta'] as const;
export type TextLanguage=typeof textLanguages[number];
export type Base={id:string;kind:string;version:number;source:string;updatedAt:string};
export type Member=Base & {kind:'member';binding:string;role:ParticipantRole;textLanguage:TextLanguage|null;audioLanguage:string|null;configuredBy:string;confirmed:boolean};
export type Profile=Base & {kind:'profile';primaryOwner?:string;cookBinding?:string|null;timezone:string;timezoneConfirmed:boolean;householdSize:number|null;occasions:{name:string;time:string;days:number[];leadMinutes:number}[];proactive:boolean;stockChecker:ParticipantRole|null;checkerByOccasion?:Record<string,ParticipantRole|null>;quietHours?:{start:string;end:string}|null;followupMinutes?:number|null;maxFollowups?:number;learning:boolean;communicationConfirmed:boolean};
export type Ingredient={name:string;quantity:string};
export type Dish=Base & {kind:'dish';name:string;aliases:string[];occasions:string[];ingredients:Ingredient[];method:string;references:string[];yield:number|null;status:'draft'|'active'|'retired';complete:boolean;durable?:boolean;sessionId?:string;variantOf?:string;recipeNumber?:number};
export type Meal=Base & {kind:'meal';date:string;occasion:string;servingSlot?:string;headcount:number|null;dishIds:string[];requirements:Ingredient[];ingredientsComplete?:boolean;ingredientConfirmationSource?:string;decidedBy:string|null;needed:boolean;readiness:'unknown'|'checking'|'missing'|'ready';shortages:string[];procurement:'unknown'|'not_needed'|'needed'|'ordered'|'arrived';cooking:'unknown'|'preparing'|'ready'|'issue';satisfaction:string|null;stockChecker:ParticipantRole|null;stockCheckerBasis?:'unknown'|'household'|'meal'|'learned';stockAt:string|null;nextActor:ParticipantRole|null;question:string|null;wakeAt:string|null;wakeSource:string|null;preparationGroup:string|null;initiatedBy?:ParticipantRole|'schedule';initiatedSource?:string;orderReportedAt?:string;orderSource?:string;cookAvailability?:'expected'|'arrived'|'unavailable';cookTime?:string|null;attendanceSource?:string;attendanceBinding?:string|null};
export type Memory=Base & {kind:'memory';topic:string;value:string;category:'preference'|'routine'|'lesson'|'knowledge';audience:'self'|'shared';binding:string;basis:'explicit'|'inferred';mealId:string|null;expiresOn:string|null;status:'active'|'forgotten';support:string[];cookBinding?:string|null};
export type Opportunity=Base & {kind:'opportunity';episode:string;context:string;checker:ParticipantRole;cookBinding:string;completed:boolean;isTest:boolean};
export type Choice={id:string;label:string;value:string;dishId?:string};
export type SourceJob=Base & {kind:'source_job';binding:string;role:ParticipantRole;requestSource:string;requestText:string;operation:'inspect'|'search'|'video'|'image';input:string;contextHash:string;status:'queued'|'completed'|'failed'|'superseded';result:unknown};
export type Outgoing=Base & {kind:'outgoing';binding:string;role:ParticipantRole;mealId:string|null;mealVersion:number|null;mealVersions?:{id:string;version:number}[];topic:string;text:string;speech:string;speechFallback?:string;sharedSummary?:string;choices:Choice[];reaction:string|null;replyTo:string|null;intent:string;preferenceVersion:number;scheduled?:boolean;routineKey?:string;routineContext?:string;renderDate?:string;contactClaims?:ParticipantRole[];afterContact?:string[];choicesOnFailure?:boolean;clarification?:{kind:'meal_date'|'pantry_scope';mealId:string;requestSource:string};setup?:{target:string;field:'text'|'audio'|'confirm';targetVersion:number};dishVersions?:{id:string;version:number;status?:'active'|'draft'}[]};
export type RecipeChoice={dishId:string;mode:'stored'|'new'|'owner'|'cook'|'search';recipeId:string|null;recipeHash:string|null;source:string;binding:string};
// Owner-led recipe flow (12 November 2026): who provides the recipe, the steps/ingredients
// collected, the owner's availability answer and when the cook was notified.
export type RecipeFlow={source:'cook'|'owner'|'library'|null;steps:string|null;ingredients:string|null;options:string[];recipe:string|null;stock:'ready'|'missing'|null;sentAt:string|null;notFound:boolean;
  // Typed steps/ingredients waiting for the owner's "Use these"; the cook message last sent.
  draft?:{text:string;source:string}|null;cookMessageId?:string|null};
export type MealFlowControl={step:'menu'|'ingredients'|'availability'|'procurement'|'recipe';mode:'pause'|'revisit';resumeWhen:'owner_request'|'step_complete'|'order_reported'|'stock_checked'|'ingredients_available';note:string;source:string;binding:string};
export type MealSession=Base & {kind:'session';date:string;occasion:string;status:'open'|'handed_off'|'closed';ownerBinding:string;cookBinding:string|null;mealIds:string[];sources:string[];permissions:{action:string;source:string;binding:string;mealId:string|null}[];recipeKnown:boolean|null;recipeKnowledgeSource?:string;recipeKnowledgeBinding?:string;recipeFinalized:boolean;methodFinalized:boolean;memoryChecked?:boolean;recipeChoices?:RecipeChoice[];flowControls?:MealFlowControl[];recipeFlow?:RecipeFlow};
export type PlanningDraft=Base & {kind:'planning_draft';binding:string;role:ParticipantRole;day:string;sources:string[];status:'active'|'closed'};
export type CookQuestion=Base & {kind:'question';requesterRole?:ParticipantRole;requestSource:string;requesterBinding:string;respondentBinding:string;taskId:string|null;mealId:string|null;text:string;outgoingId:string;purpose?:'menu'|'recipe'|'coordination';status:'waiting'|'answered';answerSource:string|null;returnId:string|null};
export type RecordValue=Member|Profile|Dish|Meal|Memory|Opportunity|Outgoing|SourceJob|MealSession|PlanningDraft|CookQuestion;
export type MealState={home:string;revision:number;records:Record<string,RecordValue>};
export type Observation={type:string;[key:string]:unknown};
export type Source={key:string;role:ParticipantRole;binding:string;text:string;at:string;isTest:boolean;attachmentRefs?:string[]};
export const fingerprint=(value:unknown)=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const unknownMethods=new Set(['','unknown','method not yet provided','method not provided','method not provided.']);
export const hasRecipeMethod=(dish:Dish)=>typeof dish.method==='string'&&!unknownMethods.has(dish.method.trim().toLowerCase());
export const recipeFingerprint=(dish:Pick<Dish,'name'|'ingredients'|'method'|'references'|'yield'>)=>fingerprint([dish.name,dish.ingredients,dish.method,dish.references,dish.yield]);
export const chosenRecipe=(task:MealSession,dish:Dish)=>task.recipeChoices?.find(c=>c.dishId===dish.id&&c.recipeId===dish.id&&c.recipeHash===recipeFingerprint(dish)&&dish.status==='active'&&hasRecipeMethod(dish));
export function requiredShortages(requirements:Ingredient[],values:string[]):string[]|undefined{
  if(!requirements.length)return values;
  const normalize=(value:string)=>value.trim().toLowerCase(),matched:string[]=[];
  for(const value of values){const item=requirements.find(r=>normalize(value)===normalize(r.name)||r.quantity&&normalize(value)===normalize(`${r.name} (${r.quantity})`));if(!item)return undefined;matched.push(item.name);}
  return [...new Set(matched)];
}
// Ingredient identity references only: do not infer scaled/combined quantities.
export function mealIngredientReferences(state:MealState,meal:Meal):Ingredient[]{
  if(meal.requirements.length)return meal.requirements;
  const dishes=meal.dishIds.map(id=>state.records[id]);
  if(!dishes.length||dishes.some(d=>d?.kind!=='dish'||!d.complete))return [];
  return dishes.flatMap(d=>(d as Dish).ingredients);
}
// Recover the context of structured model-authored date choices, including
// already-saved questions. Never infer intent by searching private message text.
export function mealClarification(state:MealState,message:Outgoing):Outgoing['clarification']{
  if(message.clarification)return message.clarification;
  if(message.topic!=='question'||message.mealId||!message.renderDate)return;
  const dates=message.choices.flatMap(c=>{const match=/^(?:meal:)?(\d{4}-\d{2}-\d{2}):([^:]{1,40})$/.exec(c.value);if(!match)return [];try{return [{date:date(match[1]),occasion:match[2].toLowerCase(),dishId:c.dishId}];}catch{return [];}});
  if(!dates.some(d=>d.date>=message.renderDate!))return;
  const dishIds=[...new Set(dates.map(d=>d.dishId).filter((id):id is string=>!!id))];
  if(dishIds.length!==1)return;
  const related=recordsOf(state,'meal').filter(m=>m.date<message.renderDate!&&m.dishIds.includes(dishIds[0])&&dates.some(d=>d.occasion===m.occasion.toLowerCase()));
  const exact=related.filter(m=>dates.some(d=>d.date===m.date&&d.occasion===m.occasion.toLowerCase()));
  const meal=exact.length===1?exact[0]:related.length===1?related[0]:undefined;
  if(meal)return {kind:'meal_date',mealId:meal.id,requestSource:message.source};
}
const projections=new WeakMap<object,Map<string,{offset:number;state:MealState}>>();
export function stateOf(store:EventStore,home:string):MealState{
  const index=indexedEvents(store.events),commits=index.ofKind('meal_commit');let homes=projections.get(index);if(!homes)projections.set(index,homes=new Map());
  let entry=homes.get(home);if(!entry)homes.set(home,entry={offset:0,state:{home,revision:0,records:{}}});
  for(let i=entry.offset;i<commits.length;i++){const e=commits[i];if(e.householdId===home){entry.state.revision=Number(e.revision);for(const r of e.records as RecordValue[])entry.state.records[r.id]=r;}}
  entry.offset=commits.length;return structuredClone(entry.state);
}
export const profileOf=(state:MealState)=>state.records.profile as Profile|undefined;
export const memberOf=(state:MealState,binding:string)=>state.records[`member:${binding}`] as Member|undefined;
export function blankMember(binding:string,role:ParticipantRole,source='setup'):Member{return {id:`member:${binding}`,kind:'member',version:0,source,updatedAt:'',binding,role,textLanguage:null,audioLanguage:null,configuredBy:binding,confirmed:false};}
export function blankProfile():Profile{return {id:'profile',kind:'profile',version:0,source:'setup',updatedAt:'',timezone:'UTC',timezoneConfirmed:false,householdSize:null,occasions:[],proactive:false,stockChecker:null,learning:true,communicationConfirmed:false};}
export const recordsOf=<K extends RecordValue['kind']>(s:MealState,kind:K)=>Object.values(s.records).filter(r=>r.kind===kind) as Extract<RecordValue,{kind:K}>[];
export function activeMemories(s:MealState,binding:string,day:string,mealId?:string){return recordsOf(s,'memory').filter(m=>m.status==='active'&&(m.audience==='shared'||m.binding===binding)&&(!m.expiresOn||m.expiresOn>=day)&&(!m.mealId||m.mealId===mealId)&&(!m.cookBinding||m.cookBinding===profileOf(s)?.cookBinding));}
export function mealMemories(s:MealState,binding:string,day:string,mealIds:string[]){return [...new Map([undefined,...mealIds].flatMap(id=>activeMemories(s,binding,day,id)).map(m=>[m.id,m])).values()];}
export function householdChecker(p:Profile|undefined,occasion:string){return p?.checkerByOccasion&&occasion in p.checkerByOccasion?p.checkerByOccasion[occasion]:p?.stockChecker||null;}
export function quietNow(state:MealState,at:string):boolean{
  const p=profileOf(state),q=p?.quietHours;if(!q)return false;
  const time=new Intl.DateTimeFormat('en-GB',{timeZone:p.timezone,hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).format(new Date(at));
  return q.start<q.end?time>=q.start&&time<q.end:time>=q.start||time<q.end;
}
const text=(v:unknown,max=1200)=>{if(typeof v!=='string'||!v.trim()||v.length>max)throw Error('invalid_text');return v.trim();};
const strings=(v:unknown,max=30)=>{if(!Array.isArray(v)||v.length>max||v.some(x=>typeof x!=='string'||!x.trim()||x.length>300))throw Error('invalid_list');return [...new Set(v.map(x=>x.trim()))];};
const count=(v:unknown)=>{if(!Number.isInteger(v)||Number(v)<1||Number(v)>100)throw Error('invalid_headcount');return Number(v);};
const date=(v:unknown)=>{if(typeof v!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(v)||!Number.isFinite(Date.parse(v))||new Date(v).toISOString().slice(0,10)!==v)throw Error('invalid_date');return v;};
const oneOf=<const T extends string>(v:unknown,values:readonly T[]):T=>{if(!values.includes(v as T))throw Error('invalid_value');return v as T;};

// This workspace is the sole semantic reducer. It never sends or modifies live configuration.
export class MealWorkspace{
  systemWake=false;limitRecipeCompleteness=false;routineEvidence:Record<string,string[]>={};
  readonly state:MealState;readonly changed=new Map<string,RecordValue>();readonly source:Source;readonly now:string;
  constructor(state:MealState,source:Source,now=new Date().toISOString()){this.state=structuredClone(state);this.source=source;this.now=now;}
  put<T extends RecordValue>(r:T):T{const old=this.state.records[r.id];const next={...r,version:(old?.version||0)+(this.changed.has(r.id)?0:1),source:this.source.key,updatedAt:this.now} as T;this.state.records[r.id]=next;this.changed.set(r.id,next);return next;}
  get<K extends RecordValue['kind']>(id:unknown,kind:K):Extract<RecordValue,{kind:K}>{const r=this.state.records[String(id)];if(!r||r.kind!==kind)throw Error(`unknown_${kind}_reference`);return r as Extract<RecordValue,{kind:K}>;}
  owner(){if(this.source.role!=='owner')throw Error('owner_authority_required');}
  apply(op:Observation):RecordValue{
    const rollback=structuredClone(this.state.records),changes=new Map(structuredClone([...this.changed]));
    try{return this.reduce(op);}catch(e){this.state.records=rollback;this.changed.clear();for(const [k,v] of changes)this.changed.set(k,v);throw e;}
  }
  private reduce(op:Observation):RecordValue{
    if(op.type==='checker_rule'){
      this.owner();const occasion=text(op.occasion,40),checker=op.checker===null?null:oneOf(op.checker,['owner','cook']);
      const p=profileOf(this.state)||blankProfile(),saved=this.put({...p,checkerByOccasion:{...p.checkerByOccasion,[occasion]:checker}});
      for(const m of recordsOf(this.state,'meal').filter(m=>m.occasion===occasion&&m.needed&&m.cooking!=='ready'&&m.stockCheckerBasis!=='meal'))this.put({...m,stockChecker:checker,stockCheckerBasis:checker?'household':'unknown',question:null,nextActor:null});
      return saved;
    }
    if(op.type==='contact_policy'){
      this.owner();const p=profileOf(this.state)||blankProfile();let quietHours:Profile['quietHours']=null;
      if(op.quietStart!==null||op.quietEnd!==null){const start=text(op.quietStart,5),end=text(op.quietEnd,5);if(!/^([01]\d|2[0-3]):[0-5]\d$/.test(start)||!/^([01]\d|2[0-3]):[0-5]\d$/.test(end)||start===end||!p.timezoneConfirmed)throw Error('invalid_quiet_hours');quietHours={start,end};}
      if(op.followupMinutes!==null&&(!Number.isInteger(op.followupMinutes)||Number(op.followupMinutes)<5||Number(op.followupMinutes)>1440))throw Error('invalid_followup_interval');
      if(!Number.isInteger(op.maxFollowups)||Number(op.maxFollowups)<0||Number(op.maxFollowups)>5)throw Error('invalid_followup_limit');
      return this.put({...p,quietHours,followupMinutes:op.followupMinutes===null?null:Number(op.followupMinutes),maxFollowups:Number(op.maxFollowups)});
    }
    if(op.type==='profile'){
      this.owner();const p=structuredClone(profileOf(this.state)||blankProfile());
      if(op.timezone!==null&&op.timezone!==undefined){const zone=text(op.timezone,80);new Intl.DateTimeFormat('en',{timeZone:zone}).format();p.timezone=zone;p.timezoneConfirmed=true;}
      if(op.householdSize!==null&&op.householdSize!==undefined)p.householdSize=count(op.householdSize);
      if(op.stockChecker!==undefined)p.stockChecker=op.stockChecker===null?null:oneOf(op.stockChecker,['owner','cook']);
      for(const f of ['proactive','learning'] as const)if(op[f]!==undefined){if(typeof op[f]!=='boolean')throw Error('invalid_setting');p[f]=op[f] as boolean;}
      if(op.occasions!==undefined){if(!Array.isArray(op.occasions)||op.occasions.length>8)throw Error('invalid_occasions');p.occasions=op.occasions.map((o:any)=>{const name=text(o.name,40),time=text(o.time,5);if(!/^([01]\d|2[0-3]):[0-5]\d$/.test(time)||!Array.isArray(o.days)||!o.days.length||o.days.some((d:any)=>!Number.isInteger(d)||d<0||d>6)||!Number.isInteger(o.leadMinutes)||o.leadMinutes<0||o.leadMinutes>1440)throw Error('invalid_occasion_or_planning_lead');return {name,time,days:[...new Set<number>(o.days)],leadMinutes:o.leadMinutes};});}
      if(p.proactive&&!p.timezoneConfirmed)throw Error('confirm_timezone_before_scheduling');
      const saved=this.put(p);
      if(op.stockChecker!==undefined)for(const meal of recordsOf(this.state,'meal').filter(m=>m.needed&&m.cooking!=='ready'&&m.stockCheckerBasis!=='meal'&&m.stockChecker!==householdChecker(p,m.occasion))){const checker=householdChecker(p,meal.occasion);this.put({...meal,stockChecker:checker,stockCheckerBasis:checker?'household':'unknown',question:null,nextActor:null});}
      return saved;
    }
    if(op.type==='dish'){
      if(op.active===true)this.owner();const name=text(op.name,160),matched=recordsOf(this.state,'dish').find(d=>[d.name,...d.aliases].some(n=>n.toLowerCase()===name.toLowerCase()));
      const names=[name,...strings(op.aliases||[])].map(n=>n.toLowerCase());
      if(recordsOf(this.state,'dish').some(d=>d.status==='retired'&&(!d.variantOf||d.id===op.id)&&[d.name,...d.aliases].some(n=>names.includes(n.toLowerCase()))))throw Error('retired_dish_requires_restore');
      const id=op.id?text(op.id,200):matched?.id||`dish:${fingerprint(name.toLowerCase()).slice(0,20)}`;
      const old=this.state.records[id];if(old&&old.kind!=='dish')throw Error('invalid_dish_reference');
      const existing=old as Dish|undefined;if(existing?.status==='retired')throw Error('retired_dish_requires_restore');
      const references=[...new Set([...(existing?.references||[]),...strings(op.references||[],12),...(this.source.attachmentRefs||[])])];for(const url of references){if(this.source.attachmentRefs?.includes(url)||existing?.references.includes(url))continue;let u:URL;try{u=new URL(url);}catch{throw Error('references_need_https_or_current_attachment_handle');}if(u.protocol!=='https:'||u.username||u.password)throw Error('invalid_source_url');}
      if(!Array.isArray(op.ingredients)||op.ingredients.length>80)throw Error('invalid_ingredients');
      const ingredients=op.ingredients.map((x:any)=>({name:text(x.name,100),quantity:typeof x.quantity==='string'&&x.quantity.length<=100?x.quantity: (()=>{throw Error('invalid_quantity')})()}));
      const complete=op.complete===true&&!this.limitRecipeCompleteness;if(complete&&!ingredients.length)throw Error('complete_recipe_needs_ingredients');
      return this.put({id,kind:'dish',version:existing?.version||0,source:'',updatedAt:'',name,aliases:strings(op.aliases||[]),occasions:strings(op.occasions||[],8),ingredients,method:typeof op.method==='string'?text(op.method||'Method not yet provided',8000):'',references,yield:op.yield==null?null:count(op.yield),status:op.active===true?'active':'draft',complete});
    }
    if(op.type==='retire_dish'||op.type==='restore_dish'){this.owner();const d=this.get(op.id,'dish');return this.put({...d,status:op.type==='retire_dish'?'retired':'active'});}
    if(op.type==='memory'){
      const topic=text(op.topic,120),category=oneOf(op.category,['preference','routine','lesson','knowledge']),audience=oneOf(op.audience,['self','shared']);
      const evidence=[...new Set(this.routineEvidence[topic]||[])];
      const basis=oneOf(op.basis,['explicit','inferred']),observed=basis==='inferred'&&category==='routine'&&evidence.length>=8&&['observed.planning','observed.ordering','observed.cook_arrival'].includes(topic);
      if(audience==='shared'&&!observed)this.owner();
      if(basis==='inferred'&&category==='routine'&&!observed)throw Error('routine_requires_qualifying_opportunities');
      const mealId=op.mealId?this.get(op.mealId,'meal').id:null,expiresOn=op.expiresOn?date(op.expiresOn):null;
      const id=`memory:${fingerprint([topic.toLowerCase(),audience,audience==='self'?this.source.binding:'household',mealId,expiresOn]).slice(0,24)}`;
      const old=this.state.records[id] as Memory|undefined;if(old?.status==='forgotten'&&op.restore!==true)throw Error('forgotten_memory_requires_explicit_restore');
      if(old?.basis==='explicit'&&basis==='inferred')throw Error('explicit_memory_wins');
      return this.put({id,kind:'memory',version:old?.version||0,source:'',updatedAt:'',topic,value:text(op.value),category,audience,binding:this.source.binding,basis,mealId,expiresOn,status:'active',support:[...new Set([...(old?.support||[]),this.source.key,...observed?evidence:[]])],...observed&&topic==='observed.cook_arrival'?{cookBinding:profileOf(this.state)?.cookBinding}: {}});
    }
    if(op.type==='update_memory'){
      const m=this.get(op.id,'memory');if(m.binding!==this.source.binding&&!(m.audience==='shared'&&this.source.role==='owner'))throw Error('memory_authority_required');if(m.status!=='active')throw Error('forgotten_memory_requires_explicit_restore');
      return this.put({...m,value:text(op.value),basis:'explicit',support:[...new Set([...m.support,this.source.key])]});
    }
    if(op.type==='forget_memory'){
      const m=this.get(op.id,'memory');if(m.binding!==this.source.binding&&!(m.audience==='shared'&&this.source.role==='owner'))throw Error('memory_authority_required');
      for(const meal of recordsOf(this.state,'meal').filter(meal=>meal.question&&m.support.includes(meal.source)))this.put({...meal,question:null});
      return this.put({...m,status:'forgotten',value:''});
    }
    if(op.type==='meal'||op.type==='meal_slot'){
      const day=date(op.date),occasion=text(op.occasion,40),servingSlot=op.type==='meal_slot'?text(op.servingSlot,40):undefined,id=`meal:${day}:${occasion.toLowerCase()}${servingSlot?':'+servingSlot.toLowerCase():''}`;const old=this.state.records[id] as Meal|undefined;
      if(old)return old;
      const checker=householdChecker(profileOf(this.state),occasion);
      return this.put({id,kind:'meal',version:0,source:'',updatedAt:'',date:day,occasion,...servingSlot?{servingSlot}:{},headcount:null,dishIds:[],requirements:[],decidedBy:null,needed:true,readiness:'unknown',shortages:[],procurement:'unknown',cooking:'unknown',satisfaction:null,stockChecker:checker,stockCheckerBasis:checker?'household':'unknown',stockAt:null,nextActor:null,question:null,wakeAt:null,wakeSource:null,preparationGroup:null,initiatedBy:this.systemWake?'schedule':this.source.role,initiatedSource:this.source.key});
    }
    const meal=this.get(op.mealId,'meal');
    if(op.type==='set_menu'){
      this.owner();const names=strings(op.names,8).map(name=>text(name,160));if(!names.length)throw Error('empty_menu');
      const normalize=(name:string)=>name.normalize('NFKC').replace(/\s+/g,' ').trim().toLowerCase();
      const scope=typeof op.taskId==='string'?op.taskId:meal.id;
      const ids:string[]=[];
      for(const name of names){
        const key=normalize(name),matches=recordsOf(this.state,'dish').filter(d=>[d.name,...d.aliases].some(alias=>normalize(alias)===key));
        if(matches.some(d=>d.status==='retired'&&!d.variantOf))throw Error('retired_dish_requires_restore');
        const candidates=matches.filter(d=>d.status==='active'&&(d.durable!==false||d.sessionId===scope||meal.dishIds.includes(d.id)));
        const local=candidates.filter(d=>meal.dishIds.includes(d.id)||d.sessionId===scope);
        const variants=local.filter(d=>d.ingredients.length||hasRecipeMethod(d)),saved=candidates.filter(d=>d.durable!==false);
        const current=local.filter(d=>meal.dishIds.includes(d.id)),bases=candidates.filter(d=>!d.variantOf);
        let dish=current.length===1?current[0]:bases.length===1?bases[0]:variants.length===1?variants[0]:saved.length===1?saved[0]:local.length===1?local[0]:candidates.length===1?candidates[0]:undefined;
        if(!dish){
          const id=`dish:${fingerprint([scope,'menu',key]).slice(0,24)}`,old=this.state.records[id];
          if(old&&old.kind!=='dish'||old?.kind==='dish'&&old.status!=='active')throw Error('unconfirmed_menu_dish');
          dish=old as Dish|undefined;
          if(!dish)dish=this.put({id,kind:'dish',version:0,source:'',updatedAt:'',name,aliases:[],occasions:[meal.occasion],ingredients:[],method:'',references:[],yield:null,status:'active',complete:false,durable:false,...typeof op.taskId==='string'?{sessionId:op.taskId}:{}});
        }
        if(!ids.includes(dish.id))ids.push(dish.id);
      }
      return this.apply({type:'select_dish',mealId:meal.id,dishIds:ids});
    }
    if(op.type==='select_dish'){
      this.owner();const dishIds=strings(op.dishIds,8);for(const id of dishIds)if(this.get(id,'dish').status!=='active')throw Error('dish_not_active');
      if(JSON.stringify(meal.dishIds)===JSON.stringify(dishIds))return meal;
      if(meal.decidedBy&&meal.decidedBy!==this.source.binding&&profileOf(this.state)?.primaryOwner!==this.source.binding)throw Error('conflicting_owner_selection');
      const {ingredientConfirmationSource:_oldConfirmation,...current}=meal;
      return this.put({...current,dishIds,decidedBy:this.source.binding,requirements:[],ingredientsComplete:false,readiness:'unknown',stockAt:null,procurement:'unknown',shortages:[],cooking:meal.cooking==='preparing'?'issue':'unknown',question:null,nextActor:null});
    }
    if(op.type==='confirm_ingredients'){
      this.owner();if(!meal.requirements.length)throw Error('ingredient_list_needed');
      if(meal.ingredientsComplete===true)return meal;
      return this.put({...meal,ingredientsComplete:true,ingredientConfirmationSource:this.source.key});
    }
    if(op.type==='requirements'||op.type==='ingredient_list'){
      this.owner();if(!Array.isArray(op.items)||op.items.length>80)throw Error('invalid_ingredients');
      const requirements=op.items.map((x:any)=>({name:text(x.name,100),quantity:typeof x.quantity==='string'&&x.quantity.length<=100?x.quantity: (()=>{throw Error('invalid_quantity')})()}));
      const complete=op.type==='requirements'?requirements.length>0:op.complete;
      if(typeof complete!=='boolean'||complete&&!requirements.length)throw Error('invalid_ingredient_completion');
      const same=fingerprint(requirements)===fingerprint(meal.requirements);
      if(same&&meal.ingredientsComplete===complete)return meal;
      const {ingredientConfirmationSource:_oldConfirmation,...current}=meal;
      return this.put({...current,requirements,ingredientsComplete:complete,...complete?{ingredientConfirmationSource:this.source.key}:{},...same?{}:{readiness:'unknown' as const,shortages:[],stockAt:null,procurement:['needed','not_needed'].includes(meal.procurement)?'unknown' as const:meal.procurement}});
    }
    if(op.type==='headcount'){this.owner();const n=count(op.count);return meal.headcount===n?meal:this.put({...meal,headcount:n,readiness:'unknown',stockAt:null});}
    if(op.type==='skip_meal'){this.owner();return this.put({...meal,needed:false,question:null,nextActor:null,wakeAt:null});}
    if(op.type==='delegate_check'){this.owner();return this.put({...meal,stockChecker:oneOf(op.checker,['owner','cook']),stockCheckerBasis:'meal',readiness:'checking'});}
    if(op.type==='readiness'){
      if(this.source.role==='cook'&&meal.stockChecker!=='cook')throw Error('cook_check_not_delegated');
      const state=oneOf(op.state,['unknown','checking','missing','ready']);let shortages=strings(op.shortages||[],80);
      if(state==='missing'){const qualified=requiredShortages(mealIngredientReferences(this.state,meal),shortages);if(!qualified)throw Error('shortage_not_required_for_meal');shortages=qualified;}
      if(state==='ready'&&shortages.length)throw Error('ready_with_shortages');
      return this.put({...meal,readiness:state,shortages,stockAt:this.now,procurement:state==='ready'?'not_needed':state==='missing'?'needed':meal.procurement,...['ready','missing'].includes(state)?{question:null,nextActor:null}:{}});
    }
    if(op.type==='procurement'){this.owner();const state=oneOf(op.state,['not_needed','needed','ordered','arrived','uncertain']);return this.put({...meal,procurement:state==='uncertain'?'unknown':state,...state==='ordered'?{orderReportedAt:this.source.at,orderSource:this.source.key}:{}});}
    if(op.type==='attendance'){const state=oneOf(op.state,['expected','arrived','unavailable']);const time=op.time==null?null:text(op.time,40);if(time&&!Number.isFinite(Date.parse(time)))throw Error('invalid_cook_time');return this.put({...meal,cookAvailability:state,cookTime:time,attendanceSource:this.source.key,attendanceBinding:profileOf(this.state)?.cookBinding||null});}
    if(op.type==='cooking'){
      const state=oneOf(op.state,['unknown','preparing','ready','issue']);if(state===meal.cooking)return meal;
      return this.put({...meal,cooking:state,...state==='ready'?{question:null,nextActor:null,wakeAt:null}: {}});
    }
    if(op.type==='satisfaction'){this.owner();return this.put({...meal,satisfaction:text(op.value,400)});}
    if(op.type==='wait'){
      const nextActor=op.actor===null?null:oneOf(op.actor,['owner','cook']);const question=op.question?text(op.question,500):null;
      const wakeAt=op.wakeAt?text(op.wakeAt,40):null;
      if(wakeAt&&(!profileOf(this.state)?.proactive||!Number.isFinite(Date.parse(wakeAt))||Date.parse(wakeAt)<=Date.parse(this.now)))throw Error('wake_not_permitted');
      return this.put({...meal,nextActor,question,wakeAt,wakeSource:wakeAt?this.source.key:null,preparationGroup:op.preparationGroup?text(op.preparationGroup,80):meal.preparationGroup});
    }
    throw Error('unknown_meal_operation');
  }
}

export type MealRetry={requestSource:string;binding:string;dueAt:string;contextHash:string};
export async function commitMeal(store:EventStore,before:MealState,records:RecordValue[],key:string,sourceKeys:string[]=[],interactionId:string|null=null,retry?:MealRetry,coordination?:CoordinationReceipt|null,extension:TurnExtension={}){
  if(store.has('meal_commit',key))return;
  if(stateOf(store,before.home).revision!==before.revision)throw Error('meal_revision_changed');
  for(const r of records){if(r.version!==(before.records[r.id]?.version||0)+1)throw Error('meal_record_version_changed');if(r.kind==='session'){
    const combined={...before.records,...Object.fromEntries(records.map(r=>[r.id,r]))};
    if(!isMealSession(r)||r.mealIds.some(id=>combined[id]?.kind!=='meal')||!sessionRecipeReferences(r,combined))throw Error('invalid_meal_session');
    for(const key of r.sources){const e=store.events.find(e=>e.kind==='message_received'&&e.key===key&&e.householdId===before.home);if(!e||![r.ownerBinding,r.cookBinding].includes(String(e.participantBinding)))throw Error('session_source_mismatch');}
    for(const p of r.permissions){const e=store.events.find(e=>e.kind==='message_received'&&e.key===p.source&&e.householdId===before.home);if(e?.participantRole!=='owner'||e.participantBinding!==r.ownerBinding)throw Error('session_permission_source_mismatch');}
    if(r.recipeKnowledgeSource){const e=store.events.find(e=>e.kind==='message_received'&&e.key===r.recipeKnowledgeSource&&e.householdId===before.home);if(!e||e.participantBinding!==r.recipeKnowledgeBinding||!['owner','cook'].includes(String(e.participantRole)))throw Error('recipe_knowledge_source_mismatch');}
    for(const choice of r.recipeChoices||[]){const e=store.events.find(e=>e.kind==='message_received'&&e.key===choice.source&&e.householdId===before.home);if(e?.participantRole!=='owner'||e.participantBinding!==r.ownerBinding)throw Error('recipe_choice_source_mismatch');}
    for(const control of r.flowControls||[]){const e=store.events.find(e=>e.kind==='message_received'&&e.key===control.source&&e.householdId===before.home);if(e?.participantRole!=='owner'||e.participantBinding!==r.ownerBinding)throw Error('flow_control_source_mismatch');}
  }else if(r.kind==='meal'&&r.ingredientsComplete!==undefined){
    if(typeof r.ingredientsComplete!=='boolean'||r.ingredientsComplete&&(!r.requirements.length||!r.ingredientConfirmationSource))throw Error('invalid_ingredient_confirmation');
    if(r.ingredientConfirmationSource&&!store.events.some(e=>e.kind==='message_received'&&e.key===r.ingredientConfirmationSource&&e.householdId===before.home))throw Error('ingredient_confirmation_source_mismatch');
  }else if(r.kind==='dish'&&r.variantOf){
    const root=records.find(d=>d.id===r.variantOf)||before.records[r.variantOf],old=before.records[r.id];
    if(root?.kind!=='dish'||r.variantOf===r.id||!Number.isInteger(r.recipeNumber)||r.recipeNumber!<1)throw Error('invalid_recipe_variant');
    if(old?.kind==='dish'&&old.variantOf&&recipeFingerprint(old)!==recipeFingerprint(r))throw Error('recipe_variant_is_immutable');
  }else if(r.kind==='question'){
    if(!['waiting','answered'].includes(r.status)||!['owner','cook'].includes(r.requesterRole||'owner')||!r.text.trim()||r.text.length>2200||r.requesterBinding===r.respondentBinding)throw Error('invalid_cook_question');
    const request=store.events.find(e=>e.kind==='message_received'&&e.key===r.requestSource&&e.householdId===before.home);
    if(request?.participantRole!==(r.requesterRole||'owner')||request.participantBinding!==r.requesterBinding)throw Error('question_owner_source_mismatch');
    if(r.answerSource){const answer=store.events.find(e=>e.kind==='message_received'&&e.key===r.answerSource&&e.householdId===before.home);if(answer?.participantRole!==((r.requesterRole||'owner')==='owner'?'cook':'owner')||answer.participantBinding!==r.respondentBinding)throw Error('question_answer_source_mismatch');}
    const combined=[...records,...Object.values(before.records)];
    if(!combined.some(o=>o.kind==='outgoing'&&o.id===r.outgoingId&&o.binding===r.respondentBinding)||r.returnId&&!combined.some(o=>o.kind==='outgoing'&&o.id===r.returnId&&o.binding===r.requesterBinding))throw Error('question_outbox_mismatch');
  }else if(r.kind==='planning_draft'){
    if(!['active','closed'].includes(r.status)||!/^\d{4}-\d{2}-\d{2}$/.test(r.day)||!r.sources.length||r.sources.length>8||new Set(r.sources).size!==r.sources.length)throw Error('invalid_planning_draft');
    for(const key of r.sources){const e=store.events.find(e=>e.kind==='message_received'&&e.key===key&&e.householdId===before.home);if(!e||e.participantBinding!==r.binding||e.participantRole!==r.role)throw Error('planning_source_mismatch');}
  }}
  if(coordination!=null){const combined={...before.records,...Object.fromEntries(records.map(r=>[r.id,r]))};if(!isCoordinationReceipt(coordination)||!sourceKeys.includes(coordination.sourceKey)||coordination.mealIds.some(id=>combined[id]?.kind!=='meal'))throw Error('invalid_coordination_receipt');const source=store.events.find(e=>e.kind==='message_received'&&e.key===coordination.sourceKey&&e.householdId===before.home&&e.participantBinding===coordination.binding&&e.participantRole===coordination.actor);if(!source||coordination.at!==String(source.serviceWindowAt||source.at))throw Error('coordination_source_mismatch');}
  if(extension.deferred){
    const job=extension.deferred,old=deferredTurns(store).find(j=>j.id===job.id),input=store.events.find(e=>e.kind==='message_received'&&e.key===job.sourceKey&&e.householdId===before.home);
    if(!validDeferred(job,old)||job.home!==before.home||input?.participantBinding!==job.binding||!old&&!sourceKeys.includes(job.sourceKey)||![...records,...Object.values(before.records)].some(r=>r.kind==='outgoing'&&r.id===job.holdingId&&r.binding===job.binding))throw Error('invalid_continuation');
  }
  for(const id of extension.supersedes||[]){const job=deferredTurns(store).find(j=>j.id===id),sources=[...sourceKeys,...extension.deferred?[extension.deferred.sourceKey]:[]];if(!job||job.home!==before.home||!sources.some(k=>store.events.some(e=>e.kind==='message_received'&&e.key===k&&e.participantBinding===job.binding&&e.householdId===before.home)))throw Error('invalid_continuation_replacement');}
  await store.append({kind:'meal_commit',key,householdId:before.home,expectedRevision:before.revision,revision:before.revision+1,records,consumedKeys:sourceKeys,interactionId,policy:mealPolicy,...retry?{retry}:{},...coordination!==undefined?{coordination}:{},...extension});
}

export function recipeState(state:MealState,task:MealSession){
  const meals=task.mealIds.flatMap(id=>state.records[id]?.kind==='meal'?[state.records[id] as Meal]:[]);
  const dishes=meals.flatMap(m=>m.dishIds.map(id=>state.records[id])).filter((d):d is Dish=>d?.kind==='dish');
  const selected=meals.length>0&&meals.every(m=>m.dishIds.length>0&&m.dishIds.every(id=>state.records[id]?.kind==='dish'));
  return {menu:selected,ingredients:selected&&meals.every(m=>m.ingredientsComplete===false?false:m.requirements.length>0||m.dishIds.every(id=>{const d=state.records[id] as Dish;return d.complete&&d.ingredients.length>0;})),method:selected&&dishes.every(d=>task.recipeChoices!==undefined?!!chosenRecipe(task,d):hasRecipeMethod(d))};
}

export function recipeRequirements(state:MealState,meal:Meal):Ingredient[]|undefined{
  const dishes=meal.dishIds.map(id=>state.records[id]);
  if(!dishes.length||dishes.some(d=>d?.kind!=='dish'||!d.complete||!d.ingredients.length))return;
  const grouped=new Map<string,{name:string;parts:{dish:string;quantity:string}[]}>();
  for(const dish of dishes as Dish[])for(const item of dish.ingredients){
    const key=item.name.normalize('NFKC').trim().toLowerCase(),row=grouped.get(key)||{name:item.name,parts:[]};
    row.parts.push({dish:dish.name,quantity:item.quantity});grouped.set(key,row);
  }
  // Preserve per-dish amounts rather than asking the model to sum/convert them.
  return [...grouped.values()].map(row=>({name:row.name,quantity:row.parts.length===1?row.parts[0].quantity:row.parts.map(p=>`${p.dish}: ${p.quantity||'not specified'}`).join('; ')}));
}

export function learnedChecker(state:MealState,context:string,cookBinding:string):ParticipantRole|null{
  const p=profileOf(state);if(p?.checkerByOccasion&&context in p.checkerByOccasion)return p.checkerByOccasion[context];if(p?.stockChecker)return p.stockChecker;if(!p?.learning)return null;
  const rows=recordsOf(state,'opportunity').filter(o=>o.context===context&&o.cookBinding===cookBinding&&o.completed&&!o.isTest).sort((a,b)=>b.updatedAt.localeCompare(a.updatedAt)).slice(0,10);
  return new Set(rows.map(o=>o.source)).size>=8&&rows.every(o=>o.checker===rows[0].checker)?rows[0].checker:null;
}
export function recordOpportunity(ws:MealWorkspace,meal:Meal,roles:ParticipantRoles){
  if(!meal.stockChecker||meal.readiness!=='ready'||!meal.stockAt)return;
  const cookBinding=roles.active('cook',ws.state.home)?.bindingKey;if(!cookBinding)return;
  const id=`opportunity:${meal.id}`,old=ws.state.records[id] as Opportunity|undefined;
  if(old&&old.checker===meal.stockChecker&&old.cookBinding===cookBinding)return;
  ws.put({id,kind:'opportunity',version:old?.version||0,source:'',updatedAt:'',episode:meal.id,context:meal.occasion,cookBinding,checker:meal.stockChecker,completed:true,isTest:ws.source.isTest||roles.active('cook',ws.state.home)?.isTest===true});
}
export function sourceFrom(event:JournalEvent,text:string):Source{return {key:event.key!,role:event.participantRole as ParticipantRole,binding:String(event.participantBinding),text,at:String(event.serviceWindowAt||event.at),isTest:event.participantIsTest===true,...['image','video'].includes(String((event.message as any)?.type))?{attachmentRefs:[`message:${event.key}`]}:{}};}
export function sourceDay(state:MealState,at:string){return localDate(at,profileOf(state)?.timezone||'UTC');}
export const newId=(prefix:string)=>`${prefix}:${randomUUID()}`;
