import assert from 'node:assert/strict';
import {test} from 'node:test';
import {assertLiveDestination,verifyCutoverSnapshot} from '../src/live-cutover.ts';
import type {CutoverSnapshot} from '../src/live-cutover.ts';
test('live cutover cannot target staging, original data or an unapproved restore name',()=>{
  assert.doesNotThrow(()=>assertLiveDestination('kitchen_live_ab12cd34','kitchen_restore_ab12cd34','ab12cd34'));
  for(const name of ['kitchen_staging','kitchen_assistant','kitchen_live_other'])assert.throws(()=>assertLiveDestination(name,'kitchen_restore_ab12cd34','ab12cd34'));
  assert.throws(()=>assertLiveDestination('kitchen_live_ab12cd34','kitchen_restore_other','ab12cd34'));
});
test('boot may add lifecycle/settings progress but cannot conceal changes to history, messages or domain records',()=>{
  const before:CutoverSnapshot={tables:Object.fromEntries(['capture_events','worker_scan_cursors','runtime_settings','runtime_settings_versions','messages','learned_memories'].map(t=>[t,{count:1,digest:t}])),maxEventId:1,eventPrefix:'original',revision:4,messages:1};
  const after=structuredClone(before);after.tables.capture_events={count:4,digest:'lifecycle'};after.tables.runtime_settings={count:1,digest:'hosted'};
  assert.throws(()=>verifyCutoverSnapshot(before,after));assert.doesNotThrow(()=>verifyCutoverSnapshot(before,after,true));
  for(const changed of [{...after,eventPrefix:'changed'},{...after,messages:2},{...after,revision:5},{...after,tables:{...after.tables,learned_memories:{count:0,digest:'lost'}}}])assert.throws(()=>verifyCutoverSnapshot(before,changed,true));
});
