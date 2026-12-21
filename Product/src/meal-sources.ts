import type {EventStore} from './store.ts';
import type {ParticipantRoles} from './participants.ts';
import {MealResearch,publicUrl} from './meal-research.ts';
import {MealWorkspace,commitMeal,fingerprint,recordsOf,stateOf,sourceFrom} from './meal-domain.ts';
import type {MealState,SourceJob} from './meal-domain.ts';
import {youtubeLink} from './youtube-source.ts';
import {VoiceError} from './media.ts';
import {sessionUsable} from './meal-sessions.ts';
import type {SessionSource} from './meal-sessions.ts';

// An outgoing acknowledgement and operational timestamps do not change recipe intent.
// Any actual profile, recipe, memory or meal change invalidates automatic continuation.
const canonical=(value:unknown):unknown=>Array.isArray(value)?value.map(canonical):value&&typeof value==='object'?Object.fromEntries(Object.entries(value).sort(([a],[b])=>a.localeCompare(b)).map(([key,item])=>[key,canonical(item)])):value;
export function sourceContext(state:MealState):string{
  return fingerprint(canonical(Object.values(state.records).filter(r=>!['outgoing','source_job','opportunity'].includes(r.kind)).map(r=>{
    const {version,source,updatedAt,...value}=r;
    if(value.kind==='meal'){const {question,nextActor,wakeAt,wakeSource,...meal}=value;return meal;}
    return value;
  }).sort((a,b)=>a.id.localeCompare(b.id))));
}
export function stageSource(ws:MealWorkspace,operation:SourceJob['operation'],input:string):SourceJob{
  if(operation==='inspect'){publicUrl(input);if(input.length>2000)throw Error('source_url_too_long');input=youtubeLink(input)?.url||input;}
  else if(operation==='video'||operation==='image'){if(!/^[a-zA-Z0-9_-]{1,200}$/.test(input))throw Error('invalid_media_id');}
  else{if(input.length>240)throw Error('recipe_query_too_long');if(!input.trim()||/@|\b\d{7,}\b|https?:/i.test(input))throw Error('use_nonprivate_recipe_query');}
  const id=`meal-source:${fingerprint([ws.state.home,ws.source.binding,ws.source.key,operation,input]).slice(0,32)}`;
  const old=ws.state.records[id];if(old?.kind==='source_job')return old;
  if(recordsOf(ws.state,'source_job').filter(j=>j.requestSource===ws.source.key&&j.binding===ws.source.binding).length>=4)throw Error('source_request_limit');
  if(recordsOf(ws.state,'source_job').filter(j=>j.binding===ws.source.binding&&j.status==='queued').length>=4)throw Error('source_jobs_pending');
  return ws.put({id,kind:'source_job',version:0,source:'',updatedAt:'',binding:ws.source.binding,role:ws.source.role,requestSource:ws.source.key,requestText:ws.source.text,operation,input,contextHash:'',status:'queued',result:null});
}
export function sourceCurrent(job:Pick<SourceJob,'requestSource'|'binding'|'contextHash'>,store:EventStore,roles:ParticipantRoles,home:string):boolean{
  const source=store.events.find(e=>e.kind==='message_received'&&e.key===job.requestSource&&e.householdId===home);
  if(!source||!roles.isCurrent(source)||source.participantBinding!==job.binding)return false;
  const state=stateOf(store,home);
  if((job as SessionSource).sessionId&&!sessionUsable(state,(job as SessionSource).sessionId,new Date(roles.now()).toISOString()))return false;
  if(sourceContext(state)!==job.contextHash||recordsOf(state,'memory').some(m=>m.status==='forgotten'&&m.support.includes(job.requestSource)))return false;
  const index=store.events.indexOf(source);
  return !store.events.slice(index+1).some(e=>e.kind==='message_received'&&e.householdId===home&&e.participantBinding===job.binding);
}

