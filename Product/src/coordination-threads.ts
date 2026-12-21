import {createHash} from 'node:crypto';
import type {AgentRecord,MessageDraft} from './agent-state.ts';
import type {JournalEvent} from './journal.ts';
import {strictObject,nullableString,stringSchema} from './agent-model.ts';

export const threadPolicy='durable-coordination-threads-v1';
// Historical review receipts remain inspectable after removal of foreground review.
export type ThreadChecks={requestsTracked:boolean;responsesMatched:boolean;returnObligationsHandled:boolean;closureSupported:boolean;issues:string[]};
export function threadReviewIssues(review:{threadChecks?:ThreadChecks}){
  const c=review.threadChecks,fields=['requestsTracked','responsesMatched','returnObligationsHandled','closureSupported'] as const;
  if(!c||fields.some(k=>typeof c[k]!=='boolean')||!Array.isArray(c.issues)||c.issues.some(i=>typeof i!=='string'||!i.trim()||i.length>2000))return [{category:'other',messageId:null,detail:'Incomplete historical thread review.'}];
  return fields.some(k=>!c[k])||c.issues.length?[{category:'meaning',messageId:null,detail:c.issues.join(' ')||'Thread review did not approve every check.'}]:[];
}
export type ThreadAnswer={version:number;summary:string;complete:boolean;sourceKeys:string[];at:string};
export type ThreadLink={threadId:string;kind:'question'|'answer'|'notice';answerVersion:number};
export type MessageCoordination={replyTo:string|null;request:{threadId:string|null;goal:string;expiresOn:string|null}|null};
export const messageCoordinationSchema=strictObject({replyTo:nullableString,request:{anyOf:[{type:'null'},strictObject({threadId:nullableString,goal:stringSchema,expiresOn:nullableString})]}});
export const threadFingerprint=(value:unknown)=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
export function linkedMessages(records:AgentRecord[],threadId:string,kind?:ThreadLink['kind'],version?:number){
  return records.filter((r):r is MessageDraft=>r.kind==='message'&&((!kind&&version===undefined&&r.contextThreadId===threadId)||(r.threadLinks as ThreadLink[]||[]).some(l=>l.threadId===threadId&&(!kind||l.kind===kind)&&(version===undefined||l.answerVersion===version))));
}
export function messageProgress(message:MessageDraft,events:readonly JournalEvent[]){
  const parts=((message.media||(message.recipientRole==='cook'?'text_audio':'text'))==='text_audio'?['text','audio']:['text']).map(part=>{
    const result=events.find(e=>e.kind==='coordination_send_result'&&e.key===`${message.id}:${part}`);
    const statuses=result?.messageId?events.filter(e=>e.kind==='message_status'&&(e.status as any)?.id===result.messageId).map(e=>(e.status as any).status):[];
    return {part,attempted:events.some(e=>e.kind==='coordination_send_attempt'&&e.key===`${message.id}:${part}`),status:result?.status||'not_sent',delivered:statuses.some(s=>['delivered','read','played'].includes(s)),delivery:statuses};
  });
  const outcome=events.find(e=>e.kind==='coordination_delivery'&&e.key===message.id);
  return {messageId:message.id,parts,delivered:parts.every(p=>p.delivered),attempted:parts.some(p=>p.attempted||p.status!=='not_sent'),status:outcome?.status||'queued'};
}
export function threadProgress(thread:AgentRecord,records:AgentRecord[],events:readonly JournalEvent[],today:string,bindings:{owner?:string;cook?:string}){
  const answers=thread.answers as ThreadAnswer[]||[],answer=answers.at(-1);
  const replies=linkedMessages(records,thread.id,thread.expectsResponse?'answer':'notice',thread.expectsResponse?answer?.version:0);
  const delivered=replies.some(m=>messageProgress(m,events).delivered);
  const result=(phase:string,nextActor:string,reason:string|null=null)=>({phase,nextActor,reason,answerVersion:answer?.version||0});
  if(thread.status==='cancelled')return result('cancelled','none');
  if(bindings[thread.requesterRole as 'owner'|'cook']!==thread.requesterBinding||bindings[thread.responderRole as 'owner'|'cook']!==thread.responderBinding)return result('blocked','none','participant_binding_changed');
  if(delivered&&(!thread.expectsResponse||answer?.complete))return result('resolved','none');
  if(thread.expiresOn&&String(thread.expiresOn)<today)return result('expired','none','scope_expired');
  if(thread.expectsResponse){
    const requestIndex=events.findIndex(e=>e.kind==='message_received'&&e.key===thread.sourceKey),source=events[requestIndex];
    const assessed=new Set((thread.assessments as {sourceKeys:string[]}[]||[]).flatMap(a=>a.sourceKeys));
    const answeredThrough=Math.max(requestIndex,...answers.flatMap(a=>a.sourceKeys.map(key=>events.findIndex(e=>e.kind==='message_received'&&e.key===key))));
    if(source&&events.slice(answeredThrough+1).some(e=>e.kind==='message_received'&&e.householdId===source.householdId&&e.participantBinding===thread.responderBinding&&!!e.key&&!assessed.has(e.key)&&events.some(r=>r.kind==='reply_skipped'&&r.key===e.key)))
      return result('blocked','assistant','response_processing_failed');
  }
  if(!thread.expectsResponse)return result(replies.some(m=>messageProgress(m,events).status==='incomplete')?'blocked':'notification_pending','assistant',null);
  if(answer){
    const deferral=thread.cookDeferral as any;
    if(!answer.complete&&thread.requesterRole==='cook'&&deferral?.status==='deferred'&&deferral.answerVersion===answer.version)return result('deferred','owner','owner_side_pending');
    if(delivered)return result('awaiting_answer',String(thread.responderRole),'partial_answer_relayed');
    if(replies.length)return result(replies.some(m=>['blocked','incomplete'].includes(String(messageProgress(m,events).status)))?'relay_blocked':'relay_pending','assistant');
    return result('answer_ready','assistant');
  }
  const questions=linkedMessages(records,thread.id,'question');
  if(!questions.length)return result('question_missing','assistant');
  if(!questions.some(m=>messageProgress(m,events).delivered))return result(questions.some(m=>['blocked','incomplete'].includes(String(messageProgress(m,events).status)))?'question_blocked':'question_pending','assistant');
  const latest=(thread.assessments as any[]||[]).at(-1);
  return result(latest?.relation==='ambiguous'?'needs_clarification':'awaiting_answer',String(thread.responderRole));
}
export function threadContext(records:AgentRecord[],events:readonly JournalEvent[],home:string,actor:'owner'|'cook',today:string,bindings:{owner?:string;cook?:string},replyProviderId?:string,query=''){
  return records.filter(r=>r.kind==='thread'&&(r.requesterRole===actor||r.responderRole===actor)&&(!query||r.id===query||r.taskId===query||String(r.goal).toLowerCase().includes(query.toLowerCase()))).map(t=>{
    const progress=threadProgress(t,records,events,today,bindings);
    const messages=linkedMessages(records,t.id).map(m=>({id:m.id,recipient:m.recipientRole,text:m.text,links:m.threadLinks,...messageProgress(m,events)}));
    const quoted=!!replyProviderId&&messages.some(m=>events.some(e=>e.kind==='coordination_send_result'&&e.messageId===replyProviderId&&String(e.key).startsWith(`${m.id}:`)));
    const task=records.find(r=>r.kind==='task'&&r.id===t.taskId);
    return {id:t.id,goal:t.goal,requestGoals:t.requestGoals,taskId:t.taskId,taskDate:task?.date,pastMeal:!!task?.date&&String(task.date)<today,requester:t.requesterRole,responder:t.responderRole,expectsResponse:t.expectsResponse,
      expiresOn:t.expiresOn,createdAt:t.createdAt,answers:((t.answers as ThreadAnswer[])||[]).map(a=>({...a,reportedBy:t.responderRole})),assessments:t.assessments,
      cookDeferral:t.cookDeferral?{status:(t.cookDeferral as any).status,answerVersion:(t.cookDeferral as any).answerVersion,...actor==='owner'?{reason:(t.cookDeferral as any).reason}:{}}:null,progress,quoted,messages};
  }).filter(t=>t.progress.phase!=='blocked'||t.progress.reason!=='participant_binding_changed')
    .filter(t=>query||t.quoted||!['resolved','cancelled','expired'].includes(t.progress.phase)||t.answers?.length)
    .sort((a,b)=>Number(b.quoted)-Number(a.quoted)||Number(['resolved','cancelled','expired'].includes(a.progress.phase))-Number(['resolved','cancelled','expired'].includes(b.progress.phase))||Number(a.pastMeal)-Number(b.pastMeal)||
      (['resolved','cancelled','expired'].includes(a.progress.phase)?String(b.createdAt).localeCompare(String(a.createdAt)):0))
    .slice(0,30);
}

