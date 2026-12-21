import type {EventStore} from './store.ts';
import type {ParticipantRoles} from './participants.ts';
import type {Coordinator} from './coordinator.ts';
import {agentState} from './agent-state.ts';

export class AgentReminders{
  homeEnabled:(home:string)=>boolean=()=>true;
  workEnabled:()=>boolean=()=>true;
  private active?:Promise<void>;
  constructor(privateStore:EventStore,privateRoles:ParticipantRoles,privateAgent:Pick<Coordinator,'handle'>){this.store=privateStore;this.roles=privateRoles;this.agent=privateAgent;}
  readonly store:EventStore;readonly roles:ParticipantRoles;readonly agent:Pick<Coordinator,'handle'>;
  get running(){return !!this.active;}
  tick(){if(!this.active){if(!this.workEnabled())return Promise.resolve();this.active=this.work().finally(()=>{this.active=undefined;});}return this.active;}
   private async work(){for(const home of new Set(this.roles.bindings().map(b=>b.householdId).filter(this.homeEnabled))){
    if(this.store.pending().some(e=>e.householdId===home))continue;
    const state=agentState(this.store.events,home);if(!state)continue;
    for(const reminder of state.records.filter(r=>r.kind==='reminder'&&r.status==='scheduled'&&Date.parse(String(r.dueAt))<=this.roles.now())){
      if(!this.workEnabled())return;
      if(this.store.has('coordination_wake_result',reminder.id))continue;
      const task=state.records.find(r=>r.kind==='task'&&r.id===reminder.taskId);
      if(!task||['completed','cancelled'].includes(task.status)){await this.store.append({kind:'coordination_wake_result',key:reminder.id,householdId:home,status:'no_longer_needed'});continue;}
      const source=this.store.events.find(e=>e.kind==='message_received'&&e.key===reminder.sourceKey&&e.householdId===home);
      if(!source){await this.store.append({kind:'coordination_wake_result',key:reminder.id,householdId:home,status:'source_unavailable'});continue;}
      try{await this.agent.handle({...source,agentRunKey:`wake:${reminder.id}`,wake:{taskId:task.id,recipientRole:reminder.recipientRole,purpose:reminder.purpose,dueAt:reminder.dueAt}});
        await this.store.append({kind:'coordination_wake_result',key:reminder.id,householdId:home,status:'processed'});
      }catch(error){if(error instanceof Error&&error.message==='new_input_received_replan')continue;
        await this.store.append({kind:'coordination_wake_result',key:reminder.id,householdId:home,status:'failed_requires_review'});}
    }
  }}
}
