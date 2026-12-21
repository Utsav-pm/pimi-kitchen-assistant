import type {EventStore} from './store.ts';
import type {ParticipantRoles} from './participants.ts';
import type {VoiceReply} from './voice-reply.ts';
import {agentState,agentHash} from './agent-state.ts';
import type {MessageDraft} from './agent-state.ts';
import {sendText,sendAudio,sendButtons} from './meta.ts';
import {taskContentHash,buttonFingerprint} from './agent-tools.ts';
import {household,localDate} from './households.ts';
import type {ThreadLink,ThreadAnswer} from './coordination-threads.ts';
import {cookTaskContactAllowed} from './cook-communication.ts';
import {participantPreferences} from './participant-preferences.ts';
import {memoryApplicable} from './learned-memory.ts';
import {randomUUID} from 'node:crypto';

export class AgentDelivery {
  homeEnabled:(home:string)=>boolean=()=>true;
  workEnabled:()=>boolean=()=>true;
  private active?:Promise<void>;readonly store:EventStore;readonly roles:ParticipantRoles;readonly voice:Pick<VoiceReply,'prepareNotice'>;
  readonly text:typeof sendText;readonly audio:typeof sendAudio;readonly buttons:typeof sendButtons;
  constructor(store:EventStore,roles:ParticipantRoles,voice:Pick<VoiceReply,'prepareNotice'>,text=sendText,audio=sendAudio,buttons=sendButtons){
    this.store=store;this.roles=roles;this.voice=voice;this.text=text;this.audio=audio;this.buttons=buttons;
  }
  get running(){return !!this.active;}
  drain(){if(!this.active){if(!this.workEnabled())return Promise.resolve();this.active=this.work().finally(()=>{this.active=undefined;});}return this.active;}
  private async work(){
    const homes=new Set(this.roles.bindings().map(b=>b.householdId).filter(this.homeEnabled));
    for(const home of homes)for(const message of agentState(this.store.events,home)?.records.filter((r):r is MessageDraft=>r.kind==='message')||[]){
      if(!this.workEnabled())return;
      if(this.store.has('coordination_delivery',message.id))continue;
      if(this.store.pending().some(e=>e.householdId===home))continue; // Let already-received corrections update the state before dispatch.
      if(this.roles.pendingHouseholdSelection(this.roles.active(message.recipientRole,home)?.identity||''))continue;
      const commit=this.store.events.find(e=>e.kind==='coordination_commit'&&e.householdId===home&&(e.records as MessageDraft[]).some(r=>r.id===message.id));
      if(!commit)throw new Error('unreviewed_outbox_message');
      const valid=()=>{const target=this.roles.active(message.recipientRole,home),state=agentState(this.store.events,home);const task=message.taskId?state?.records.find(r=>r.id===message.taskId):undefined;
        const now=new Date(this.roles.now()).toISOString(),preferences=participantPreferences(state?.records||[],this.roles,home,message.recipientRole,now,message.taskId);
        const dependencies=(message.dataDependencies as {id:string;hash:string}[]|undefined)||[];
        const menus=(message.buttons as any[]).filter(b=>b.action==='select_meal');
        const directContext=message.contextThreadId?state?.records.find(r=>r.kind==='thread'&&r.id===message.contextThreadId):undefined;
        return !this.store.pending().some(e=>e.householdId===home)&&(!message.renderDate||message.renderDate===localDate(new Date(this.roles.now()).toISOString(),household(this.store.events,home)?.rules.timezone||'UTC'))&&
           (!message.preferenceSnapshot||agentHash(message.preferenceSnapshot)===agentHash(preferences))&&
           (preferences.contact!=='no_followup'||message.directReply===true)&&
           (message.memoryVersions as {id:string;version:number}[]||[]).every(ref=>state?.records.some(r=>r.id===ref.id&&r.version===ref.version&&memoryApplicable(r,state.records,this.roles,home,
             (this.store.events.find(e=>e.kind==='message_received'&&e.key===message.sourceKey)?.participantRole||message.recipientRole) as 'owner'|'cook',now,message.taskId)))&&
           !!target&&target.bindingKey===message.binding&&this.roles.window(target).open&&(!message.taskContentHash||!!task&&message.taskContentHash===taskContentHash(task))&&
           (message.recipientRole!=='cook'||!task||cookTaskContactAllowed(task,message.purpose))&&
           (!message.contextThreadId||!!directContext&&directContext.status!=='cancelled'&&directContext.responderBinding===message.binding&&!(directContext.answers as ThreadAnswer[]||[]).at(-1)?.complete)&&
           dependencies.every(d=>state?.records.some(r=>r.id===d.id&&agentHash(r)===d.hash))&&
           ((message.threadLinks as ThreadLink[])||[]).every(link=>{const thread=state?.records.find(r=>r.kind==='thread'&&r.id===link.threadId);
             return !!thread&&thread.status!=='cancelled'&&(!thread.expiresOn||String(thread.expiresOn)>=localDate(new Date(this.roles.now()).toISOString(),household(this.store.events,home)?.rules.timezone||'UTC'))&&
               this.roles.active(thread.requesterRole as 'owner'|'cook',home)?.bindingKey===thread.requesterBinding&&this.roles.active(thread.responderRole as 'owner'|'cook',home)?.bindingKey===thread.responderBinding&&
               (link.kind!=='answer'||(thread.answers as ThreadAnswer[]||[]).at(-1)?.version===link.answerVersion)&&
               (link.kind!=='answer'||(thread.cookDeferral as any)?.status!=='deferred'||(thread.cookDeferral as any)?.answerVersion!==link.answerVersion)&&
               (link.kind!=='question'||!(thread.answers as ThreadAnswer[]||[]).at(-1)?.complete);})&&
          menus.every(b=>state?.records.some(r=>r.id===b.targetId&&b.fingerprint===buttonFingerprint(r,b.action,b.value,state.records)));};
      if(!valid()){await this.store.append({kind:'coordination_delivery',key:message.id,householdId:home,status:'blocked',reason:'recipient_binding_or_window'});continue;}
      let failed=false;
      for(const part of (message.media|| (message.recipientRole==='cook'?'text_audio':'text'))==='text_audio'?['text','audio']:['text']){
        const key=`${message.id}:${part}`;const old=this.store.events.find(e=>e.kind==='coordination_send_result'&&e.key===key);
        if(old){if(old.status!=='accepted')failed=true;continue;}
        if(this.store.has('coordination_send_attempt',key)){await this.store.append({kind:'coordination_send_result',key,status:'unknown',reason:'interrupted_send'});failed=true;continue;}
        if(this.roles.pendingHouseholdSelection(this.roles.active(message.recipientRole,home)?.identity||''))return;
        if(!valid()){failed=true;break;}
        let audio:{mediaId:string;artifactId:string}|undefined;
        if(part==='audio'){
          try{audio=await this.voice.prepareNotice(message.id,`in:${message.sourceKey}`,message.text);}
          catch{await this.store.append({kind:'coordination_media_failed',key:message.id,householdId:home,sourceKey:message.sourceKey});failed=true;break;}
          if(this.roles.pendingHouseholdSelection(this.roles.active(message.recipientRole,home)?.identity||''))return;
          if(!valid()){failed=true;break;}
        }
        const target=this.roles.active(message.recipientRole,home)!;const config=this.roles.configuration();
        const transportText=this.roles.labelledText(target,message.text);
        const reservation=randomUUID();
        const attempt=await this.store.append({kind:'coordination_send_attempt',key,reservation,householdId:home,sourceKey:message.sourceKey,recipient:target.identity,
           participantRole:message.recipientRole,participantBinding:message.binding,phoneNumberId:config.phoneNumberId,part,text:part==='text'?transportText:undefined,
           ...(part==='text'&&message.buttons.length?{buttons:message.buttons.map(({id,title})=>({id,title}))}:{}),audioArtifactId:audio?.artifactId,mediaId:audio?.mediaId,attempt:1});
        if(attempt.reservation!==reservation)return; // Another dispatcher owns the durable part reservation.
        let result;try{result=part==='audio'?await this.audio(config,target.identity,audio!.mediaId,undefined,this.roles.isSharedCook(target.identity)?String(this.store.events.find(e=>e.kind==='coordination_send_result'&&e.key===`${message.id}:text`)?.messageId||'')||undefined:undefined):message.buttons.length?
          await this.buttons(config,target.identity,transportText,message.buttons.map(({id,title})=>({id,title}))):await this.text(config,target.identity,transportText);}
        catch{result={status:'unknown' as const,reason:'network_error' as const};}
        await this.store.append({kind:'coordination_send_result',key,householdId:home,sourceKey:message.sourceKey,...result});if(result.status!=='accepted')failed=true;
      }
      await this.store.append({kind:'coordination_delivery',key:message.id,householdId:home,status:failed?'incomplete':'accepted'});
    }
  }
}
