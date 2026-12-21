import type {EventStore} from './store.ts';
import {householdContract,sessionDispatchAllowed} from './meal-sessions.ts';
import type {SessionOutgoing} from './meal-sessions.ts';
import type {ParticipantRoles} from './participants.ts';
import type {VoiceReply} from './voice-reply.ts';
import {stateOf,memberOf,recordsOf,sourceDay,quietNow} from './meal-domain.ts';
import type {Outgoing,MealState,TextLanguage} from './meal-domain.ts';
import {sendChoices,sendContextText,sendReaction,sendAudio} from './meta.ts';
import {loadMedia,VoiceError} from './media.ts';
import {deferredTurns} from './household-continuation.ts';

export const actionTopics=['cooking','preparation','question','stock_check'];
export function temporalDeliveryReason(message:Pick<Outgoing,'mealId'|'mealVersions'|'topic'|'renderDate'>&{mealIds?:string[];action?:string;handoff?:string},state:MealState,at:string):'past_meal_date'|'render_date_changed'|undefined{
  if(!message.handoff&&message.topic==='answer'&&['return_answer','report_completion'].includes(message.action||''))return;
  const today=sourceDay(state,at);
  const ids=[message.mealId,...message.mealIds||[],...(message.mealVersions||[]).map(m=>m.id)].filter((id):id is string=>!!id);
  if(actionTopics.includes(message.topic)&&ids.some(id=>{const meal=state.records[id];return meal?.kind==='meal'&&meal.date<today;}))return 'past_meal_date';
  if(message.renderDate&&message.renderDate!==today)return 'render_date_changed';
}
export type ContactProblem='past_meal_date'|'render_date_changed'|'pantry_scope'|'window_closed'|'state_changed'|'pending_update'|'participant_unavailable'|'delivery_failed';
export function contactProblemText(reason:ContactProblem,language:TextLanguage,date?:string):string{
  if(reason==='pending_update')return {en:'I received your message, but a newer update needs clarification before I can complete the handoff. Please confirm the current meal plan.',hinglish:'Aapka message mil gaya. Handoff se pehle ek naya update clear karna hai. Current meal plan confirm kar dijiye.',hi:'आपका संदेश मिल गया। जानकारी पहुँचाने से पहले एक नए अपडेट को स्पष्ट करना है। कृपया वर्तमान भोजन योजना की पुष्टि करें।',kn:'ನಿಮ್ಮ ಸಂದೇಶ ಬಂದಿದೆ. ತಿಳಿಸುವ ಮೊದಲು ಹೊಸ ಮಾಹಿತಿಯನ್ನು ಸ್ಪಷ್ಟಪಡಿಸಬೇಕು. ಪ್ರಸ್ತುತ ಊಟದ ಯೋಜನೆಯನ್ನು ದೃಢಪಡಿಸಿ.',ta:'உங்கள் செய்தி கிடைத்தது. தெரிவிப்பதற்கு முன் புதிய தகவலைத் தெளிவுபடுத்த வேண்டும். தற்போதைய உணவுத் திட்டத்தை உறுதிப்படுத்துங்கள்.'}[language];
  const copy={
    en:['I received your message. This meal is dated {date}. Which date should I use before arranging it?','I received your stock update. Is the extra item a separate pantry purchase, or do you want to change the recipe?','I haven’t sent the message to the other person yet. Their WhatsApp reply window is closed; please ask them to message Pimi first.','I received your message, but the plan changed before I could complete the handoff. Please confirm the current plan.','I couldn’t send the message because that participant is no longer available. Please check the participant setup.','I couldn’t confirm delivery to the other person. Your update is saved; I haven’t confirmed that they were informed.'],
    hinglish:['Aapka message mil gaya. Yeh meal {date} ke liye hai. Arrange karne se pehle kaunsi date rakhun?','Stock update mil gaya. Extra item pantry ke liye alag kharidna hai, ya recipe badalni hai?','Doosre vyakti ko message abhi nahi bhej paayi. Unki WhatsApp reply window band hai; pehle unse Pimi ko message karne ko kahiye.','Aapka message mil gaya, lekin handoff se pehle plan badal gaya. Current plan confirm kar dijiye.','Participant ab available nahi hai, isliye message nahi bhej paayi. Participant setup check kar lijiye.','Doosre vyakti ko message deliver hua ya nahi, confirm nahi kar paayi. Aapka update save hai; unhe bataya gaya hai aisa confirm nahi hai.'],
    hi:['आपका संदेश मिल गया। यह भोजन {date} के लिए है। व्यवस्था करने से पहले कौन-सी तारीख रखूँ?','स्टॉक का अपडेट मिल गया। अतिरिक्त सामान रसोई के लिए अलग खरीदना है या रेसिपी बदलनी है?','दूसरे व्यक्ति को अभी संदेश नहीं भेज पाई। उनकी WhatsApp जवाब देने की समय-सीमा बंद है; उनसे पहले Pimi को संदेश भेजने को कहें।','आपका संदेश मिल गया, लेकिन जानकारी पहुँचाने से पहले योजना बदल गई। कृपया वर्तमान योजना की पुष्टि करें।','वह प्रतिभागी अब उपलब्ध नहीं है, इसलिए संदेश नहीं भेज पाई। कृपया प्रतिभागी की सेटिंग जाँचें।','दूसरे व्यक्ति को संदेश पहुँचा है या नहीं, पुष्टि नहीं कर पाई। आपका अपडेट सुरक्षित है; उन्हें सूचित करने की पुष्टि नहीं हुई है।'],
    kn:['ನಿಮ್ಮ ಸಂದೇಶ ಬಂದಿದೆ. ಈ ಊಟ {date}ಕ್ಕೆ ನಿಗದಿಯಾಗಿದೆ. ವ್ಯವಸ್ಥೆ ಮಾಡುವ ಮೊದಲು ಯಾವ ದಿನಾಂಕ ಬಳಸಲಿ?','ದಾಸ್ತಾನು ಮಾಹಿತಿ ಬಂದಿದೆ. ಹೆಚ್ಚುವರಿ ವಸ್ತು ಅಡುಗೆಮನೆಗೆ ಪ್ರತ್ಯೇಕ ಖರೀದಿಯೇ, ಅಥವಾ ಪಾಕವಿಧಾನ ಬದಲಿಸಬೇಕೇ?','ಇನ್ನೊಬ್ಬರಿಗೆ ಇನ್ನೂ ಸಂದೇಶ ಕಳುಹಿಸಿಲ್ಲ. ಅವರ WhatsApp ಪ್ರತಿಕ್ರಿಯೆ ಅವಧಿ ಮುಚ್ಚಿದೆ; ಮೊದಲು Pimiಗೆ ಸಂದೇಶ ಕಳುಹಿಸಲು ತಿಳಿಸಿ.','ನಿಮ್ಮ ಸಂದೇಶ ಬಂದಿದೆ, ಆದರೆ ತಿಳಿಸುವ ಮೊದಲು ಯೋಜನೆ ಬದಲಾಗಿದೆ. ಪ್ರಸ್ತುತ ಯೋಜನೆಯನ್ನು ದೃಢಪಡಿಸಿ.','ಆ ವ್ಯಕ್ತಿ ಈಗ ಲಭ್ಯವಿಲ್ಲದ ಕಾರಣ ಸಂದೇಶ ಕಳುಹಿಸಲಾಗಲಿಲ್ಲ. ಭಾಗವಹಿಸುವವರ ಸೆಟ್ಟಿಂಗ್ ಪರಿಶೀಲಿಸಿ.','ಇನ್ನೊಬ್ಬರಿಗೆ ಸಂದೇಶ ತಲುಪಿದೆಯೇ ಎಂದು ದೃಢಪಡಿಸಲಾಗಲಿಲ್ಲ. ನಿಮ್ಮ ಮಾಹಿತಿ ಉಳಿಸಲಾಗಿದೆ; ಅವರಿಗೆ ತಿಳಿಸಲಾಗಿದೆ ಎಂಬುದು ದೃಢವಾಗಿಲ್ಲ.'],
    ta:['உங்கள் செய்தி வந்துள்ளது. இந்த உணவு {date}க்கு திட்டமிடப்பட்டுள்ளது. ஏற்பாடு செய்வதற்கு முன் எந்தத் தேதியைப் பயன்படுத்த வேண்டும்?','இருப்புத் தகவல் கிடைத்தது. கூடுதல் பொருள் சமையலறைக்கான தனி வாங்குதலா, அல்லது செய்முறையை மாற்ற வேண்டுமா?','மற்றவருக்கு இன்னும் செய்தி அனுப்பவில்லை. அவரின் WhatsApp பதில் நேரச் சாளரம் மூடப்பட்டுள்ளது; முதலில் Pimiக்கு செய்தி அனுப்பச் சொல்லுங்கள்.','உங்கள் செய்தி வந்துள்ளது; தெரிவிப்பதற்குள் திட்டம் மாறிவிட்டது. தற்போதைய திட்டத்தை உறுதிப்படுத்துங்கள்.','அந்த நபர் இப்போது கிடைக்காததால் செய்தி அனுப்ப முடியவில்லை. பங்கேற்பாளர் அமைப்பைச் சரிபார்க்கவும்.','மற்றவருக்கு செய்தி சென்றதா என்பதை உறுதிப்படுத்த முடியவில்லை. உங்கள் தகவல் சேமிக்கப்பட்டுள்ளது; அவருக்குத் தெரிவிக்கப்பட்டது உறுதியாகவில்லை.'],
  }[language];
  const index=reason==='past_meal_date'||reason==='render_date_changed'?0:reason==='pantry_scope'?1:reason==='window_closed'?2:reason==='state_changed'?3:reason==='participant_unavailable'?4:5;
  const locale={en:'en-GB',hinglish:'en-GB',hi:'hi-IN',kn:'kn-IN',ta:'ta-IN'}[language];
  const label=date&&/^\d{4}-\d{2}-\d{2}$/.test(date)?new Intl.DateTimeFormat(locale,{day:'numeric',month:'long',timeZone:'UTC'}).format(new Date(`${date}T12:00:00Z`)):'';
  return copy[index].replace('{date}',label);
}

