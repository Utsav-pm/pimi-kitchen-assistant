import type {AgentRecord} from './agent-state.ts';
import type {JournalEvent} from './journal.ts';
import {threadProgress,linkedMessages,messageProgress} from './coordination-threads.ts';
import type {ThreadAnswer} from './coordination-threads.ts';
import {localDate} from './households.ts';

export type WorkClock={sourceLocalDate:string;responseLocalDate:string;timezone:string;bindings:{owner?:string;cook?:string}};
function sourceRecency(record:AgentRecord,events:readonly JournalEvent[],clock:WorkClock){
  const keys=new Set((record.evidence||[]).map(e=>e.messageKey));
  const sources=events.filter(e=>e.kind==='message_received'&&!!e.key&&keys.has(e.key));
  const days=sources.map(e=>localDate(String(e.serviceWindowAt||e.at),clock.timezone)).sort();
  return {latestSourceLocalDate:days.at(-1)||null,recentSourceKeys:sources.filter(e=>localDate(String(e.serviceWindowAt||e.at),clock.timezone)>=clock.responseLocalDate).map(e=>e.key!)};
}
// Facts for model relevance judgments, never task expiry, cancellation or a reason to discard history.
export function taskRelevance(task:AgentRecord,events:readonly JournalEvent[],clock:WorkClock){
  const date=typeof task.date==='string'?task.date:null;
  const temporalScope=!date?'undated':date<clock.responseLocalDate?'past':date===clock.responseLocalDate?'today':'future';
  const closed=['completed','cancelled'].includes(task.status);
  return {date,temporalScope,lifecycleStatus:task.status,waitingOn:task.waitingOn||'none',
    defaultSummary:closed?'history_unless_present_obligation':temporalScope==='past'?'history_unless_present_consequence':temporalScope==='today'?'current_work':temporalScope==='future'?'upcoming_plan':'assess_scope',
    ...sourceRecency(task,events,clock),orderReportCount:(task.orderReports as unknown[]||[]).length};
}

export function recordRelevance(record:AgentRecord,records:AgentRecord[],events:readonly JournalEvent[],clock:WorkClock){
  if(record.kind==='task')return taskRelevance(record,events,clock);
  const target=records.find(r=>r.id===(record.kind==='question'?record.targetId:record.taskId));
  const parent=target?.kind==='task'?taskRelevance(target,events,clock):null;
  return {recordKind:record.kind,lifecycleStatus:record.status,...sourceRecency(record,events,clock),
    parentTaskId:target?.kind==='task'?target.id:null,
    parentTaskRelevance:parent,
    defaultSummary:parent&&(parent.temporalScope==='past'||['completed','cancelled'].includes(parent.lifecycleStatus))?'history_unless_present_consequence':'assess_present_consequence'};
}

export function threadWorkContext(thread:AgentRecord,records:AgentRecord[],events:readonly JournalEvent[],clock:WorkClock){
  const answer=(thread.answers as ThreadAnswer[]||[]).at(-1);
  const returns=answer?linkedMessages(records,thread.id,'answer',answer.version).map(m=>messageProgress(m,events)):[];
  return {threadId:thread.id,taskId:thread.taskId||null,taskDate:records.find(r=>r.kind==='task'&&r.id===thread.taskId)?.date||null,
    ...threadProgress(thread,records,events,clock.responseLocalDate,clock.bindings),relevance:recordRelevance(thread,records,events,clock),
    answerReturn:{answerAvailable:!!answer,answerComplete:answer?.complete||false,answerVersion:answer?.version||0,answerAt:answer?.at||null,
      answerLocalDate:answer?.at?localDate(answer.at,clock.timezone):null,linkedReturnCount:returns.length,latestAnswerDelivered:returns.some(r=>r.delivered),
      undeliveredAnswer:!!answer&&!returns.some(r=>r.delivered)}};
}

export function currentWorkContext(records:AgentRecord[],events:readonly JournalEvent[],actor:'owner'|'cook',clock:WorkClock){
  const tasks=records.filter(r=>r.kind==='task').map(t=>({taskId:t.id,...taskRelevance(t,events,clock)}));
  const pendingThreads=records.filter(r=>r.kind==='thread'&&(r.requesterRole===actor||r.responderRole===actor)).map(t=>threadWorkContext(t,records,events,clock))
    .filter(t=>!['resolved','cancelled','expired'].includes(t.phase)&&t.reason!=='participant_binding_changed');
  const openQuestions=records.filter(r=>r.kind==='question'&&r.status==='open'&&!(actor==='cook'&&records.some(t=>t.id===r.targetId&&t.kind==='rule'&&t.audience==='owner')))
    .map(q=>({questionId:q.id,waitingOn:q.waitingOn,topic:q.topic,relevance:recordRelevance(q,records,events,clock)}));
  const independentNeeds=records.filter(r=>r.kind==='need'&&!r.taskId&&['needed','ordered'].includes(r.status)).map(r=>({needId:r.id,name:r.name,quantity:r.quantity||'',status:r.status}));
  return {sourceLocalDate:clock.sourceLocalDate,responseLocalDate:clock.responseLocalDate,tasks,independentNeeds,pendingThreads,openQuestions};
}

