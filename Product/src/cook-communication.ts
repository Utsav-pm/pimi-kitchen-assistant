import {createHash} from 'node:crypto';
import type {AgentRecord} from './agent-state.ts';

export const cookCommunicationPolicy='owner-led-cook-communication-v1';
// Historical receipt/diagnostic compatibility; the coordinator no longer runs this review.
export type CookContactChecks={cookContactUseful:boolean;ownerScopeSettled:boolean;cookMessageConcise:boolean;ownerStockAuthorityRespected:boolean;silenceOrDeferralAppropriate:boolean;issues:string[]};
export function cookContactIssues(review:{cookContactChecks?:CookContactChecks}){
  const c=review.cookContactChecks,fields=['cookContactUseful','ownerScopeSettled','cookMessageConcise','ownerStockAuthorityRespected','silenceOrDeferralAppropriate'] as const;
  if(!c||fields.some(k=>typeof c[k]!=='boolean')||!Array.isArray(c.issues)||c.issues.some(i=>typeof i!=='string'||!i.trim()||i.length>2000))return [{category:'other',messageId:null,detail:'Incomplete historical cook-contact review.'}];
  return fields.some(k=>!c[k])||c.issues.length?[{category:'meaning',messageId:null,detail:c.issues.join(' ')||'Cook-contact review did not approve every check.'}]:[];
}
export function cookReviewState(records:AgentRecord[]){return records.map(r=>{
  if(r.kind!=='task')return r;
  const {stockComplete,shopping,orderedItems,orderReports,...rest}=r,decision=ownerStockDecision(r);
  const corrected=new Set((r.orderCorrections as any[]||[]).flatMap(c=>c.itemNames));
  return {...rest,shopping:effectiveShopping(r),orderedItems:(orderedItems as string[]||[]).filter(n=>!corrected.has(n)),historicalOrderReports:orderReports||[],
    supersededPlan:!!r.activeAmendmentId,stockResolution:{cookVerified:stockComplete===true,ownerDecision:decision?.decision||null,
      basis:decision?.decision==='all_available'?'owner_reported_available':decision?.decision==='proceed_without_check'?'owner_accepted_current_information':stockComplete?'cook_report':'not_settled'}};
});}
export const ownerPlanHash=(t:AgentRecord)=>createHash('sha256').update(JSON.stringify({date:t.date,meals:[...(t.mealIds as string[]||[])].sort(),items:(t.items as any[]||[]).map(i=>({name:i.name,quantity:i.quantity}))})).digest('hex');
export function ownerStockDecision(t:AgentRecord){const decision=t.ownerStockDecision as any;return t.ingredientsConfirmed&&decision?.planHash===ownerPlanHash(t)?decision:null;}
export function cookTaskContactAllowed(t:AgentRecord,purpose:unknown){
  if(t.activeAmendmentId&&purpose!=='urgent_correction')return false;
  if((t.ownerPlanning as any)?.status==='clarifying'&&!['reply','urgent_correction'].includes(String(purpose)))return false;
  const stock=ownerStockDecision(t);return purpose!=='stock_check'||!stock||stock.decision==='request_cook_check';
}
export function effectiveShopping(t:AgentRecord){
  const corrections=t.orderCorrections as any[]||[];
  return (t.shopping as any[]||[]).map(row=>{
    const correction=corrections.filter(c=>c.itemNames.some((n:string)=>n.toLowerCase()===String(row.name).toLowerCase())).at(-1);
    return {...row,...correction?{state:'needed',orderCorrection:{reportedAt:correction.at,reportedBy:'owner'}}:{}};
  });
}
export const cookCommunicationInstructions=`
COOK COMMUNICATION POLICY (current owner direction): protect the cook from owner-side deliberation and repeated instructions. First decide WHETHER she needs contact; only then write the shortest complete, useful instruction or update. Do not send a stock recap back to the person who just reported it, routine processing narration, every partial owner update, or the entire shopping list again when only a small change/ETA matters. A short natural acknowledgement to the cook (or her next substantive instruction, such as starting the meal) is not a recap: send it so her report never goes unanswered, without reciting her own words back. A logical cook update still uses the existing text/voice pair; do not change channels. No fixed reply templates, word-count truncation or arbitrary one-message-per-meal ceiling.
Keep ambiguous owner changes with the owner. A replacement of one named component does not remove the other selected dishes. Use the actual before/after plan and clarify genuinely uncertain scope with the owner before contacting the cook. A clear final instruction is sufficient; do not demand a ritual confirmation. Urgent stop/correction messages and direct useful answers still matter while a plan is unsettled; use urgent_correction only for a real need to interrupt an already-issued instruction, not as a bypass.
Use amend_task for owner changes to a previously communicated/ordered plan. It creates or reuses a linked follow-up and preserves the earlier plan and effective purchase snapshot. It begins in owner-planning mode; choose the full intended meal set, retaining unaffected dishes. Prefer the actual existing dish IDs; do not create a duplicate aggregate catalog entry merely to represent a task containing separate known dishes. It carries the prior ingredient baseline as context, not a newly confirmed recipe. Use set_task_ingredients for source-backed changes/confirmation, generally catalogAction=once for this amendment. Do not generate ingredients. set_owner_plan_status records clarification versus settlement; make it settled only from actual clear owner direction. If the owner explicitly wants no stock check, use record_owner_stock_decision, never impersonate a cook report or require the cook to repeat that decision.
record_owner_stock_decision is scoped to the current confirmed ingredient version. Choose all_available when the owner positively confirms everything in that list is available, INCLUDING when they also say to skip the check. Choose proceed_without_check ONLY when they waive verification WITHOUT claiming full availability; that mode can still leave purchases needed. The summary prose does not override the decision field. request_cook_check revokes the bypass. A list/date/meal change invalidates the prior decision until reconsidered. The tool cancels obsolete stock-check requests owned by the owner; this is a requester waiver, not an answer fabricated from the cook. If she already received an obsolete instruction, send a short correction only after the intended plan is clear.
Waiving the verification interaction also waives its optional extra-purchases question for this handoff. additionalPurchasesCheck=waived_by_owner means do not ask it again; additionalPurchases may remain not_answered because no cook answer was fabricated. Existing recorded household needs remain intact. Send any necessary cancellation/final instruction as a notice with replyTo=null; it is NOT an answer to the cancelled stock thread. If the cook later volunteers a shortage, preserve that new information without forcing a complete recheck.
If the owner corrects an earlier all-ordered report, use correct_order_report for the specifically not-ordered items. It preserves the original report/history and records the correction; do not pretend that item was ordered/received or restart purchases for unrelated items. Amendments carry relevant previous purchases instead of losing them when the old task is completed. Receipt and owner availability claims remain different facts.
A partial non-actionable answer owed to the COOK can use set_cook_update_disposition=defer while the owner settles the decision. Save the answer first. This leaves an explicit open obligation, not a delivered/resolved thread. A newer answer automatically supersedes that version's deferral. Use release if the owner explicitly needs that same partial update communicated now. Never defer an answer owed to the OWNER with this tool, or hide an urgent/material cook instruction. Completed actionable answers should be communicated once, not deferred.
For a routine cook update that needs no further cook action, prefer a brief acknowledgement or her next substantive instruction (such as starting the meal) over silence. Reserve replyDecision={mode:silent} for repeated/duplicate messages or genuinely nothing useful to say; silence must never leave a first-time report unanswered. State and any useful owner return still need recording. No response is NOT permission to drop an actual question or fail silently. On an owner turn, clarify the owner's ambiguity with the owner, not the cook. Do not guess that 'order' means 'cook' when the surrounding instructions conflict.
All conversational prose is still generated by you. The supervisor must respect recorded deferral/cancellation; it is not a reason to broadcast every internal step.`;
