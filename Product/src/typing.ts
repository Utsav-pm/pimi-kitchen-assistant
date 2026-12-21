import type {JournalEvent} from './journal.ts';
import type {ParticipantRoles} from './participants.ts';
import {sendTyping,sendRead} from './meta.ts';
import type {SendResult} from './meta.ts';

type Activity={event:JournalEvent;started:number;last:number;busy:boolean;disabled:boolean;controller?:AbortController};
// Transport cadence only; these numbers never decide conversation wording or household actions.
export const typingRefreshMs=20000;
export const typingMaximumMs=5*60*1000;
export const readReceiptPolicy='per-processed-message-v1';
export class TypingActivity {
  readonly roles:ParticipantRoles;readonly send:typeof sendTyping;
  readonly read:typeof sendRead;
  private activities=new Map<string,Activity>();
  private inFlight=new Set<Promise<void>>();
  private readInFlight=new Map<string,Promise<void>>();
  private closed=false;
  private timer:ReturnType<typeof setInterval>;
  constructor(roles:ParticipantRoles,send=sendTyping,read=sendRead){
    this.roles=roles;this.send=send;this.read=read;
    this.timer=setInterval(()=>this.tick(),1000);this.timer.unref();
  }
  begin(event:JournalEvent):()=>void {
    if(this.closed||!this.eligible(event))return ()=>{};
    const binding=String(event.participantBinding);
    this.finish(binding);
    const activity:Activity={event,started:this.roles.now(),last:-Infinity,busy:false,disabled:false};
    this.activities.set(binding,activity);this.tick();
    return ()=>{if(this.activities.get(binding)===activity)this.finish(binding);};
  }
  finish(binding:string){const a=this.activities.get(binding);if(a){this.activities.delete(binding);a.controller?.abort();}}
  acknowledge(events:JournalEvent[]):void {
    if(this.closed)return;
    for(const event of events){
      if(!event.key||!this.eligible(event)||this.roles.store.has('reply_complete',event.key))continue;
      const key=`${event.key}:read`;
      // The attempt is durable before the request. Unknown/failed outcomes are not replayed.
      if(this.readInFlight.has(key)||this.roles.store.has('read_receipt_attempt',key)||this.roles.store.has('read_receipt_result',key))continue;
      const job=this.markRead(event,key).catch(()=>{/* Optional receipt/persistence failure cannot block a reply. */})
        .finally(()=>{this.readInFlight.delete(key);});
      this.readInFlight.set(key,job);
    }
  }
  private async markRead(event:JournalEvent,key:string){
    const evidence={key,sourceKey:event.key,householdId:event.householdId,participantRole:event.participantRole,
      participantBinding:event.participantBinding,policy:readReceiptPolicy};
    await this.roles.store.append({kind:'read_receipt_attempt',...evidence,attempt:1});
    let result:SendResult;
    if(!this.eligible(event))result={status:'failed',reason:'invalid_configuration'};
    else try{result=await this.read(this.roles.configuration(),(event.message as {id:string}).id);}
    catch{result={status:'unknown',reason:'network_error'};}
    await this.roles.store.append({kind:'read_receipt_result',...evidence,...result});
  }
  private eligible(event:JournalEvent){
    if(event.wake||event.kind!=='message_received'||!event.participantBinding||!this.roles.isCurrent(event))return false;
    const message=event.message as {id?:string;timestamp?:string;type?:string};
    const age=this.roles.now()-Number(message.timestamp)*1000;
    return ['text','audio','interactive','image','video'].includes(message.type||'')&&typeof message.id==='string'&&message.id.startsWith('wamid.')&&
      Number.isFinite(age)&&age>=-60000&&age<24*60*60*1000;
  }
  tick(){
    for(const [binding,a] of this.activities){
      const now=this.roles.now();
      if(!this.eligible(a.event)||now-a.started>=typingMaximumMs){this.finish(binding);continue;}
      if(a.busy||a.disabled||now-a.last<typingRefreshMs)continue;
      a.busy=true;a.last=now;a.controller=new AbortController();
      const job=this.pulse(a).catch(()=>{a.disabled=true;}).finally(()=>{a.busy=false;this.inFlight.delete(job);});
      this.inFlight.add(job);
    }
  }
  private async pulse(a:Activity){
    const message=a.event.message as {id:string};
    // Optional feedback cannot block inference, delivery or the webhook acknowledgement.
    const result=await this.send(this.roles.configuration(),message.id,fetch,a.controller!.signal);
    if(result.status!=='accepted')a.disabled=true; // No endless API-error retries during a turn.
    await this.roles.store.append({kind:'typing_result',sourceKey:a.event.key,householdId:a.event.householdId,
      participantRole:a.event.participantRole,participantBinding:a.event.participantBinding,...result});
  }
  async close(){this.closed=true;clearInterval(this.timer);for(const key of this.activities.keys())this.finish(key);
    await Promise.allSettled([...this.inFlight,...this.readInFlight.values()]);}
}