export const currentWorkInstructions=`
CURRENT-ACTION RELEVANCE: currentWork and each task's relevance are factual context, not an instruction to list every stored record. For a general status/pending/next-step question, answer what needs this recipient's attention NOW. Prioritize current work and genuinely outstanding independent needs; summarize the useful next action, not a dated task ledger. A historical unfinished meal's waiting/ready status alone does NOT establish that anyone should still choose its dishes, confirm ingredients, or check its stock today. Do not enumerate old meal dates or completed/cancelled meals just because the records exist. Do not append a history audit, bookkeeping explanation, or a request to clear old tasks when the person did not ask for one.
Scope follows the task into its questions, stock/order threads and old failures. pendingThreads/openQuestions are diagnostic candidates for assessment, NOT a list of mandatory present actions. A past meal's open clarification or blocked response_processing_failed flag does not by itself require an owner decision or historical explanation today. nextActor=assistant is an operational recovery label, not proof that the person needs anything now. answerVersion=0/answerAvailable=false means no answer exists to return; do not call it a missing answer relay. Where an answer does exist, assess answerReturn: its date, completeness, actual delivery and present consequence. An old partial answer or failed processing attempt cannot by itself revive an obsolete meal; an actually relevant unreturned answer or continuing purchase issue must still be handled. Never infer completed/settled history from the absence of current action. Only explicit context can establish continued relevance; do not revive every old question to avoid an all-clear phrase.
A pure status question supplies no new task fact, decision, cancellation or deferral. Read existing state and answer it; do not change old task/thread/question records as housekeeping, including set_waiting_disposition or set_cook_update_disposition, merely because a record is old, blocked or its recipient unavailable. Keeping an unchanged record is sufficient preservation; a no-current-action reply needs no bookkeeping tool calls to justify it. This does not prevent a genuine new answer, decision or explicit change request in the same input from being recorded and acted on.
Preserve real carry-forward: independent needed/ordered household items, a supported outstanding purchase/receipt issue, and an actual unanswered return obligation can matter after a meal date. Assess the underlying sources and thread progress: an old unanswered meal-planning/stock question is not automatically a present chore; an actual answer owed to its requester must not disappear. Ordered is not received, but absence of a receipt record for every historic meal order is not evidence that all those orders remain overdue today. recentSourceKeys indicates evidence recency only, not automatic proof of an explicit continuation. Mention an older item only with a supported present consequence, or when the person asks about that history/continues that task. Use source-local date for interpreting their message, response-local date for what is current now; late updates retain their original task/date.
History remains available through get_context: retrieve it when specifically relevant. Calendar age never authorizes cancellation/completion/deletion, changing dates, bulk cleanup, or new reminders/messages. No current meal is not the same as nothing outstanding: consider independent needs and genuine obligations. If nothing currently actionable is supported, say that briefly without inventing work or making broader all-clear claims. In particular, a narrow statement that no CURRENT action is pending can be correct while historical meal records remain waiting: it does not assert that those meals were completed or their records closed. Do not add those old records back as a caveat. For a relevance-only rewrite, omitting obsolete dates and meal details from the summary is NOT loss of saved facts; preserve facts in the records and preserve every detail actually needed for a current handoff or specifically requested history. Apply the recipient's brevity preference to the content chosen, not just removal of bullets. Use natural concise wording with necessary facts; no fixed template, mandatory follow-up question or universal word count.`;

export const currentWorkReviewInstructions=`
CURRENT-ACTION REVIEW: assess currentWorkRelevant and responseConcise explicitly, using currentWork, task relevance, sourceEvidence, actual request and recipient memory. currentWorkRelevant is false when a general current-status answer unnecessarily lists historical unfinished/completed/cancelled meals, their dates or obsolete setup chores without a supported present consequence. Factually accurate history can still fail relevance. It is also false when the answer hides a real independent shortage, supported outstanding purchase/receipt issue or required answer return merely due to age, invents present work, or falsely says nothing is outstanding. Explicit history questions and supported late continuations may correctly discuss past dates. Do not require a present-action answer to list or clean up every old record in previewState.
Apply the same relevance assessment to ALL checks: an obsolete meal's open question is not a current owner decision merely because waitingOn=owner, and blocked/nextActor=assistant does not mean a new answer is owed. Inspect answerReturn rather than inferring a relay from an operational failure. For a status-only reply with no task mutation or cook message, a preserved historical clarification does not make ownerScopeSettled, participantsInformed or returnObligationsHandled false without a specific supported CURRENT consequence. Do not switch to another review category to reintroduce historical chores rejected by currentWorkRelevant. Preserving an old thread/question means retaining its record, not mentioning it in every reply. Explain any actual missing current action with its source and present consequence; otherwise let the concise current answer pass. Do not invent unsupported claims that all old plans are settled.
For a pure status question without new facts/decisions, reject proposed historical task/thread/question mutations made just to tidy, defer or justify the summary. Such writes are not necessary preservation; unchanged records already preserve history. Use state/both repair to discard those unrequested staged mutations, then review the concise current answer. Accept genuine current facts/explicit instructions and actual required answer returns when independently supported; do not confuse those with automatic historical housekeeping.
responseConcise means the exact messages select only detail useful for THIS request and apply the recipient's brevity preference. No bullets alone is insufficient: an unnecessary historical paragraph still fails. Specifically reject a caveat that older plans are still waiting, even WITHOUT dates, or an offer to revive/clear them after saying nothing current needs action. That historical housekeeping is not useful to a current-status question unless explicitly requested or tied to a real present consequence. Set currentWorkRelevant and responseConcise false for that caveat; remove it with message-only repair. A detailed handoff or specifically requested history may legitimately need more detail. No fixed length threshold. For only relevance/length defects, identify the unnecessary content and use message-only repair while preserving all real facts/history; do not demand cancellation or bulk cleanup. Require state/return repairs only for actual missing authorized actions, not to make a summary pass. Do not oscillate between demanding old waiting tasks be listed and rejecting them as irrelevant: their retained lifecycle status is not evidence of current actionability. A scoped no-current-action answer is valid when the supplied facts support no current task, independent need or genuine obligation; it does not claim historical completion.`;