export function clarificationChoices(kind:'meal_date'|'pantry_scope',language:TextLanguage,today:string){
  const labels={en:['Today','Another date','Separate pantry purchase','Change the recipe'],hinglish:['Aaj','Doosri date','Alag pantry kharidari','Recipe badalni hai'],hi:['आज','दूसरी तारीख','अलग रसोई खरीदारी','रेसिपी बदलें'],kn:['ಇಂದು','ಬೇರೆ ದಿನಾಂಕ','ಪ್ರತ್ಯೇಕ ಖರೀದಿ','ಪಾಕವಿಧಾನ ಬದಲಿಸಿ'],ta:['இன்று','வேறு தேதி','தனி வாங்குதல்','செய்முறையை மாற்று']}[language];
  return kind==='meal_date'?[{label:labels[0],value:`Use ${today} for the same meal. This confirms the date, not ingredient availability.`},{label:labels[1],value:'Ask me for the intended meal date.'}]:[{label:labels[2],value:'That extra item is a separate pantry purchase; keep the meal recipe unchanged.'},{label:labels[3],value:'Ask me what change I want to the recipe.'}];
}

export function outgoingCurrent(message:Outgoing,state:MealState):boolean{
  const member=memberOf(state,message.binding);if(!member||member.version!==message.preferenceVersion&&!message.setup)return false;
  if(!(message as SessionOutgoing).handoff&&message.topic==='answer'&&['return_answer','report_completion'].includes((message as SessionOutgoing).action||''))return !message.mealId||state.records[message.mealId]?.kind==='meal';
  const meal=message.mealId?state.records[message.mealId]:undefined;
  if(message.mealId&&(!meal||meal.kind!=='meal'||meal.version!==message.mealVersion||!meal.needed&&['cooking','preparation','question','stock_check'].includes(message.topic)))return false;
  if((message.mealVersions||[]).some(d=>{const m=state.records[d.id];return m?.kind!=='meal'||m.version!==d.version||!m.needed&&['cooking','preparation','question','stock_check'].includes(message.topic);}))return false;
  if(message.setup){const target=memberOf(state,message.setup.target);if((target?.version||0)!==message.setup.targetVersion)return false;}
  return (message.dishVersions||[]).every(d=>{const r=state.records[d.id];return r?.kind==='dish'&&r.version===d.version&&r.status===(d.status||'active');});
}
export function heldByFailedInput(message:Outgoing,store:EventStore,home:string):boolean{
  if(!['cooking','correction','preparation'].includes(message.topic))return false;
  const index=store.events.findIndex(e=>e.kind==='message_received'&&e.key===message.source);
  if(index<0)return false;
  return store.events.some(e=>e.kind==='meal_turn_failure'&&e.householdId===home&&e.reason!=='meal_turn_superseded'&&store.events.findIndex(s=>s.kind==='message_received'&&s.key===e.key)>index);
}
export class MealDelivery{
  sessionOnly=false;
  workEnabled=()=>true;
  homeEnabled:(home:string)=>boolean=()=>true;
  readonly store:EventStore;readonly roles:ParticipantRoles;readonly voice:VoiceReply;
  readonly adapters:{text:typeof sendContextText;choices:typeof sendChoices;reaction:typeof sendReaction;audio:typeof sendAudio};
  reviewSpeech?:(message:Outgoing)=>Promise<boolean|string>;
  mediaRoot?:string;
  private lanes=new Map<string,Promise<void>>();
  private laneErrors:unknown[]=[];
  constructor(store:EventStore,roles:ParticipantRoles,voice:VoiceReply,adapters={text:sendContextText,choices:sendChoices,reaction:sendReaction,audio:sendAudio}){this.store=store;this.roles=roles;this.voice=voice;this.adapters=adapters;}
  get running(){return this.lanes.size>0;}
  private startLane(home:string,binding:string){
    if(!this.workEnabled()||!this.homeEnabled(home)||this.lanes.has(binding))return;
    const p=this.lane(home,binding).catch(error=>{this.laneErrors.push(error);}).finally(()=>this.lanes.delete(binding));this.lanes.set(binding,p);
  }
  async drain(){if(!this.workEnabled())return;for(const b of this.roles.bindings())this.startLane(b.householdId,b.bindingKey);
    while(this.lanes.size)await Promise.all([...this.lanes.values()]);
    if(this.laneErrors.length){const [error]=this.laneErrors.splice(0);throw error;}
  }
  private latestRequesterReply(message:Outgoing,home:string){
    const latest=this.store.events.findLast(e=>e.kind==='message_received'&&e.householdId===home&&e.participantBinding===message.binding);
    return !!latest&&latest.key===message.source&&!!message.replyTo;
  }
  private async lane(home:string,binding:string){
    for(const original of recordsOf(stateOf(this.store,home),'outgoing').filter(m=>m.binding===binding)){
      let message=original;
      if(!this.workEnabled())return;
      if(this.store.has('meal_delivery',message.id))continue;
      if(this.store.pending().some(e=>e.householdId===home))return;
      if((message as SessionOutgoing).deferredNotice&&deferredTurns(this.store).some(j=>j.holdingId===message.id&&!['queued','running'].includes(j.status))&&!this.store.has('coordination_send_attempt',`${message.id}:text`)){
        await this.store.append({kind:'meal_delivery',key:message.id,householdId:home,status:'superseded',reason:'continuation_finished'});continue;
      }
      const state=stateOf(this.store,home),member=this.roles.bindings().find(b=>b.householdId===home&&b.bindingKey===binding);
      const answeredQuestion=recordsOf(state,'question').some(q=>q.status==='answered'&&(q.outgoingId===message.id||message.afterContact?.includes(q.outgoingId)));
      if(answeredQuestion&&!this.store.has('coordination_send_attempt',`${message.id}:text`)&&!this.store.has('coordination_send_attempt',`${message.id}:reaction`)){
        await this.store.append({kind:'meal_delivery',key:message.id,householdId:home,status:'superseded',reason:'question_answered'});continue;
      }
      if(member?.role==='cook'&&this.roles.pendingHouseholdSelection(member.identity))return;
      const scoped=message as SessionOutgoing;
      if(this.sessionOnly&&!message.setup&&(scoped.contract!==householdContract||!sessionDispatchAllowed(state,scoped,new Date(this.roles.now()).toISOString()))){
        await this.store.append({kind:'meal_delivery',key:message.id,householdId:home,status:'superseded',reason:'session_closed'});continue;
      }
      const valid=()=>(!this.sessionOnly||!!message.setup||sessionDispatchAllowed(stateOf(this.store,home),scoped,new Date(this.roles.now()).toISOString()))&&outgoingCurrent(message,stateOf(this.store,home))&&!temporalDeliveryReason(message,stateOf(this.store,home),new Date(this.roles.now()).toISOString())&&(!feedbackReason||this.latestRequesterReply(message,home))&&(!message.scheduled||!quietNow(stateOf(this.store,home),new Date(this.roles.now()).toISOString()))&&!heldByFailedInput(message,this.store,home)&&this.roles.bindings().some(b=>b.householdId===home&&b.bindingKey===binding&&b.identity===member?.identity&&this.roles.window(b).open)&&!this.store.pending().some(e=>e.householdId===home);
      const today=sourceDay(state,new Date(this.roles.now()).toISOString());
      const messageDate=(m:Outgoing)=>[m.mealId,...(m.mealVersions||[]).map(d=>d.id)].flatMap(id=>{const meal=id?state.records[id]:undefined;return meal?.kind==='meal'?[meal.date]:[];}).find(date=>date<today)||m.renderDate;
      const dateReason=temporalDeliveryReason(message,state,new Date(this.roles.now()).toISOString());
      const obsolete:ContactProblem|undefined=!member?'participant_unavailable':!outgoingCurrent(message,state)?'state_changed':dateReason;
      let feedbackReason:ContactProblem|undefined,feedbackDate:string|undefined;
      const attempted=()=>this.store.has('coordination_send_attempt',`${message.id}:text`)||this.store.has('coordination_send_attempt',`${message.id}:reaction`);
      const makeFeedback=(reason:ContactProblem,date?:string)=>{
        feedbackReason=reason;feedbackDate=date;
        message={...message,mealId:null,mealVersion:null,mealVersions:[],dishVersions:[],afterContact:[],topic:'answer',text:contactProblemText(reason,memberOf(state,binding)!.textLanguage||'en',date),speech:'',choices:message.choicesOnFailure&&reason==='delivery_failed'?message.choices:[],reaction:null,renderDate:today,scheduled:false,preferenceVersion:memberOf(state,binding)!.version};
      };
      if(obsolete){
        if(attempted()){await this.store.append({kind:'meal_delivery',key:message.id,householdId:home,status:'incomplete',reason:obsolete});continue;}
        if(member&&memberOf(state,binding)&&this.latestRequesterReply(message,home))makeFeedback(obsolete,messageDate(message));
        else {await this.store.append({kind:'meal_delivery',key:message.id,householdId:home,status:'superseded',reason:obsolete});continue;}
      }
      if(heldByFailedInput(message,this.store,home)){if(!this.store.has('meal_delivery_hold',`${message.id}:pending_update`))await this.store.append({kind:'meal_delivery_hold',key:`${message.id}:pending_update`,messageId:message.id,householdId:home,reason:'pending_update'});continue;}
      if(message.scheduled&&quietNow(state,new Date(this.roles.now()).toISOString()))continue;
      if(!this.roles.window(member!).open){if(!this.store.has('meal_delivery_hold',`${message.id}:window_closed`))await this.store.append({kind:'meal_delivery_hold',key:`${message.id}:window_closed`,messageId:message.id,householdId:home,reason:'window_closed'});continue;}
      const dependencies=(message.afterContact||[]).map(id=>{
        const contact=state.records[id];if(contact?.kind!=='outgoing')return {status:'failed',problem:'state_changed' as ContactProblem};
        const target=this.roles.bindings().find(b=>b.householdId===home&&b.bindingKey===contact.binding);
        const terminal=this.store.events.find(e=>e.kind==='meal_delivery'&&e.key===id);
        const result=this.store.events.find(e=>e.kind==='coordination_send_result'&&e.key===`${id}:text`);
        const temporal=temporalDeliveryReason(contact,state,new Date(this.roles.now()).toISOString());
        const problem:ContactProblem|undefined=terminal?.feedbackReason||result?.feedbackReason?'delivery_failed':terminal?.status==='superseded'?(terminal.reason as ContactProblem||'state_changed'):!target?'participant_unavailable':!outgoingCurrent(contact,state)?'state_changed':temporal|| (heldByFailedInput(contact,this.store,home)?'pending_update':undefined);
        if(problem)return {status:'failed',problem,date:messageDate(contact)};
        if(result)return {status:result.status,problem:'delivery_failed' as ContactProblem};
        if(terminal)return {status:'failed',problem:'delivery_failed' as ContactProblem};
        if(!this.roles.window(target!).open)return {status:'failed',problem:'window_closed' as ContactProblem};
        return undefined;
      });
      const blocked=dependencies.find(d=>d&&d.status!=='accepted');
      if(blocked&&attempted()){await this.store.append({kind:'meal_delivery',key:message.id,householdId:home,status:'incomplete',reason:blocked.problem});continue;}
      if(blocked&&!this.latestRequesterReply(message,home)){await this.store.append({kind:'meal_delivery',key:message.id,householdId:home,status:'superseded',reason:'newer_request'});continue;}
      if(blocked)makeFeedback(blocked.problem,blocked.date);
      if(!blocked&&dependencies.some(d=>!d))return;
      // A retry button travels with a confirmation and is shown only when the delivery it depends on failed.
      if(!feedbackReason&&message.choicesOnFailure)message={...message,choices:[]};
      const preferences=memberOf(state,binding)!;let failed=false;
      for(const part of message.reaction?['reaction']:preferences.audioLanguage&&(message.speech||message.speechFallback||(message as SessionOutgoing).audioRequested)?['text','audio']:['text']){
        const key=`${message.id}:${part}`;const old=this.store.events.find(e=>e.kind==='coordination_send_result'&&e.key===key);
        if(old){if(old.status!=='accepted')failed=true;continue;}
        if(this.store.has('coordination_send_attempt',key)){
          await this.store.append({kind:'coordination_send_result',key,status:'unknown',reason:'interrupted_send'});failed=true;continue;
        }
        if(!valid()||this.roles.pendingHouseholdSelection(member!.identity))return;
        let audio:{mediaId:string;artifactId:string}|undefined;
        if(part==='audio'){
          try{audio=await this.prepareSpeech(message);}
          catch(error){const failure=error instanceof MealAudioError?{stage:error.stage,reason:error.reason,...error.databaseCode?{databaseCode:error.databaseCode}:{}}:{stage:'preparation',reason:'audio_preparation_failed'};await this.store.append({kind:'meal_audio_failed',key:message.id,householdId:home,...failure});failed=true;continue;}
          if(!valid()||this.roles.pendingHouseholdSelection(member!.identity))return;
        }
        const config=this.roles.configuration();
        const transportText=this.roles.labelledText(member!,message.text);
        await this.store.append({kind:'coordination_send_attempt',key,householdId:home,sourceKey:message.source,recipient:member!.identity,participantRole:member!.role,participantBinding:binding,participantIsTest:member!.isTest,feedbackReason,
          phoneNumberId:config.phoneNumberId,part,text:part==='text'?transportText:undefined,...message.choices.length?{buttons:message.choices.map(c=>({id:c.id,title:c.label}))}:{},audioArtifactId:audio?.artifactId,mediaId:audio?.mediaId,attempt:1,mealPolicy:true,mealWake:message.source.startsWith('meal-wake:')});
        let result;try{
          result=part==='reaction'?await this.adapters.reaction(config,member!.identity,message.replyTo!,message.reaction!):part==='audio'?await this.adapters.audio(config,member!.identity,audio!.mediaId,undefined,this.roles.isSharedCook(member!.identity)?String(this.store.events.find(e=>e.kind==='coordination_send_result'&&e.key===`${message.id}:text`)?.messageId||'')||undefined:undefined):
            message.choices.length?await this.adapters.choices(config,member!.identity,transportText,message.choices.map(c=>({id:c.id,title:c.label})),undefined,message.replyTo||undefined):await this.adapters.text(config,member!.identity,transportText,message.replyTo||undefined);
        }catch{result={status:'unknown',reason:'network_error'};}
        await this.store.append({kind:'coordination_send_result',key,householdId:home,sourceKey:message.source,feedbackReason,...result});if(result.status!=='accepted')failed=true;
        if(part==='text')for(const b of this.roles.bindings().filter(b=>b.householdId===home&&b.bindingKey!==binding))this.startLane(home,b.bindingKey);
      }
      await this.store.append({kind:'meal_delivery',key:message.id,householdId:home,status:failed?'incomplete':'accepted',...feedbackReason?{feedbackReason,feedbackDate}: {}});
    }
  }
  private async prepareSpeech(message:Outgoing){
    let stage='speech_review';
    try{
    const config=this.voice.config();if(!config.enabled)throw Error('voice_disabled');
    const checked=await this.reviewSpeech?.(message);if(!checked)throw Error('speech_not_verified');
    const speech=typeof checked==='string'?checked:message.speech;if(!speech)throw Error('speech_not_verified');
    const key=`${message.id}:voice`,source=`in:${message.source}`;
    const previous=this.store.events.find(e=>e.kind==='voice_stage_attempt'&&e.key===`${key}:tts`);
    if(previous&&(previous.request as {text?:string})?.text!==speech)throw Error('speech_source_changed');
    stage='tts';const tts=await this.voice.stage(key,source,'tts',{voiceId:config.voiceId,model:config.ttsModel,text:speech},()=>this.voice.adapters.tts(config,speech));
    stage='encode';const file=await this.voice.stage(key,source,'encode',{file:tts.file},()=>this.voice.adapters.encode(tts.file));
    stage='artifact';const artifactId=`${key}:audio`;if(!this.store.has('artifact_saved',artifactId))await this.store.append({kind:'artifact_saved',key:artifactId,sourceKey:key,sourceMessageId:source,artifactKind:'outgoing_audio',version:1,file,text:speech,metadata:{outgoingId:message.id,requestSource:message.source}});
    stage='load';await loadMedia(file,this.mediaRoot);stage='upload';const uploaded=await this.voice.stage(key,source,'upload',{file},()=>this.voice.adapters.upload(this.roles.configuration(),file));
    return {mediaId:uploaded.mediaId,artifactId};
    }catch(error){throw new MealAudioError(stage,error);}
  }
}

class MealAudioError extends Error{
  readonly stage:string;readonly reason:string;readonly databaseCode?:string;
  constructor(stage:string,error:unknown){
    const message=error instanceof Error?error.message:'';
    const databaseCode=message.startsWith('Database operation failed')?message.match(/\(([A-Z0-9]{5})\)/)?.[1]:undefined;
    const candidate=error instanceof VoiceError?error.reason:databaseCode?'artifact_persistence_failed':message;
    const reason=/^[a-z0-9_]{1,80}$/.test(candidate)?candidate:'audio_preparation_failed';
    super(reason);this.stage=stage;this.databaseCode=databaseCode;this.reason=reason;
  }
}
