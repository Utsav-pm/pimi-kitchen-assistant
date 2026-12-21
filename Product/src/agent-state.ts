import { createHash } from 'node:crypto';
import type { EventStore } from './store.ts';
import type { JournalEvent } from './journal.ts';
import { household } from './households.ts';
import type {StockInput} from './households.ts';
import { availableRecipes } from './kitchen-choices.ts';
import type { ParticipantRoles } from './participants.ts';
import {indexedEvents} from './event-index.ts';

export const agentPolicy='household-coordinator-v1';
export type Evidence={messageKey:string;quote:string};
export type AgentItem={name:string;quantity:string;evidence:Evidence[]};
export type AgentRecord={id:string;kind:'rule'|'meal'|'recipe'|'task'|'need'|'question'|'message'|'reminder'|'thread'|'memory'|'setting'|'delegation';version:number;status:string;
  evidence:Evidence[];[key:string]:unknown};
export type AgentState={householdId:string;revision:number;records:AgentRecord[]};
export type MessageDraft=AgentRecord & {kind:'message';recipientRole:'owner'|'cook';text:string;taskId:string|null;binding:string;
  buttons:{id:string;title:string;value:string;taskId:string|null;version:number|null}[];sourceKey:string};
export const agentTables:Record<AgentRecord['kind'],string>={rule:'household_instructions',meal:'meals',recipe:'meal_ingredient_sets',task:'coordination_tasks',
  need:'household_needs',question:'coordination_questions',message:'coordination_outbox',reminder:'coordination_reminders',thread:'coordination_threads',memory:'learned_memories',setting:'participant_settings',delegation:'catalog_delegations'};