export class MealSources{
  sessionOnly=false;
  workEnabled=()=>true;homeEnabled:(home:string)=>boolean=()=>true;
  readonly store:EventStore;readonly roles:ParticipantRoles;readonly research:MealResearch;
  inspectVideo?:(job:SourceJob,signal:AbortSignal)=>Promise<unknown>;
  inspectImage?:(job:SourceJob,signal:AbortSignal)=>Promise<unknown>;
  private lanes=new Map<string,Promise<void>>();private controllers=new Set<AbortController>();
  constructor(store:EventStore,roles:ParticipantRoles,research:MealResearch){this.store=store;this.roles=roles;this.research=research;}
  get running(){return this.lanes.size>0;}
  stop(){for(const controller of this.controllers)controller.abort();}
  async drain(){
    if(!this.workEnabled())return;
    for(const home of new Set(this.roles.bindings().map(b=>b.householdId).filter(this.homeEnabled))){
      if(this.lanes.has(home)||this.lanes.size>=5)continue;
      const job=recordsOf(stateOf(this.store,home),'source_job').find(j=>j.status==='queued'&&(!this.sessionOnly||(j as SessionSource).sessionId));if(!job)continue;
      const run=this.run(home,job).finally(()=>this.lanes.delete(home));this.lanes.set(home,run);
    }
    await Promise.all([...this.lanes.values()]);
  }
  private async run(home:string,job:SourceJob){
    if(!sourceCurrent(job,this.store,this.roles,home)){await this.finish(home,job,'superseded',null);return;}
    let receipt=this.store.events.find(e=>e.kind==='meal_source_result'&&e.key===job.id);
    if(!receipt){
      const attempts=this.store.events.filter(e=>e.kind==='meal_source_attempt'&&e.jobId===job.id).length;
      if(attempts>=2){receipt=await this.store.append({kind:'meal_source_result',key:job.id,householdId:home,status:'failed',result:{coverage:'unavailable',reason:'interrupted_source_limit'}});}
      else{
        const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),['video','image'].includes(job.operation)?90000:15000);this.controllers.add(controller);
        await this.store.append({kind:'meal_source_attempt',key:`${job.id}:${attempts+1}`,jobId:job.id,householdId:home,sourceKey:job.requestSource,operation:job.operation,attempt:attempts+1});
        try{
          const result=job.operation==='image'?await this.inspectImage?.(job,controller.signal):job.operation==='video'?await this.inspectVideo?.(job,controller.signal):job.operation==='inspect'?await this.research.inspect(job.input,controller.signal):await this.research.search(job.input,controller.signal);
          if(result===undefined)throw Error('source_reader_unavailable');
          if(controller.signal.aborted)throw Error('source_interrupted');
          receipt=await this.store.append({kind:'meal_source_result',key:job.id,householdId:home,status:'completed',result});
        }catch(error){
          // GETs can be resumed after a crash, but an observed failure is terminal.
          // A new user request can ask for a retry; never re-fire a paid provider here.
          if(this.workEnabled())receipt=await this.store.append({kind:'meal_source_result',key:job.id,householdId:home,status:'failed',result:{coverage:'unavailable',reason:error instanceof VoiceError?error.reason:'source_unavailable'}});
        }finally{clearTimeout(timer);this.controllers.delete(controller);}
      }
    }
    if(receipt&&this.workEnabled())await this.finish(home,job,sourceCurrent(job,this.store,this.roles,home)?receipt.status==='completed'?'completed':'failed':'superseded',receipt.result);
  }
  private async finish(home:string,job:SourceJob,status:SourceJob['status'],result:unknown){
    const before=stateOf(this.store,home),current=before.records[job.id];if(current?.kind!=='source_job'||current.status!=='queued')return;
    const event=this.store.events.find(e=>e.kind==='message_received'&&e.key===job.requestSource&&e.householdId===home);if(!event)return;
    const ws=new MealWorkspace(before,sourceFrom(event,job.requestText));ws.put({...current,status,result});
    await commitMeal(this.store,before,[...ws.changed.values()],`meal-source-result:${job.id}`);
  }
}
