import type {AgentRecord,AgentItem} from './agent-state.ts';
import type {JournalEvent} from './journal.ts';
import {ownerStockDecision,effectiveShopping} from './cook-communication.ts';
import {taskRelevance,recordRelevance} from './current-work.ts';
import type {WorkClock} from './current-work.ts';

export const conversationPolicy='current-action-relevance-v2';
// Retained for historical receipt diagnostics, not an active model-review stage.
export type ConversationChecks={handoffSufficient:boolean;extrasHandled:boolean;purchaseStateAccurate:boolean;participantsInformed:boolean;repetitionAppropriate:boolean;currentWorkRelevant:boolean;responseConcise:boolean;issues:string[]};
export function conversationReviewIssues(review:{conversationChecks?:ConversationChecks}){
  const c=review.conversationChecks,fields=['handoffSufficient','extrasHandled','purchaseStateAccurate','participantsInformed','repetitionAppropriate','currentWorkRelevant','responseConcise'] as const;
  if(!c||fields.some(k=>typeof c[k]!=='boolean')||!Array.isArray(c.issues)||c.issues.some(i=>typeof i!=='string'||!i.trim()||i.length>2000))return [{category:'other',messageId:null,detail:'Incomplete historical conversation review.'}];
  return fields.some(k=>!c[k])||c.issues.length?[{category:'meaning',messageId:null,detail:c.issues.join(' ')||'Conversation review did not approve every check.'}]:[];
}

const item=(r:any)=>({name:r.name,quantity:r.quantity||'',state:r.state,needId:r.needId||null});
export function purchaseView(task:AgentRecord){
  const rows=effectiveShopping(task).map(item);
  return {toOrder:rows.filter(r=>r.state==='needed'),alreadyOrdered:rows.filter(r=>r.state==='ordered'),available:rows.filter(r=>r.state==='available'),uncertain:rows.filter(r=>r.state==='uncertain'),
    orderReports:((task.orderReports as any[])||[]).map(r=>({reportedAt:r.reportedAt,items:r.items.map(item)})),orderCorrections:((task.orderCorrections as any[])||[]).map(c=>({at:c.at,itemNames:c.itemNames})),
    priorPurchases:(task.priorPurchases as any[]||[]).map(item),orderedItems:(task.orderedItems as string[]||[]).filter(n=>!(task.orderCorrections as any[]||[]).some(c=>c.itemNames.includes(n))),status:task.status};
}

// A fact projection for reasoning, not a dialogue tree. Do not include other people's raw source quotes.
export function coordinationContext(records:AgentRecord[],events:readonly JournalEvent[],actor:'owner'|'cook',home:string,onlyTask?:string,clock?:WorkClock){
  return records.filter(r=>r.kind==='task'&&(!onlyTask||r.id===onlyTask)).map(task=>({
    taskId:task.id,date:task.date,categories:task.categories,status:task.status,waitingOn:task.waitingOn,
    ...(clock?{relevance:taskRelevance(task,events,clock)}:{}),
    parentTaskId:task.parentTaskId||null,activeAmendmentId:task.activeAmendmentId||null,
    ownerPlanning:task.ownerPlanning?{status:(task.ownerPlanning as any).status,...actor==='owner'?{summary:(task.ownerPlanning as any).summary}:{}}:null,
    ownerStockDecision:ownerStockDecision(task)?{decision:ownerStockDecision(task).decision,reportedBy:'owner',at:ownerStockDecision(task).at}:null,
    previousPlan:task.previousPlan?{taskId:(task.previousPlan as any).taskId,date:(task.previousPlan as any).date,
      meals:((task.previousPlan as any).mealIds||[]).map((mid:string)=>records.find(r=>r.id===mid)?.name),items:((task.previousPlan as any).items||[]).map(item)}:null,
    selectedMeals:(task.mealIds as string[]||[]).map(id=>{const m=records.find(r=>r.kind==='meal'&&r.id===id);return {id,name:m?.name,category:m?.category};}),
    ingredientsConfirmed:task.ingredientsConfirmed,ingredients:(task.items as AgentItem[]||[]).map(item),
    stock:(task.stock as any[]||[]).map(item),cookStockCheckComplete:task.stockComplete,
    additionalPurchases:task.additionalPurchases?{status:(task.additionalPurchases as any).status,recordedAt:(task.additionalPurchases as any).recordedAt}:{status:'not_answered'},purchases:purchaseView(task),
    additionalPurchasesCheck:task.additionalPurchasesCheck?{status:(task.additionalPurchasesCheck as any).status,at:(task.additionalPurchasesCheck as any).at}:null,
    questions:records.filter(r=>r.kind==='question'&&r.targetId===task.id).map(r=>({id:r.id,question:r.question,status:r.status,waitingOn:r.waitingOn,...clock?{relevance:recordRelevance(r,records,events,clock)}:{}})),
    householdNeeds:records.filter(r=>r.kind==='need'&&['needed','ordered'].includes(r.status)&&(!r.taskId||r.taskId===task.id)).map(r=>({id:r.id,name:r.name,quantity:r.quantity,status:r.status})),
    communications:records.filter(r=>r.kind==='message'&&r.taskId===task.id&&(actor==='owner'||r.recipientRole==='cook')&&
      r.binding===(r.recipientRole==='owner'?task.ownerBinding:task.cookBinding)).slice(-12).map(m=>{
      const outcome=events.find(e=>e.kind==='coordination_delivery'&&e.householdId===home&&e.key===m.id);
      return {recipient:m.recipientRole,purpose:m.purpose,text:m.text,status:outcome?.status||'not_sent',parts:['text','audio'].map(part=>{
        const send=events.find(e=>e.kind==='coordination_send_result'&&e.key===`${m.id}:${part}`);
        const delivery=send?.messageId?events.filter(e=>e.kind==='message_status'&&(e.status as any)?.id===send.messageId).map(e=>(e.status as any).status):[];
        return {part,sendStatus:send?.status||'not_sent',delivery};})};}),
  }));
}

