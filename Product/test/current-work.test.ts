import assert from 'node:assert/strict';
import {test} from 'node:test';
import {currentWorkContext,taskRelevance} from '../src/current-work.ts';
import type {WorkClock} from '../src/current-work.ts';
import type {AgentRecord} from '../src/agent-state.ts';
import type {JournalEvent} from '../src/journal.ts';

const clock:WorkClock={sourceLocalDate:'2026-10-08',responseLocalDate:'2026-10-09',timezone:'Asia/Kolkata',bindings:{owner:'owner-binding',cook:'cook-binding'}};
const record=(id:string,kind:AgentRecord['kind'],extra:Record<string,unknown>={}):AgentRecord=>({id,kind,version:1,status:'waiting',evidence:[],...extra});

test('current action projection distinguishes stale open meals and closed history without losing current/future tasks or needs',()=>{
  const records=[record('old','task',{date:'2026-09-23',waitingOn:'owner'}),record('today','task',{date:'2026-10-09'}),
    record('tomorrow','task',{date:'2026-10-10'}),record('done','task',{date:'2026-10-09',status:'completed'}),record('cancelled','task',{date:'2026-09-25',status:'cancelled'}),
    record('oil','need',{name:'mustard oil',status:'needed'}),record('soap','need',{name:'dish soap',status:'ordered'}),record('rice','need',{name:'rice',status:'received'})];
  const before=structuredClone(records),view=currentWorkContext(records,[],'owner',clock);
  assert.deepEqual(view.tasks.map(t=>t.defaultSummary),['history_unless_present_consequence','current_work','upcoming_plan','history_unless_present_obligation','history_unless_present_obligation']);
  assert.deepEqual(view.independentNeeds.map(n=>[n.name,n.status]),[['mustard oil','needed'],['dish soap','ordered']]);
  assert.equal(view.tasks.length,5);assert.deepEqual(records,before);
});

test('response-local date classifies late input while source recency does not rewrite or reactivate a historical meal',()=>{
  const task=record('old','task',{date:'2026-10-08',evidence:[{messageKey:'late',quote:'Update the old list'}]});
  const events:JournalEvent[]=[{kind:'message_received',key:'late',at:'2026-10-08T19:00:00Z',serviceWindowAt:'2026-10-08T19:00:00Z'}];
  const view=taskRelevance(task,events,clock);
  assert.equal(view.temporalScope,'past');assert.deepEqual(view.recentSourceKeys,['late']);assert.equal(view.date,'2026-10-08');
  assert.equal(view.defaultSummary,'history_unless_present_consequence');assert.equal(task.status,'waiting');
  const delayed=taskRelevance(task,[{...events[0],serviceWindowAt:'2026-10-08T18:00:00Z'}],clock);
  assert.deepEqual(delayed.recentSourceKeys,[]);
});

test('actual answer return survives old/closed meal context while expired and replaced-party obligations stay excluded',()=>{
  const base={taskId:'old',requesterRole:'owner',responderRole:'cook',requesterBinding:'owner-binding',responderBinding:'cook-binding',expectsResponse:true,
    answers:[{version:1,summary:'An actual supported answer',complete:true,sourceKeys:['answer'],at:'2026-10-08T18:00:00Z'}]};
  const records=[record('old','task',{date:'2026-10-07',status:'completed'}),record('return','thread',base),
    record('expired','thread',{...base,expiresOn:'2026-10-08'}),record('replaced','thread',{...base,responderBinding:'old-cook-binding'})];
  const view=currentWorkContext(records,[],'owner',clock);
  assert.equal(view.tasks[0].defaultSummary,'history_unless_present_obligation');
  assert.deepEqual(view.pendingThreads.map(o=>[o.threadId,o.phase,o.nextActor]),[['return','answer_ready','assistant']]);
  assert.equal(view.pendingThreads[0].answerReturn.undeliveredAnswer,true);
});

test('historical blocked threads and questions inherit meal scope without turning operational failures into answer returns',()=>{
  const common={taskId:'old',requesterRole:'owner',responderRole:'cook',requesterBinding:'owner-binding',responderBinding:'cook-binding',expectsResponse:true,sourceKey:'question'};
  const records=[record('old','task',{date:'2026-10-04'}),record('current','task',{date:'2026-10-09'}),
    record('no-answer','thread',{...common,answers:[]}),record('partial','thread',{...common,answers:[{version:3,summary:'Still deciding',complete:false,sourceKeys:['answer'],at:'2026-10-06T08:00:00Z'}]}),
    record('old-clarification','question',{targetId:'old',waitingOn:'owner',topic:'order',status:'open'}),
    record('current-clarification','question',{targetId:'current',waitingOn:'owner',topic:'order',status:'open'})];
  const events:JournalEvent[]=[{kind:'message_received',key:'question',householdId:'home',at:'2026-10-04T08:00:00Z'},
    {kind:'message_received',key:'answer',householdId:'home',participantBinding:'cook-binding',at:'2026-10-06T08:00:00Z'},
    {kind:'message_received',key:'old-failure',householdId:'home',participantBinding:'cook-binding',at:'2026-10-06T09:00:00Z'},
    {kind:'reply_skipped',key:'old-failure',at:'2026-10-06T09:01:00Z'}];
  const before=structuredClone(records),view=currentWorkContext(records,events,'owner',clock);
  assert.equal(view.pendingThreads[0].phase,'blocked');assert.equal(view.pendingThreads[0].nextActor,'assistant');
  assert.equal(view.pendingThreads[0].answerReturn.answerAvailable,false);assert.equal(view.pendingThreads[0].answerReturn.undeliveredAnswer,false);
  assert.equal(view.pendingThreads[1].answerReturn.answerVersion,3);assert.equal(view.pendingThreads[1].answerReturn.answerLocalDate,'2026-10-06');
  assert.equal(view.pendingThreads[1].relevance.defaultSummary,'history_unless_present_consequence');
  assert.deepEqual(view.openQuestions.map(q=>q.relevance.defaultSummary),['history_unless_present_consequence','assess_present_consequence']);
  assert.deepEqual(records,before);
});

test('delivered partial answer is distinguished from waiting for a new answer without replaying its previous return',()=>{
  const thread=record('thread','thread',{requesterRole:'owner',responderRole:'cook',requesterBinding:'owner-binding',responderBinding:'cook-binding',expectsResponse:true,
    answers:[{version:1,complete:false,summary:'Partial answer',sourceKeys:[],at:'2026-10-09T08:00:00Z'}]});
  const message=record('return','message',{recipientRole:'owner',media:'text',threadLinks:[{threadId:'thread',kind:'answer',answerVersion:1}]});
  const events:JournalEvent[]=[{kind:'coordination_send_result',key:'return:text',status:'accepted',messageId:'provider',at:'2026-10-09T08:01:00Z'},
    {kind:'message_status',status:{id:'provider',status:'delivered'},at:'2026-10-09T08:01:01Z'}];
  const view=currentWorkContext([thread,message],events,'owner',clock);
  assert.equal(view.pendingThreads[0].phase,'awaiting_answer');
  assert.equal(view.pendingThreads[0].answerReturn.latestAnswerDelivered,true);
  assert.equal(view.pendingThreads[0].answerReturn.undeliveredAnswer,false);
});
