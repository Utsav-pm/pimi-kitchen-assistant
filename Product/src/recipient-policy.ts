import type {Preferences} from './participant-preferences.ts';
import type {MessageDraft} from './agent-state.ts';

// Pure historical receipt validation. New legacy-coordinator messages do not claim this approval.
type Check={messageId:string;recipientRole:string;languageCorrect:boolean;directAddressCorrect:boolean;meaningPreserved:boolean;confirmationAppropriate:boolean;issues:string[]};
export function recipientReviewApproved(review:{verdict:string;issues:unknown[];messageChecks?:Check[]},messages:MessageDraft[]):boolean{
  const rows=review.messageChecks,fields=['languageCorrect','directAddressCorrect','meaningPreserved','confirmationAppropriate'] as const;
  return review.verdict==='approve'&&Array.isArray(review.issues)&&review.issues.length===0&&Array.isArray(rows)&&rows.length===messages.length&&
    rows.every(row=>row&&messages.some(message=>message.id===row.messageId))&&messages.every(message=>{
      const matching=rows.filter(row=>row.messageId===message.id),row=matching[0];
      return matching.length===1&&row.recipientRole===message.recipientRole&&fields.every(field=>row[field]===true)&&Array.isArray(row.issues)&&row.issues.length===0;
    });
}

export const recipientReviewPolicy='recipient-language-v1';
export const recipientContract=(role:'owner'|'cook',preferences?:Preferences)=>({
  recipientRole:role,language:preferences?.language||(role==='owner'?'English':'Roman Hinglish'),
  media:preferences?.media||(role==='owner'?'text':'text_audio'),contact:preferences?.contact||'contextual',
  perspective:'Speak directly to this recipient. Internal role/provenance labels are not how you address them.',
  confirmation:'Ask only for genuinely unresolved decisions; do not reconfirm settled facts. Do not call a list final unless the state supports it.',
});
