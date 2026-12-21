import { createHash } from 'node:crypto';
import type { EventStore } from './store.ts';
import type { JournalEvent } from './journal.ts';
import type { ParticipantRoles } from './participants.ts';
import { household,commitHouse,localDate,quantityKey } from './households.ts';
import type { House,Cycle,Notice,StockCheck,StockInput,Shopping,ShoppingItem,Restock,KitchenRecord } from './households.ts';
import { mealPhrase } from './kitchen-language.ts';
import type { Intent } from './kitchen-intent.ts';

export const inventoryVersion='delivered-checklist-v2';
const id=(type:string,key:string)=>`${type}:${createHash('sha256').update(key).digest('hex').slice(0,24)}`;
const normalized=(value:string)=>value.normalize('NFKC').trim().toLowerCase().replace(/\s+/g,' ');
export function newCheck(cycle:Cycle,notice:Notice,source:JournalEvent):StockCheck {
  return {id:id('check',notice.id),kind:'check',version:1,status:'awaiting_delivery',cycleId:cycle.id,baselineVersion:cycle.baselineVersion || cycle.version,
    noticeId:notice.id,durationSeconds:cycle.rules.inventoryCheckSeconds,baseline:structuredClone(cycle.items),ownerBinding:cycle.ownerBinding,cookBinding:cycle.cookBinding,
    source:source.key!,createdAt:source.at,baselineMode:cycle.rules.inventoryBaselineMode || 'unconfirmed'};
}
export function stockInput(h:House,current:JournalEvent,intent:Intent):StockInput {
  const check=h.records.find((r):r is StockCheck=>r.kind==='check' && r.id===intent.checkId);
  if(!check || current.participantRole!=='cook' || check.cookBinding!==current.participantBinding || !intent.stock?.length)throw new Error('Unknown stock check.');
  if(check.status==='cancelled' || (check.status==='blocked' && !check.deadline))throw new Error('Check unavailable.');
  const late=!!check.deadline && Date.parse(current.at)>=Date.parse(check.deadline);
  if(Date.parse(current.at)<Date.parse(check.createdAt))throw new Error('Input precedes checklist.');
  if(!late && ['summary_ready','summary_sent'].includes(check.status))throw new Error('Frozen summary.');
  if(!late && check.acceptedKeys && !check.acceptedKeys.includes(current.key!))throw new Error('Not in accepted set.');
  for(const action of intent.stock) {
    if(['available','needed','uncertain'].includes(action.op) && (action.index<0 || action.index>=check.baseline.length))throw new Error('Unknown checklist item.');
    if(['extra','all_needed','done'].includes(action.op) && action.index!==-1)throw new Error('Invalid stock operation.');
  }
  return {id:id('stock',`${check.id}:${current.key}`),kind:'stock_input',version:1,status:late?'late':'recorded',checkId:check.id,source:current.key!,
    receivedAt:current.at,providerAt:String(current.serviceWindowAt || current.at),actions:structuredClone(intent.stock)};
}
export function acceptedBefore(events:readonly JournalEvent[],home:string,check:StockCheck):string[] {
  return events.filter(e=>e.kind==='message_received' && e.householdId===home && [check.ownerBinding,check.cookBinding].includes(String(e.participantBinding)) &&
    Date.parse(e.at)>=Date.parse(check.createdAt) && Date.parse(e.at)<Date.parse(check.deadline!)).map(e=>e.key!);
}
export function inputOutcome(events:readonly JournalEvent[],key:string):'pending'|'processed'|'uncertain' {
  const commit=events.find(e=>e.kind==='kitchen_commit' && e.sourceKey===key);
  if(commit)return commit.scope==='uncertain' || events.some(e=>e.kind==='kitchen_validation_failed' && e.key===key)?'uncertain':'processed';
  if(events.some(e=>e.key===key && (['reply_ready','reply_skipped','reply_fallback','reply_complete'].includes(e.kind) || (e.kind==='kitchen_admission' && !e.allowed))))return 'uncertain';
  return 'pending';
}
export function restocksBefore(events:readonly JournalEvent[],home:string,deadline:string):Restock[] {
  const received=new Map(events.filter(e=>e.kind==='message_received').map(e=>[e.key,e]));
  const records=new Map<string,Restock>();
  for(const event of events) {
    if(event.kind!=='kitchen_commit' || event.householdId!==home)continue;
    for(const r of (event.records || []) as KitchenRecord[]) {
      if(r.kind!=='restock')continue;
      const source=received.get(r.source);
      if(source?.householdId===home && Date.parse(source.at)<Date.parse(deadline))records.set(r.id,r);
    }
  }
  return [...records.values()].filter(r=>['open','ordered'].includes(r.status));
}
export function buildShopping(h:House,check:StockCheck,events:readonly JournalEvent[],now:string):Shopping {
  const cycle=h.records.find((r):r is Cycle=>r.kind==='cycle' && r.id===check.cycleId)!;
  const keys=check.acceptedKeys || [];
  const unread=keys.filter(k=>inputOutcome(events,k)==='uncertain');
  const baselineMode=check.baselineMode || 'unconfirmed';
  const items:ShoppingItem[]=check.baseline.map(item=>({item:structuredClone(item),state:baselineMode,source:check.source}));
  const inputs=h.records.filter((r):r is StockInput=>r.kind==='stock_input' && r.checkId===check.id && r.status==='recorded' && keys.includes(r.source))
    .sort((a,b)=>a.providerAt.localeCompare(b.providerAt) || a.receivedAt.localeCompare(b.receivedAt));
  const last=new Map<number,{at:string;state:string}>();
  for(const input of inputs)for(const action of input.actions) {
    if(action.op==='done')continue;
    if(action.op==='all_needed') {for(const item of items)if(item.state==='unconfirmed'){item.state='needed';item.source=input.source;}continue;}
    if(action.op==='extra') {
      const existing=items.find(i=>normalized(i.item.label)===normalized(action.item.label));
      if(existing) {existing.state='uncertain';existing.notes=['Is item ka extra/duplicate report verify kijiye.'];}
      else items.push({item:action.item,state:'needed',source:input.source});
      continue;
    }
    const item=items[action.index];if(!item)throw new Error('Stock index outside frozen baseline.');
    let state:ShoppingItem['state']=action.op==='available'?'available':action.op==='needed'?'needed':'uncertain';
    const previous=last.get(action.index);
    if(previous?.at===input.providerAt && previous.state!==state)state='uncertain';
    if(action.item.quantity && item.item.quantity && quantityKey(action.item.quantity)!==quantityKey(item.item.quantity)) {
      state='uncertain';item.notes=[`List quantity ${item.item.quantity}; reported ${action.item.quantity}. Verify kijiye.`];
    } else if(state!=='uncertain')delete item.notes;
    item.state=state;item.source=input.source;last.set(action.index,{at:input.providerAt,state});
  }
  const restocks=restocksBefore(events,h.id,check.deadline!);
  const prior=h.records.filter((r):r is Shopping=>r.kind==='shopping');
  for(const r of restocks) {
    const existing=items.find(i=>normalized(i.item.label)===normalized(r.item.label));
    const previous=prior.some(s=>s.restockVersions.some(v=>v.id===r.id));
    if(existing) {
      existing.restockId=r.id;existing.restockVersion=r.version;existing.previouslyListed=previous;
      if(existing.state==='available' || (existing.item.quantity && r.item.quantity && quantityKey(existing.item.quantity)!==quantityKey(r.item.quantity))) {
        existing.state='uncertain';existing.notes=[`Household need aur stock report/quantity ko verify kijiye${r.item.quantity?` (${r.item.quantity})`:''}.`];
      } else if(r.status==='ordered')existing.state='ordered';
      else if(existing.state!=='uncertain')existing.state='needed';
    } else items.push({item:r.item,state:r.status==='ordered'?'ordered':'needed',source:r.source,restockId:r.id,restockVersion:r.version,previouslyListed:previous});
  }
  const phrase=mealPhrase(cycle.date,cycle.categories,localDate(now,cycle.rules.timezone));
  const display=(r:ShoppingItem)=>`${r.item.label}${r.item.quantity?` (${r.item.quantity})`:''}${r.restockId?' — household need':''}${r.previouslyListed?' (pehle bhi list mein tha; purchase confirm nahi)': ''}`;
  const section=(title:string,entries:ShoppingItem[])=>entries.length?`${title}\n${entries.map(r=>`- ${display(r)}${r.state==='unconfirmed'?' — cook se confirm nahi': ''}${r.notes?.length?`; ${r.notes.join(' ')}`:''}`).join('\n')}`:'';
  const text=[`${phrase.text} final shopping list:`,
    section('Lena hai / proposed purchases:',items.filter(i=>['needed','unconfirmed'].includes(i.state))),
    section('Ghar mein available bataya:',items.filter(i=>i.state==='available')),
    section('Pehle se ordered, receipt pending:',items.filter(i=>i.state==='ordered')),
    section('Pehle verify kijiye:',items.filter(i=>i.state==='uncertain')),
    !inputs.length && baselineMode==='unconfirmed'?'Cook se stock confirmation nahi mila; untouched list unconfirmed hai.':'',
    unread.length?`${unread.length} timely message(s) clearly process nahi ho paaye. Inhe manually verify kijiye.`:'',
    'Yeh shopping list hai; maine koi order place nahi kiya hai.'].filter(Boolean).join('\n\n');
  return {id:id('shopping',check.id),kind:'shopping',version:1,status:'frozen',checkId:check.id,cycleId:check.cycleId,source:check.source,
    deadline:check.deadline!,createdAt:now,items,unreadSources:unread,acceptedKeys:keys,text,baselineMode,restockVersions:restocks.map(r=>({id:r.id,version:r.version}))};
}

