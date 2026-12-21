import assert from 'node:assert/strict';
import {test} from 'node:test';
import {cacheCapture} from '../src/capture-cache.ts';
import type {JournalEvent} from '../src/journal.ts';

test('cold trace compression preserves exact structured and JSON evidence, including Unicode',()=>{
  const original:JournalEvent={kind:'model_attempt',key:'fixture',at:'2026-10-08T12:00:00Z',request:{
    instructions:'Synthetic instructions. '.repeat(4000),input:[{role:'user',content:'पिमी — source text preserved \n "quoted"'}],
    settings:{value:null,flag:false,number:1.25},store:false,
  }};
  const cached=cacheCapture(original);
  assert.equal(cached.size.fields,1);assert.ok(cached.size.bufferBytes<cached.size.jsonBytes);
  assert.equal(JSON.stringify(cached.event),JSON.stringify(original));assert.deepEqual(structuredClone(cached.event),original);
  const read=cached.event.request as {instructions:string};read.instructions='caller mutation';
  assert.equal(JSON.stringify(cached.event),JSON.stringify(original));
  assert.equal(Object.getOwnPropertyDescriptor(original,'request')!.get,undefined);
});

test('duplicate provider output shares packed bytes while active domain records remain ordinary objects',()=>{
  const output=[{type:'message',content:'Synthetic response. '.repeat(1000)}];
  const row:JournalEvent={kind:'model_result',at:'2026-10-08T12:00:00Z',output,agentOutput:structuredClone(output),outputText:'Visible answer'};
  const cached=cacheCapture(row);assert.equal(cached.size.fields,2);
  const single=cacheCapture({...row,agentOutput:undefined});assert.equal(single.size.bufferBytes,cached.size.bufferBytes);
  assert.deepEqual(structuredClone(cached.event),row);assert.equal(cached.event.outputText,'Visible answer');
  const active:JournalEvent={kind:'coordination_commit',at:row.at,records:output};
  assert.equal(cacheCapture(active).event,active);
});
