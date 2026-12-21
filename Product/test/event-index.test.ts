import assert from 'node:assert/strict';
import {test} from 'node:test';
import {indexedEvents,invalidateEventIndex} from '../src/event-index.ts';
import {pendingMessages} from '../src/store.ts';
import {agentState} from '../src/agent-state.ts';
import type {JournalEvent} from '../src/journal.ts';

const row=(kind:string,key:string,extra:Record<string,unknown>={}):JournalEvent=>({kind,key,at:'2026-10-08T12:00:00Z',...extra});
test('indexed pending view preserves admission/terminal semantics through appends and reconstruction',()=>{
  const events:JournalEvent[]=[];
  const reference=()=>events.filter(e=>e.kind==='message_received'&&!!e.key&&
    !events.some(x=>['reply_complete','reply_skipped'].includes(x.kind)&&x.key===e.key)&&
    (events.some(x=>x.kind==='reply_plan'&&x.key===e.key)||!events.some(x=>x.kind==='reply_attempt'&&x.key===e.key)));
  const inputs=[row('message_received','a'),row('reply_attempt','a'),row('reply_plan','a'),row('message_received','b'),
    row('reply_complete','a'),row('message_received','c'),row('reply_skipped','c'),row('diagnostic','b'),row('message_received','')];
  for(const input of inputs){events.push(input);assert.deepEqual(pendingMessages(events),reference());}
  assert.deepEqual(pendingMessages(structuredClone(events)),reference());
  assert.deepEqual(indexedEvents(events).ofKinds('reply_skipped','reply_complete').map(e=>e.key),['a','c']);
  events.splice(0,events.length,row('message_received','replacement'));
  assert.deepEqual(pendingMessages(events).map(e=>e.key),['replacement']);
});

test('state projection preserves ordered updates, household separation and defensive clones',()=>{
  const events:JournalEvent[]=[];
  const record=(id:string,version:number)=>({id,kind:'need',version,status:'needed',evidence:[]});
  events.push(row('coordination_commit','first',{householdId:'home:a',revision:1,records:[record('one',1),record('two',1)]}));
  const old=agentState(events,'home:a')!;old.records[0].status='changed-by-reader';
  assert.equal(agentState(events,'home:a')!.records[0].status,'needed');
  events.push(row('coordination_commit','other',{householdId:'home:b',revision:1,records:[record('one',5)]}));
  events.push(row('coordination_commit','update',{householdId:'home:a',revision:2,records:[record('one',2),record('three',1)]}));
  assert.deepEqual(agentState(events,'home:a')!.records.map(r=>[r.id,r.version]),[['one',2],['two',1],['three',1]]);
  assert.equal(agentState(events,'home:b')!.records[0].version,5);
  assert.equal(agentState(events,'home:a')!.revision,2);
  // Importers explicitly invalidate same-array replacement, even when size is unchanged.
  events[1]=row('coordination_commit','other-replacement',{householdId:'home:b',revision:3,records:[record('one',9)]});
  invalidateEventIndex(events);assert.equal(agentState(events,'home:b')!.revision,3);
  assert.deepEqual(agentState(events,'home:a'),agentState(structuredClone(events),'home:a'));
});
