import type {EventStore} from './store.ts';
import type {MealState,TextLanguage} from './meal-domain.ts';
import {fingerprint} from './meal-domain.ts';
import {indexedEvents} from './event-index.ts';

export type DeferredTurn={id:string;home:string;sourceKey:string;binding:string;taskId:string|null;inputText:string;holdingId:string;expiresAt:number;attempts:number;status:'queued'|'running'|'completed'|'failed'|'superseded'};
export type TurnExtension={deferred?:DeferredTurn;supersedes?:string[]};
export function abortable<T>(work:()=>Promise<T>,signal:AbortSignal):Promise<T>{
  return new Promise((resolve,reject)=>{
    const abort=()=>{signal.removeEventListener('abort',abort);reject(Error('meal_deadline'));};
    if(signal.aborted){abort();return;}
    signal.addEventListener('abort',abort,{once:true});
    Promise.resolve().then(work).then(resolve,reject).finally(()=>signal.removeEventListener('abort',abort));
  });
}
export function deferredTurns(store:EventStore):DeferredTurn[]{
  const jobs=new Map<string,DeferredTurn>();
  for(const e of indexedEvents(store.events).ofKinds('meal_commit','household_continuation_state')){
    if(e.kind==='meal_commit'){
      const job=e.deferred as DeferredTurn|undefined;if(job)jobs.set(job.id,job);
      for(const id of e.supersedes as string[]||[]){const old=jobs.get(id);if(old)jobs.set(id,{...old,status:'superseded'});}
    }else{const old=jobs.get(String(e.jobId));if(old)jobs.set(old.id,{...old,status:e.status as DeferredTurn['status'],attempts:Number(e.attempts)});}
  }
  return [...jobs.values()];
}
export const deferredRequests=(store:EventStore,id:string)=>indexedEvents(store.events).ofKind('household_continuation_request').filter(e=>e.jobId===id).length;
export function validDeferred(job:DeferredTurn,previous?:DeferredTurn){
  return !!job&&typeof job.id==='string'&&/^continuation:[a-f0-9]{24}$/.test(job.id)&&typeof job.sourceKey==='string'&&typeof job.binding==='string'&&typeof job.home==='string'&&typeof job.inputText==='string'&&job.inputText.length<=10000&&typeof job.holdingId==='string'&&Number.isFinite(job.expiresAt)&&Number.isInteger(job.attempts)&&job.attempts>=0&&job.attempts<=2&&['queued','running','completed','failed','superseded'].includes(job.status)&&
    (previous?['home','sourceKey','binding','taskId','inputText','holdingId','expiresAt'].every(k=>(job as any)[k]===(previous as any)[k])&&job.attempts===previous.attempts:job.attempts===0&&job.status==='queued');
}
// Ignore bookkeeping-only changes so a greeting does not invalidate a saved draft.
export function turnStateHash(state:MealState){
  const canonical=(value:any):any=>Array.isArray(value)?value.map(canonical):value&&typeof value==='object'?Object.fromEntries(Object.keys(value).sort().map(k=>[k,canonical(value[k])])):value;
  return fingerprint(canonical(Object.values(state.records).filter(r=>!['outgoing','source_job'].includes(r.kind)).map(({version,source,updatedAt,...r})=>{if(r.kind==='session')return {...r,sources:[]};return r;}).sort((a,b)=>a.id.localeCompare(b.id))));
}
export const holdingText:Record<TextLanguage,string>={en:'Please give me a little more time. I’m still working on your request and will update you.',hinglish:'Mujhe thoda aur waqt dijiye. Main aapki request par kaam kar rahi hoon aur update dungi.',hi:'मुझे थोड़ा और समय दीजिए। मैं आपके अनुरोध पर काम कर रही हूँ और आपको बताऊँगी।',kn:'ದಯವಿಟ್ಟು ಸ್ವಲ್ಪ ಸಮಯ ನೀಡಿ. ನಿಮ್ಮ ವಿನಂತಿಯ ಮೇಲೆ ಕೆಲಸ ಮಾಡುತ್ತಿದ್ದೇನೆ; ನಿಮಗೆ ತಿಳಿಸುತ್ತೇನೆ.',ta:'தயவுசெய்து சிறிது நேரம் கொடுங்கள். உங்கள் கோரிக்கையைச் செய்து கொண்டிருக்கிறேன்; உங்களுக்குத் தெரிவிக்கிறேன்.'};
export const finalFailureText:Record<TextLanguage,string>={en:'I’m sorry, I couldn’t complete your request. Your message is saved. Could you please ask me again?',hinglish:'Maaf kijiye, main aapki request poori nahi kar paayi. Aapka message saved hai. Kya aap dobara keh sakte hain?',hi:'माफ़ कीजिए, मैं आपका अनुरोध पूरा नहीं कर पाई। आपका संदेश सुरक्षित है। क्या आप फिर से कह सकते हैं?',kn:'ಕ್ಷಮಿಸಿ, ನಿಮ್ಮ ವಿನಂತಿಯನ್ನು ಪೂರ್ಣಗೊಳಿಸಲು ಆಗಲಿಲ್ಲ. ನಿಮ್ಮ ಸಂದೇಶ ಉಳಿದಿದೆ. ದಯವಿಟ್ಟು ಮತ್ತೆ ಕೇಳುವಿರಾ?',ta:'மன்னிக்கவும், உங்கள் கோரிக்கையை முடிக்க முடியவில்லை. உங்கள் செய்தி சேமிக்கப்பட்டுள்ளது. மீண்டும் கேட்க முடியுமா?'};