export const threadInstructions=`
COORDINATION THREADS: You are the ONLY conversational speaker. A background supervisor identifies unfinished obligations but never talks to people itself. Use coordinationThreads as authoritative requester/responder context; do not rely only on the current person's chat history. This applies equally to timing questions, cook meal requests, ingredient/stock checks, extras, owner ordering and other supported household coordination.
Every propose_message needs coordination metadata. If you ask the OTHER person for a response/action, set coordination.request to a goal and an explicit scope expiry date when known. This atomically records a thread with the current person as requester and the recipient as responder. Use expiresOn=today for explicitly today-only questions; leave null when scope is not established. Do not invent a meal task for a standalone question. Informational messages that ask nothing use request=null. Set replyTo to the thread whose answer this message returns, or null. One message can RETURN an earlier answer and REQUEST the next step simultaneously; a cook checklist can return the selected meals while requesting stock, and an owner shopping message can return stock findings while requesting order progress. Questions directed to the current person are ordinary conversation, not a cross-party delegation.
When incoming content answers an open thread, call record_thread_response with its exact thread ID, a shared factual summary, and relation=complete or partial before composing the return message. Source matching is semantic, never based on a fixed phrase. The actual responder supplies answer evidence; a future intention is partial for an action-completion goal. For multiple candidate threads, use quoted-message links when available and clarify genuine ambiguity rather than guessing. Record relation=ambiguous or unrelated when that is the actual relation so the supervisor does not keep reprocessing the same input. Use unchanged for a repeated report of the same already-recorded answer rather than creating another version/notification. Keep unrelated updates in their own context. Distinguish a complete meal choice from partial category selections, stock checking from order completion, and ordered from delivered.
Recording an answer is NOT closing the loop. Relay the supported answer to the original requester using propose_message with coordination.replyTo=thread.id, except a non-actionable partial answer owed to the cook may be explicitly deferred with set_cook_update_disposition while owner planning continues. Deferral remains open, never delivered. Its words are yours, not a transcript dump. Attribute the actual responder's actions/commitments correctly: the assistant is not the person arriving, cooking or placing a purchase merely because the responder used first person. Write shared answer summaries with the responder's identity clear, and preserve that attribution in the return message. The return message must carry the thread's latest answer version. If you forget to relay without a valid deferral, the supervisor will bring back that obligation. If the recipient cannot currently receive a message, preserve the answer and explain the limitation; no false sent/delivered claim. Do not require an endless extra acknowledgement from the requester.
When you need to clarify the SAME still-unanswered request, use request.threadId. A NEW question or changed date after an answer is complete must use request.threadId=null to create a new obligation, even if it concerns the same topic/person. Never reuse a resolved thread's old answer as proof a new question is answered. For responder corrections to the SAME original answer, record a NEW source-backed answer version and return the update once. cancel_thread is for explicit cancellation by an involved person, not for pretending a failed send is resolved. Never reassign a prior participant's thread to a replacement contact.
On a supervisor wake, evaluate the supplied outstanding thread and related current threads. Do not re-acknowledge the sender by habit. Resolve a matched answer/return obligation, clarify only real ambiguity, or record unrelated/ambiguous assessment. final.message may be empty for this background turn. Do not send repeated reminders when no answer arrived, and do not replay a previous uncertain send. All drafting still goes through you and the existing review/outbox.`;
