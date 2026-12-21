import {randomUUID} from 'node:crypto';
import type {EventStore} from './store.ts';
import type {JournalEvent} from './journal.ts';
import type {ParticipantBinding,ParticipantRoles,IncomingIdentity} from './participants.ts';
import {sendChoices} from './meta.ts';
import {householdActive} from './owner-maintenance.ts';

type Message=IncomingIdentity & {id:string;context?:{id?:string};reaction?:{message_id?:string};interactive?:{button_reply?:{id:string};list_reply?:{id:string}}};
type Option={id:string;title:string;home:string;binding:string};
type Pending=JournalEvent & {message:Message;options:Option[];phoneNumberId:string;wabaId:string};
export type RouteResult={handled:true}|{participant:Record<string,unknown>}|undefined;

// No model interprets household identity. Input is assigned only by a trusted quote
// or a recipient-bound native choice; all other shared-cook input stays unassigned.
export class HouseholdRouting {
  workEnabled=()=>true;
  private active?:Promise<void>;
  private queue:Promise<unknown>=Promise.resolve();
  readonly store:EventStore;readonly roles:ParticipantRoles;readonly send:typeof sendChoices;
  constructor(store:EventStore,roles:ParticipantRoles,send=sendChoices){this.store=store;this.roles=roles;this.send=send;}
  get running(){return !!this.active;}
  route(message:Message):Promise<RouteResult>{
    const result=this.queue.then(()=>this.resolve(message));this.queue=result.catch(()=>{});return result;
  }
  private fresh(message:Message):boolean {
    const at=Number(message.timestamp)*1000,now=this.roles.now();
    return Number.isFinite(at)&&at>0&&at<=now+60000&&now-at<24*60*60*1000;
  }
  private optionsCurrent(input:Pending):boolean {
    const config=this.roles.configuration();
    return input.phoneNumberId===config.phoneNumberId&&input.wabaId===config.wabaId&&this.fresh(input.message)&&input.options.every(o=>{
      const b=this.roles.resolve(input.message.from,o.home);return b?.role==='cook'&&b.bindingKey===o.binding;
    });
  }
  private quoted(message:Message):ParticipantBinding|undefined {
    const id=message.context?.id||message.reaction?.message_id;if(!id)return;
    const matches=this.store.events.filter(e=>e.kind==='coordination_send_result'&&e.status==='accepted'&&e.messageId===id).flatMap(result=>{
      const attempt=this.store.events.find(e=>e.kind==='coordination_send_attempt'&&e.key===result.key);
      if(!attempt||attempt.recipient!==message.from||attempt.phoneNumberId!==this.roles.configuration().phoneNumberId)return [];
      const binding=this.roles.resolve(message.from,String(attempt.householdId));
      return binding?.role==='cook'&&binding.bindingKey===attempt.participantBinding?[binding]:[];
    });
    return matches.length===1?matches[0]:undefined;
  }
  private async resolve(message:Message):Promise<RouteResult>{
    const choice=message.interactive?.button_reply?.id||message.interactive?.list_reply?.id;
    if(choice?.startsWith('pimi-home:')){
      const input=this.store.events.find(e=>e.kind==='household_route_input'&&(e.options as Option[]).some(o=>o.id===choice)) as Pending|undefined;
      if(!input||input.message.from!==message.from||!this.optionsCurrent(input)||!this.fresh(message))return {handled:true};
      const result=this.store.events.find(e=>e.kind==='household_route_prompt_result'&&e.key===input.key);
      if(result?.status!=='accepted'||!result.messageId||message.context?.id!==result.messageId)return {handled:true};
      const selected=input.options.find(o=>o.id===choice)!;
      // The source itself is the durable reservation. A later choice cannot move it.
      const old=this.store.events.find(e=>e.kind==='message_received'&&e.key===input.key);
      if(!old){
        const participant=this.roles.stamp(input.message,selected.home);
        if(!participant||participant.participantBinding!==selected.binding)return {handled:true};
        await this.store.append({kind:'message_received',key:input.key,message:input.message,phoneNumberId:input.phoneNumberId,wabaId:input.wabaId,...participant,routingInputKey:input.key,routingChoiceId:choice});
      }
      if(!this.store.has('household_route_resolved',input.key!))await this.store.append({kind:'household_route_resolved',key:input.key,householdId:old?.householdId||selected.home,selectionMessageId:message.id});
      return {handled:true};
    }
    // Reducing two homes to one must not reinterpret a quote from the archived
    // home as a new instruction for the remaining household.
    const quote=message.context?.id||message.reaction?.message_id;
    if(quote&&this.store.events.some(e=>e.kind==='coordination_send_result'&&e.status==='accepted'&&e.messageId===quote&&this.store.events.some(a=>a.kind==='coordination_send_attempt'&&a.key===e.key&&a.recipient===message.from&&!householdActive(this.store.events,String(a.householdId))))){
      await this.store.append({kind:'household_route_rejected',key:`${this.roles.configuration().phoneNumberId}:${message.id}`,reason:'household_inactive'});return {handled:true};
    }
    if(!this.roles.isSharedCook(message.from))return;
    const config=this.roles.configuration(),key=`${config.phoneNumberId}:${message.id}`;
    if(this.store.has('household_route_input',key))return {handled:true};
    if(!this.fresh(message)||!['text','audio','interactive','image','video','reaction'].includes(message.type))return {handled:true};
    const quoted=this.quoted(message);
    if(quoted){const participant=this.roles.stamp(message,quoted.householdId);return participant?{participant}:{handled:true};}
    if(message.type==='reaction')return {handled:true};
    const bindings=this.roles.readyBindings(message.from);
    if(bindings.length>10)return {handled:true};
    const options=bindings.map(b=>({id:`pimi-home:${randomUUID()}`,title:this.roles.householdLabel(b.householdId),home:b.householdId,binding:b.bindingKey}));
    await this.store.append({kind:'household_route_input',key,phoneNumberId:config.phoneNumberId,wabaId:config.wabaId,message,options});
    return {handled:true};
  }
  tick():Promise<void>{
    if(!this.active)this.active=this.work().finally(()=>{this.active=undefined;});return this.active;
  }
  private async work(){
    for(const raw of this.store.events.filter(e=>e.kind==='household_route_input')){
      const input=raw as Pending,key=input.key!;
      if(!this.workEnabled())return;
      if(this.store.has('message_received',key)||this.store.has('household_route_expired',key))continue;
      if(!this.optionsCurrent(input)){await this.store.append({kind:'household_route_expired',key,reason:'input_or_membership_expired'});continue;}
      if(this.store.has('household_route_prompt_attempt',key))continue;
      const reservation=randomUUID();
      const attempt=await this.store.append({kind:'household_route_prompt_attempt',key,reservation});
      if(attempt.reservation!==reservation)continue;
      if(!this.workEnabled()||!this.optionsCurrent(input))continue;
      let result;try{result=await this.send(this.roles.configuration(),input.message.from,'Which household is this message for?\nयह संदेश किस घर के लिए है?',input.options.map(({id,title})=>({id,title})),undefined,input.message.id);}
      catch{result={status:'unknown' as const,reason:'network_error' as const};}
      await this.store.append({kind:'household_route_prompt_result',key,...result});
    }
  }
}
