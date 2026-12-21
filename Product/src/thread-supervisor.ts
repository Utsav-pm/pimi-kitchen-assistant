import type {EventStore} from './store.ts';
import type {ParticipantRoles} from './participants.ts';
import type {Coordinator} from './coordinator.ts';
import {agentState} from './agent-state.ts';
import {household,localDate} from './households.ts';
import {threadProgress,threadFingerprint,linkedMessages,messageProgress} from './coordination-threads.ts';
import type {ThreadAnswer} from './coordination-threads.ts';
import {participantPreferences} from './participant-preferences.ts';

// No model, speech or send adapter here. All conversational work goes back through Coordinator.
export class ThreadSupervisor{
  homeEnabled:(home:string)=>boolean=()=>true;
  workEnabled:()=>boolean=()=>true;
  private active?:Promise<void>;private lastScan='';
  readonly store:EventStore;readonly roles:ParticipantRoles;readonly coordinator:Pick<Coordinator,'handle'>;
  constructor(store:EventStore,roles:ParticipantRoles,coordinator:Pick<Coordinator,'handle'>){this.store=store;this.roles=roles;this.coordinator=coordinator;}
  get running(){return !!this.active;}
  tick(){if(!this.active){if(!this.workEnabled()){this.lastScan='';return Promise.resolve();}this.active=this.work().finally(()=>{this.active=undefined;});}return this.active;}
  private async work(){
    const homes=[...new Set(this.roles.bindings().map(b=>b.householdId).filter(this.homeEnabled))];
    const scan=`${this.store.events.length}:${homes.map(home=>localDate(new Date(this.roles.now()).toISOString(),household(this.store.events,home)?.rules.timezone||'UTC')).join(',')}`;if(scan===this.lastScan)return;this.lastScan=scan;
    for(const home of homes){
      if(this.store.pending().some(e=>e.householdId===home))continue;
      const state=agentState(this.store.events,home);if(!state)continue;
      const today=localDate(new Date(this.roles.now()).toISOString(),household(this.store.events,home)?.rules.timezone||'UTC');
      const bindings={owner:this.roles.active('owner',home)?.bindingKey,cook:this.roles.active('cook',home)?.bindingKey};
      for(const thread of state.records.filter(r=>r.kind==='thread')){
        if(!this.workEnabled()){this.lastScan='';return;}
        let progress=threadProgress(thread,state.records,this.store.events,today,bindings);
        const answers=thread.answers as ThreadAnswer[]||[],answer=answers.at(-1);
        const requestIndex=this.store.events.findIndex(e=>e.kind==='message_received'&&e.key===thread.sourceKey&&e.householdId===home);
        const assessed=new Set((thread.assessments as {sourceKeys:string[]}[]||[]).flatMap(a=>a.sourceKeys));
        const responses=(requestIndex<0?[]:this.store.events.slice(requestIndex+1)).filter(e=>e.kind==='message_received'&&e.householdId===home&&e.participantBinding===thread.responderBinding&&!!e.key);
        const requester=this.roles.active(thread.requesterRole as 'owner'|'cook',home),responder=this.roles.active(thread.responderRole as 'owner'|'cook',home);
        if(progress.phase==='answer_ready'&&(!requester||!this.roles.window(requester).open))progress={...progress,phase:'blocked',reason:'requester_window_closed'};
        if(progress.phase==='answer_ready'&&participantPreferences(state.records,this.roles,home,thread.requesterRole as 'owner'|'cook',new Date(this.roles.now()).toISOString(),thread.taskId as string|null).contact==='no_followup')progress={...progress,phase:'waiting_contact',reason:'explicit_no_followup'};
        const key=`${thread.id}:progress:${thread.version}:${threadFingerprint(progress)}`;
        if(!this.store.has('coordination_thread_progress',key))await this.store.append({kind:'coordination_thread_progress',key,threadId:thread.id,householdId:home,...progress});
        if(['resolved','cancelled','expired','blocked','waiting_contact'].includes(progress.phase))continue;
        const task=state.records.find(r=>r.kind==='task'&&r.id===thread.taskId);
        let sourceKeys:string[]=[],reason='';
        if(progress.phase==='answer_ready'&&answer){sourceKeys=answer.sourceKeys;reason='answer_not_returned';}
        else if(thread.expectsResponse){
          const candidates=responses.filter(e=>this.store.has('reply_complete',e.key!)&&!assessed.has(e.key!)).filter(e=>{
            if(!task?.date||String(task.date)>=today)return true;
            const quoted=(e.message as any)?.context?.id;
            return !!quoted&&linkedMessages(state.records,thread.id).some(m=>this.store.events.some(s=>s.kind==='coordination_send_result'&&s.messageId===quoted&&String(s.key).startsWith(`${m.id}:`)));
          });
          sourceKeys=candidates.slice(0,6).map(e=>e.key!);if(sourceKeys.length)reason='response_not_linked';
        }
        if(!sourceKeys.length&&['question_blocked','relay_blocked','notification_pending'].includes(progress.phase)){
          const kind=progress.phase==='relay_blocked'?'answer':thread.expectsResponse?'question':'notice';
          const messages=linkedMessages(state.records,thread.id,kind,kind==='answer'?answer?.version:0);
          const target=kind==='answer'?requester:responder;
          // Only a definitely unsent, window-blocked request can be regenerated; uncertain sends need review.
          if(target&&this.roles.window(target).open&&messages.length&&messages.every(m=>{const p=messageProgress(m,this.store.events);return p.status==='blocked'&&!p.attempted;})){
            sourceKeys=kind==='answer'&&answer?answer.sourceKeys:[String(thread.sourceKey)];reason='unsent_thread_message_now_possible';
          }
        }
        if(!sourceKeys.length)continue;
        const source=this.store.events.find(e=>e.kind==='message_received'&&e.key===sourceKeys.at(-1)&&e.householdId===home);
        if(!source||!this.roles.isCurrent(source))continue;
        const attemptKey=`${thread.id}:supervise:${reason}:${threadFingerprint({sourceKeys,answerVersion:answer?.version||0,requesterBinding:thread.requesterBinding,responderBinding:thread.responderBinding})}`;
        if(this.store.has('thread_supervisor_attempt',attemptKey))continue;
        await this.store.append({kind:'thread_supervisor_attempt',key:attemptKey,threadId:thread.id,householdId:home,reason,sourceKeys});
        try{
          await this.coordinator.handle({...source,agentRunKey:attemptKey,wake:{threadId:thread.id,taskId:thread.taskId||null,threadSourceKeys:sourceKeys,
            recipientRole:thread.requesterRole,purpose:reason,instruction:'Inspect this open coordination obligation. Link a real answer and return it, or record an unrelated/ambiguous assessment. Do not re-acknowledge an already processed source by habit. Only the conversational coordinator drafts messages.'}});
          const after=agentState(this.store.events,home),updated=after?.records.find(r=>r.id===thread.id);
          const assessed=updated&&(updated.assessments as {sourceKeys:string[]}[]||[]).some(a=>sourceKeys.every(k=>a.sourceKeys.includes(k)));
          const pending=updated&&after?threadProgress(updated,after.records,this.store.events,today,bindings):null;
          const unresolved=reason==='response_not_linked'?!assessed:reason==='answer_not_returned'?pending?.phase==='answer_ready':pending?.phase===progress.phase;
          await this.store.append({kind:'thread_supervisor_result',key:attemptKey,threadId:thread.id,householdId:home,status:unresolved?'requires_review':'coordinator_processed',...(unresolved?{reason:'coordination_obligation_unresolved'}:{})});
        }catch(error){await this.store.append({kind:'thread_supervisor_result',key:attemptKey,threadId:thread.id,householdId:home,status:'requires_review',reason:error instanceof Error&&/^[a-z_]+$/.test(error.message)?error.message:'supervisor_turn_failed'});}
        // Re-read state on the next event-triggered pass; never act on a pre-turn snapshot twice.
        return;
      }
    }
  }
}