export const conversationInstructions=`
CONVERSATIONAL OUTCOME: act like a capable assistant entrusted with a household task. Reason about what each person needs to know and what they already know from coordinationContext. Do not follow a fixed dialogue sequence, keyword trigger, reply template, mandatory acknowledgement phrase or repeated checklist. Generate your own useful wording and next action from the facts and current conversation.
For a genuinely needed new cook stock-check handoff, make the agreed date, meal categories and actual selected dishes understandable, convey ALL owner-confirmed ingredients and supplied quantities, and invite availability/other-purchase reports. If the owner has validly waived checking or supplied availability, a concise cooking instruction or changed-plan update is appropriate instead; do not manufacture another stock check. A combined ingredient list stays combined. Delivered context can support a concise later correction. Never invent missing quantities or recipes.
STOCK CHECK RESOLVED MEANS ACT: when a stock check completes with every needed ingredient available (cook report or owner confirmation) and no purchase is outstanding, do not stop at informing the owner. In the SAME turn also propose_message the cooking instruction to the cook (purpose=notification) so cooking starts without the owner asking; skip it only when the owner explicitly deferred or cancelled cooking. Never end a turn without responding to the current speaker either: when their message leaves no further action for them, send a short natural acknowledgement to that speaker (or the substantive next message, such as the cooking instruction). Keep acknowledgements brief and conversational; never recite their own report back to them.
When the cook answers about other purchases, record_additional_purchases preserves that answer (including none) for the task. Use record_need for the actual separate items; do not add them to usual recipes. Keep incomplete/ambiguous answers open and clarify only missing facts. Read each task's additionalPurchases.status before composing: none means the cook HAS ANSWERED that nothing else is needed, not that the answer is absent. A later quantity-only ingredient edit does not invalidate this independent answer. Ask about changed-item availability when useful, but do not reopen the already-settled extras question without a real new reason. Do not copy an old handoff's questions blindly into a correction.
Interpret owner ordering from natural context, not a prescribed phrase. Record only actual reported purchases against the correct list; future intention is not ordering. Partial reports remain partial. Use purchaseView.toOrder for NEW purchase suggestions; alreadyOrdered is information about pending orders, not a request to buy again. Same-name items in later meals are not automatically covered by a different earlier order; clarify whether a shared outstanding need suffices. Preserve recipe ingredients and old order history.
After a supported owner order report, consider what update the cook needs. When the outstanding agreed purchases are all ordered, ensure the cook is informed in your own conversational Hinglish, unless already informed; distinguish items already available from items purchased, and ordered from received. For a useful new order-progress notice, use propose_message purpose=order_update with the relevant taskId. Its existingDelivery/alreadyRepresented result means the same recorded order state already has a notice; do not restate it via another purpose. A partial update may be useful without claiming everything is ordered. If the recipient window is closed, retain the task/order facts and explain the actual communication limitation. All words are model-generated; bookkeeping and delivery remain source-backed.`;

export const conversationReviewInstructions=`
CONVERSATIONAL GOAL REVIEW: evaluate the whole current turn against coordinationContext, sourceEvidence and previewState, not a canned sentence. Return conversationChecks explicitly. A check may be true when not applicable or already satisfied by prior context; do not create irrelevant chores to satisfy the schema.
handoffSufficient: WHEN a handoff is due, does the cook have or will the proposed message supply the correct date/meals/dishes and every confirmed ingredient/quantity needed to understand the current task? An initial cook meal request is NOT yet an ingredient handoff: asking the owner to choose while acknowledging the cook is valid. Do not demand dishes/ingredients before the owner supplies them or call that normal waiting state incomplete. Initial ingredient handoffs need context; subsequent corrections can be short if prior information actually reached the cook. Do not require one ingredient list per dish when only a combined list is known.
extrasHandled: is the opportunity to report other kitchen purchases addressed when relevant, or already answered/communicated? Inspect coordinationContext[*].additionalPurchases.status explicitly. none is a settled answer that NO extra items are needed; it is not missing data. A quantity-only correction does not invalidate that answer. Asking again about extra purchases without a new reason is a concrete repetition failure, even if the prior message used that question. Preserve a clear no-extras answer, record explicit extra needs, and do not rewrite usual recipes. Do not block progress merely because a separate response to a newly asked question has not yet arrived.
purchaseStateAccurate: are actual owner-reported purchases persisted and used, partial/intended/ordered/received distinctions preserved, and already-ordered items excluded from NEW buy suggestions? Listing them as already ordered is valid. Check missing state actions as well as false prose.
participantsInformed: is the useful next actor addressed with the facts they need? An owner full-order report should result in a cook update unless already communicated or presently impossible (explain/retain that limitation). If the cook message is missing entirely, request coordinator repair (repairTarget=both or state), not a rewrite of an owner acknowledgement.
repetitionAppropriate: are questions and notices justified by new uncertainty/facts rather than repeating settled context? Repeated owner order reports must not duplicate cook notifications. Acknowledge the owner naturally if useful.
False checks need concrete issues and revise/clarify/block; true checks have no invented stylistic complaints. For an existing incomplete message use message-only repair; for a missing action, missing recipient or wrong state return repairTarget=both/state. An approved review requires all seven checks true and an empty issues array. These are fallible semantic judgments, never lexical guarantees.`;