export const unsentText:Record<TextLanguage,string>={en:'I haven’t sent the message to the other person yet.',hinglish:'Doosre vyakti ko message abhi nahi bheja hai.',hi:'दूसरे व्यक्ति को अभी संदेश नहीं भेजा है।',kn:'ಇನ್ನೊಬ್ಬರಿಗೆ ಇನ್ನೂ ಸಂದೇಶ ಕಳುಹಿಸಿಲ್ಲ.',ta:'மற்றவருக்கு இன்னும் செய்தி அனுப்பவில்லை.'};
const claims=new WeakMap<EventStore,Set<string>>();
export class HouseholdContinuations{
  private controllers=new Map<string,AbortController>();
  enabled=()=>true;
  homeEnabled=(_home:string)=>true;
  idle=(_home:string)=>true;
  readonly store:EventStore;readonly now:()=>number;readonly execute:(job:DeferredTurn,signal:AbortSignal)=>Promise<void>;readonly finish:(job:DeferredTurn,status:'failed'|'superseded')=>Promise<void>;
  constructor(store:EventStore,now:()=>number,execute:(job:DeferredTurn,signal:AbortSignal)=>Promise<void>,finish:(job:DeferredTurn,status:'failed'|'superseded')=>Promise<void>){this.store=store;this.now=now;this.execute=execute;this.finish=finish;}
  get running(){return this.controllers.size>0;}
  stop(){for(const c of this.controllers.values())c.abort('meal_shutdown');}
  async tick(){
    if(!this.enabled())return;
    let held=claims.get(this.store);if(!held){held=new Set();claims.set(this.store,held);}
    const pending=deferredTurns(this.store).filter(j=>['queued','running'].includes(j.status));
    for(const job of pending.slice().reverse()){
      // A newer deferred input from the same speaker may be a correction. Let it
      // resolve first without cancelling unrelated older work automatically.
      if(pending.some(j=>j!==job&&j.home===job.home&&j.binding===job.binding&&pending.indexOf(j)>pending.indexOf(job)))continue;
      if(!this.homeEnabled(job.home)||!this.idle(job.home)||held.has(job.id))continue;
      held.add(job.id);const controller=new AbortController();this.controllers.set(job.id,controller);
      try{
        if(this.now()>=job.expiresAt||job.attempts>=2||deferredRequests(this.store,job.id)>=3){await this.finish(job,'failed');continue;}
        const attempt={...job,status:'running' as const,attempts:job.attempts+1};
        await this.store.append({kind:'household_continuation_state',key:`${job.id}:attempt:${attempt.attempts}`,householdId:job.home,jobId:job.id,status:'running',attempts:attempt.attempts});
        const deadline=AbortSignal.timeout(Math.max(1,Math.ceil(job.expiresAt-this.now())));
        await this.execute(attempt,AbortSignal.any([controller.signal,deadline]));
        if(!this.enabled())return;
        const current=deferredTurns(this.store).find(j=>j.id===job.id)!;
        if(current.status==='running'&&!controller.signal.aborted){
          if(this.now()>=job.expiresAt||current.attempts>=2||deferredRequests(this.store,job.id)>=3)await this.finish(current,'failed');
          else await this.store.append({kind:'household_continuation_state',key:`${job.id}:retry:${current.attempts}`,householdId:job.home,jobId:job.id,status:'queued',attempts:current.attempts});
        }
      }finally{held.delete(job.id);this.controllers.delete(job.id);}
    }
  }
}
