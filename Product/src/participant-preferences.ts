import type {AgentRecord} from './agent-state.ts';
import type {ParticipantRoles} from './participants.ts';
import {strictObject,stringSchema as s,nullableString as ns,enumSchema as en,arraySchema as arr} from './agent-model.ts';

export const preferencePolicy='participant-preferences-v1';
export type Preferences={language:'English'|'Roman Hinglish';media:'text'|'text_audio';contact:'contextual'|'no_followup'};
export function validatePreferences(p:Preferences):Preferences{
  if(!p||!['English','Roman Hinglish'].includes(p.language)||!['text','text_audio'].includes(p.media)||!['contextual','no_followup'].includes(p.contact))throw Error('unsupported_participant_preferences');
  if(p.media==='text_audio'&&p.language!=='Roman Hinglish')throw Error('voice_supports_hinglish_only');
  return {...p};
}
export function participantPreferences(records:AgentRecord[],roles:ParticipantRoles,home:string,role:'owner'|'cook',now:string,taskId?:string|null){
  const binding=roles.active(role,home)?.bindingKey;
  const rows=records.filter(r=>r.kind==='setting'&&r.status==='active'&&r.binding===binding&&r.householdId===home&&
    (!r.taskId||r.taskId===taskId)&&(!r.validUntil||String(r.validUntil)>now));
  const row=rows.sort((a,b)=>Number(!!b.taskId)-Number(!!a.taskId)||String(b.updatedAt).localeCompare(String(a.updatedAt)))[0];
  const preferences:Preferences=row?validatePreferences(row.preferences as Preferences):{language:role==='owner'?'English':'Roman Hinglish',media:role==='owner'?'text':'text_audio',contact:'contextual'};
  return {...preferences,settingId:row?.id||null,version:row?.version||0,binding,validUntil:row?.validUntil||null};
}
export const preferenceTool={type:'function' as const,name:'set_participant_preferences',description:'Store ONLY the CURRENT person\'s language, media and contact settings. This tool CANNOT store brevity, bullet points, detail level, tone or other writing-style preferences: use remember/revise for those. Supported languages English/Roman Hinglish; voice only with Hinglish. No-followup blocks unsolicited followups including answers until revised, not replies to their new incoming messages. Supply all choices from known settings; task/date scope is for exceptions. Other people cannot set these on their behalf.',strict:true as const,
  parameters:strictObject({language:en(['English','Roman Hinglish']),media:en(['text','text_audio']),contact:en(['contextual','no_followup']),taskId:ns,validUntil:ns,evidence:arr(strictObject({messageKey:s,quote:s}))})};
export const preferenceInstructions=`
STYLE VERSUS CHANNEL SETTINGS: short replies, no bullet points, numbered steps, tone and detail level belong in remember/revise learned memory. set_participant_preferences persists ONLY language/media/contact, and leaving those unchanged does NOT store a writing-style preference. Do not call it merely because a request contains the word preference. Review must reject a remembered-style claim supported only by a settings write or no-op; require an applicable matching memory or a proposed memory mutation.
CATALOG AUTHORITY: set_catalog_permission records an explicit owner grant for exact meals and recipe version, optionally task/date scoped. An active matching reuse_recipe grant authorizes use_usual_ingredients without repeated confirmation. Otherwise preserve owner confirmation. record_ingredient_knowledge stores a cook's source-backed list as attributed/unconfirmed unless the owner granted matching supply_ingredients authority. Neither memory nor pantry observations manufacture recipe ingredients or permission. Grants never authorize purchases. These contracts supersede older blanket owner-only ingredient/reuse wording only within the explicit grant.
PARTICIPANT SETTINGS: role defines task authority, not language or media. recipientContracts carry the applicable configured language, media and contact preference and supersede historical role defaults. The same settings apply to writing, editing, reviewing, repair and sending. Do not ask for owner approval of a cook's self communication preference. Use set_participant_preferences for explicit supported changes; unsupported voice/language combinations must be explained honestly. Do not infer absolute no-followup from silence or brevity. An explicit scoped no-followup instruction is binding even for newly available answers until changed. Preserve the answer as waiting, not delivered. Contextual contact allows a useful new answer despite silence, never pointless repeated stock questions. Briefness and other soft style memories remain model judgments, not fixed word counts.`;