function canonical(v:unknown):string{
  if(Array.isArray(v))return `[${v.map(canonical).join(',')}]`;
  if(v&&typeof v==='object')return `{${Object.entries(v).filter(([,v])=>v!==undefined).sort(([a],[b])=>a.localeCompare(b)).map(([k,v])=>`${JSON.stringify(k)}:${canonical(v)}`).join(',')}}`;
  return JSON.stringify(v);
}
export const agentHash=(v:unknown)=>createHash('sha256').update(canonical(v)).digest('hex');
type Projection={offset:number;revision?:number;records:Map<string,AgentRecord>};
const projections=new WeakMap<object,Map<string,Projection>>();
export function agentState(events:readonly JournalEvent[],home:string):AgentState|undefined{
  const index=indexedEvents(events),commits=index.ofKind('coordination_commit');
  let homes=projections.get(index);if(!homes)projections.set(index,homes=new Map());
  let state=homes.get(home);if(!state)homes.set(home,state={offset:0,records:new Map()});
  for(let i=state.offset;i<commits.length;i++) {
    const commit=commits[i];if(commit.householdId!==home)continue;
    state.revision=Number(commit.revision);
    for(const record of commit.records as AgentRecord[])state.records.set(record.id,record);
  }
  state.offset=commits.length;
  return state.revision===undefined?undefined:structuredClone({householdId:home,revision:state.revision,records:[...state.records.values()]});
}
export async function commitAgent(store:EventStore,state:AgentState,records:AgentRecord[],key:string,extra:Record<string,unknown>={}){
  const old=store.events.find(e=>e.kind==='coordination_commit'&&e.key===key);if(old)return old;
  if((agentState(store.events,state.householdId)?.revision || 0)!==state.revision)throw new Error('state_changed');
  if(extra.memoryOnly&&records.some(r=>r.kind!=='memory'||r.basis!=='inferred'||r.audience!=='self'))throw new Error('learner_memory_only');
  const current=agentState(store.events,state.householdId)?.records||[];
  const intents=new Set(current.filter(r=>r.kind==='message'&&r.intentKey).map(r=>r.intentKey));
  for(const r of records)if(r.kind==='message'&&r.intentKey){if(intents.has(r.intentKey))throw new Error('communication_intent_already_reserved');intents.add(r.intentKey);}
  if(extra.initialization&&state.revision!==0)throw new Error('initialization_already_applied');
  return store.append({kind:'coordination_commit',key,householdId:state.householdId,expectedRevision:state.revision,revision:state.revision+1,records,
    policy:agentPolicy,...extra});
}
export async function initializeAgent(store:EventStore,roles:ParticipantRoles,home:string){
  if(agentState(store.events,home))return;
  const legacy=household(store.events,home);if(!legacy)throw new Error('Household not initialized.');
  const records:AgentRecord[]=[];
  const put=(id:string,kind:AgentRecord['kind'],payload:Record<string,unknown>,status='active')=>records.push({id,kind,version:1,status,evidence:[],...payload});
  const owner=roles.active('owner',home),cook=roles.active('cook',home);if(!owner||!cook)throw new Error('Both household roles required.');
  put('goal:coordination','rule',{title:'Household coordination goal',instruction:'Coordinate owner and cook on meals, ingredients, kitchen needs and shopping until the owner reports ordering or explicitly resolves the task. Do not place orders.',scope:'household',taskId:null,confirmed:true,unresolved:[],legacy:true});
  put('rule:meal-grouping','rule',{title:'Meal planning defaults',instruction:`Timezone ${legacy.rules.timezone}. ${legacy.rules.groups.map(g=>`${g.categories.join(' and ')} are planned together, ${g.dayOffset===0?'same day':`${g.dayOffset} day(s) ahead`}`).join('; ')}.`,scope:'household',taskId:null,confirmed:true,unresolved:[],legacy:true});
  put('rule:ordering-baseline','rule',{title:'Ordering baseline',instruction:legacy.rules.inventoryBaselineMode==='needed'?
    'Owner-confirmed ingredient items remain needed unless the cook explicitly reports them available. Silence is not evidence of pantry stock.':
    'Distinguish unconfirmed stock from explicit missing or available reports.',scope:'household',taskId:null,confirmed:true,unresolved:[],legacy:true});
  put('rule:ingredient-memory','rule',{title:'Remember owner ingredient lists',instruction:'Remember the first complete owner-provided ingredient list for a meal or exact combination as its historical baseline. This records what the owner supplied, not a permanent cooking requirement. On later occasions offer that baseline for confirmation. One-time changes do not overwrite it; ambiguous changes to an existing usual list require scope clarification.',scope:'household',taskId:null,confirmed:true,unresolved:[],legacy:true});
  put('rule:instruction-scope','rule',{title:'Clarify unclear instruction scope',instruction:'If an instruction such as a bare ten-minute duration has unclear meaning or one-time versus recurring scope, ask targeted follow-up questions until both are clear. Never assume a bare duration is one-time or permanent. Independent household shortages may be recorded without a meal plan.',scope:'household',taskId:null,confirmed:true,unresolved:[],legacy:true});
  for(const r of legacy.records){
    if(r.kind==='meal')put(r.id,'meal',{name:r.name,category:r.category,aliases:[],legacy:true},r.status);
    if(r.kind==='restock')put(r.id,'need',{name:r.item.label,quantity:r.item.quantity,legacySource:r.source},r.status==='open'?'needed':r.status==='resolved'?'received':r.status);
    if(r.kind==='fact'&&r.status==='confirmed')put(r.id,'rule',{title:r.label,instruction:r.value,scope:r.validUntil?'task':'household',taskId:null,
      validUntil:r.validUntil,confirmed:true,unresolved:[],audience:r.audience,binding:r.binding,legacySource:r.source,legacy:true});
    if(r.kind==='cycle'&&r.status!=='cancelled'){
      const check=legacy.records.find(x=>x.kind==='check'&&x.id===r.checkId);
      const items=r.items.map(i=>({name:i.label,quantity:i.quantity,evidence:i.sourceKey?[{messageKey:i.sourceKey,quote:i.evidence}]:[]}));
      const stock=new Map<string,Record<string,unknown>>();
      if(check?.kind==='check')for(const input of legacy.records.filter((x):x is StockInput=>x.kind==='stock_input'&&x.checkId===check.id&&x.status==='recorded').sort((a,b)=>a.providerAt.localeCompare(b.providerAt)||a.receivedAt.localeCompare(b.receivedAt))){
        for(const action of input.actions){
          const item=check.baseline[action.index];
          if(item&&['available','needed','uncertain'].includes(action.op))stock.set(item.label,{name:item.label,quantity:action.item.quantity,state:action.op,evidence:[{messageKey:input.source,quote:action.item.evidence}],legacy:true});
          if(action.op==='extra')put(`legacy-extra:${input.id}:${action.item.label}`,'need',{name:action.item.label,quantity:action.item.quantity,taskId:r.id,legacySource:input.source},'needed');
        }
      }
      const priorShopping=legacy.records.find(x=>x.kind==='shopping'&&x.cycleId===r.id);
      const shopping=priorShopping?.kind==='shopping'?priorShopping.items.map(i=>({name:i.item.label,quantity:i.item.quantity,state:i.state==='unconfirmed'?'uncertain':i.state,needId:i.restockId||null,evidence:[],legacy:true})):[];
      put(r.id,'task',{goal:'Coordinate this meal and its ingredient shopping with the owner and cook.',date:r.date,mealIds:Object.values(r.selected),categories:r.categories,
        items,ingredientsConfirmed:r.complete,stock:[...stock.values()],shopping,orderedItems:[],waitingOn:shopping.length?'owner':r.status==='choosing'||r.status==='ingredients'?'owner':'cook',
        ownerBinding:r.ownerBinding,cookBinding:r.cookBinding,legacySource:r.source,legacyCheck:r.checkId || null,legacyFinalList:check?.kind==='check'&&check.status==='summary_sent',
        note:r.status==='handoff'?'Historical handoff retained. No automatic re-send or ordering assumed.':'Existing selections/ingredients retained; continue without asking for known information.'},'waiting');
    }
  }
  for(const r of availableRecipes(legacy,store.events))put(r.id,'recipe',{mealIds:r.mealIds,items:r.items.map(i=>({name:i.label,quantity:i.quantity,evidence:i.sourceKey?[{messageKey:i.sourceKey,quote:i.evidence}]:[]})),
    legacySource:r.source,legacyVersion:r.version,confirmed:true});
  for(const r of legacy.records)if(r.kind==='recipe'&&r.status==='deleted')put(r.id,'recipe',{mealIds:r.mealIds,items:[],confirmed:true,legacy:true},'deleted');
  await commitAgent(store,{householdId:home,revision:0,records:[]},records,`agent-init:${home}`,{initialization:true,timerRetired:true});
}