export class Inventory {
  readonly store:EventStore;readonly roles:ParticipantRoles;private active?:Promise<void>;
  constructor(store:EventStore,roles:ParticipantRoles){this.store=store;this.roles=roles;}
  get running(){return !!this.active;}
  tick():Promise<void>{if(!this.active)this.active=this.work().finally(()=>{this.active=undefined;});return this.active;}
  private async save(h:House,check:StockCheck,phase:string,records:KitchenRecord[]=[]){
    await commitHouse(this.store,h,h.id,`${check.id}:${phase}`,[{...check,version:check.version+1},...records],{inventoryVersion,inventoryPhase:phase});
  }
  private async work(){
    const homes=new Set(this.store.events.filter(e=>e.kind==='kitchen_commit').map(e=>String(e.householdId)));
    for(const home of homes){
      const ids=household(this.store.events,home)!.records.filter(r=>r.kind==='check' && ['awaiting_delivery','checking','finalizing','summary_ready'].includes(r.status)).map(r=>r.id);
      for(const checkId of ids){
        const h=household(this.store.events,home)!,check=h.records.find((r):r is StockCheck=>r.kind==='check' && r.id===checkId)!;
        const now=new Date(this.roles.now()).toISOString(),owner=this.roles.active('owner',home),cook=this.roles.active('cook',home);
        if(owner?.bindingKey!==check.ownerBinding || cook?.bindingKey!==check.cookBinding){await this.save(h,{...check,status:'cancelled',reason:'binding_changed'},'cancelled');continue;}
        if(check.status==='awaiting_delivery'){
          const notice=h.records.find((r):r is Notice=>r.kind==='notice' && r.id===check.noticeId);
          if(!notice || notice.purpose!=='checklist' || notice.checkId!==check.id)throw new Error('Timed checklist association missing.');
          const result=this.store.events.find(e=>e.kind==='kitchen_send_result' && e.key===`${notice.id}:audio`);
          const completed=this.store.events.find(e=>e.kind==='kitchen_notice_complete' && e.key===notice.id);
          if(completed && (!result || result.status!=='accepted' || !result.messageId)) {await this.save(h,{...check,status:'blocked',reason:'checklist_audio_unconfirmed'},'blocked');continue;}
          if(!result?.messageId)continue;
          const deliveries=this.store.events.filter(e=>e.kind==='message_status' && e.phoneNumberId===notice.phoneNumberId &&
            (e.status as {id?:string;status?:string})?.id===result.messageId && (e.status as {status:string}).status==='delivered')
            .map(e=>Number((e.status as {timestamp:string}).timestamp)*1000).filter(t=>Number.isFinite(t) && t>=Date.parse(check.createdAt)-60000 && t<=this.roles.now()+60000);
          if(!deliveries.length)continue;
          const startedAt=new Date(Math.min(...deliveries)).toISOString();
          await this.save(h,{...check,status:'checking',startedAt,deadline:new Date(Date.parse(startedAt)+check.durationSeconds*1000).toISOString()},'anchored');continue;
        }
        if(check.status==='checking' && this.roles.now()>=Date.parse(check.deadline!)){
          const late=h.records.filter((r):r is StockInput=>r.kind==='stock_input' && r.checkId===check.id && r.status==='recorded' && Date.parse(r.receivedAt)>=Date.parse(check.deadline!))
            .map(r=>({...r,version:r.version+1,status:'late' as const}));
          await this.save(h,{...check,status:'finalizing',acceptedKeys:acceptedBefore(this.store.events,home,check)},'frozen',late);continue;
        }
        if(check.status==='finalizing'){
          if(check.acceptedKeys!.some(k=>inputOutcome(this.store.events,k)==='pending'))continue;
          const snapshot=buildShopping(h,check,this.store.events,now);
          if(snapshot.text.length>3800){await this.save(h,{...check,status:'blocked',reason:'summary_too_long'},'oversize',[snapshot]);continue;}
          const cycle=h.records.find((r):r is Cycle=>r.kind==='cycle' && r.id===check.cycleId)!;
          const notice:Notice={id:id('final-notice',check.id),kind:'notice',version:1,status:'queued',purpose:'shopping',checkId:check.id,snapshotId:snapshot.id,
            cycleId:cycle.id,cycleVersion:cycle.version,recipientRole:'owner',recipient:owner.identity,binding:owner.bindingKey,text:snapshot.text,speech:snapshot.text,voice:false,
            source:check.source,phoneNumberId:this.roles.configuration().phoneNumberId,createdAt:now,renderDate:localDate(now,cycle.rules.timezone)};
          await this.save(h,{...check,status:'summary_ready',snapshotId:snapshot.id,summaryNoticeId:notice.id},'summary',[snapshot,notice]);continue;
        }
        if(check.status==='summary_ready'){
          const outcome=this.store.events.find(e=>e.kind==='kitchen_notice_complete' && e.key===check.summaryNoticeId);
          if(outcome)await this.save(h,{...check,status:outcome.status==='accepted'?'summary_sent':'blocked',reason:outcome.status==='accepted'?undefined:'summary_delivery_unconfirmed'},'delivery');
        }
      }
    }
  }
}
