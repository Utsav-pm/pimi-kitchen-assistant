import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,writeFileSync,readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {AcceptanceBudget,StockCorrectionBudget,CrossDayBudget,CoordinationBudget,ReliabilityBudget} from '../scripts/acceptance-budget.ts';
test('acceptance reservation persists failures, refuses concurrent use and never replenishes approval on restart',t=>{
  const root=mkdtempSync(join(tmpdir(),'pimi-budget-'));t.after(()=>rmSync(root,{recursive:true,force:true}));writeFileSync(join(root,'budget.json'),JSON.stringify({model:64,voice:3,modelLimit:64}));
  assert.throws(()=>new AcceptanceBudget(root),/no matching/);const budget=new AcceptanceBudget(root,true);assert.throws(()=>new AcceptanceBudget(root,true));
  budget.reserve('model');budget.reserve('voice');budget.reserve('transcription');budget.close();const reopened=new AcceptanceBudget(root,true);
  assert.equal(reopened.used('model'),65);assert.equal(reopened.remaining('model'),179);assert.equal(reopened.remaining('voice'),2);assert.equal(reopened.remaining('transcription'),2);
  reopened.reserve('transcription');reopened.reserve('transcription');assert.throws(()=>reopened.reserve('transcription'),/exhausted/);reopened.close();assert.equal(JSON.parse(readFileSync(join(root,'budget.json'),'utf8')).acceptanceTranscriptions,3);
});
test('supplemental stock checks require approval, preserve the exhausted ledger and cap retries across restarts',t=>{
  const root=mkdtempSync(join(tmpdir(),'pimi-stock-budget-'));t.after(()=>rmSync(root,{recursive:true,force:true}));
  const history=JSON.stringify({model:244,voice:6,modelLimit:244,acceptanceTranscriptions:3});writeFileSync(join(root,'budget.json'),history);
  assert.throws(()=>new StockCorrectionBudget(root),/approval required/);
  const first=new StockCorrectionBudget(root,true);first.reserve();assert.throws(()=>new StockCorrectionBudget(root,true));first.close();
  const next=new StockCorrectionBudget(root,true);assert.equal(next.remaining(),5);
  for(let i=0;i<5;i++)next.reserve();assert.throws(()=>next.reserve(),/exhausted/);next.close();
  const last=new StockCorrectionBudget(root,true);assert.equal(last.remaining(),0);assert.equal(last.summary().cumulativeModelTotal,250);last.close();
  const extra=new StockCorrectionBudget(root,false,true);assert.equal(extra.remaining(),3);extra.reserve();extra.close();
  const resumed=new StockCorrectionBudget(root,true,true);assert.equal(resumed.remaining(),2);resumed.reserve();resumed.reserve();assert.throws(()=>resumed.reserve(),/exhausted/);assert.equal(resumed.summary().cumulativeModelTotal,253);resumed.close();
  const exhausted=new StockCorrectionBudget(root,true,true);assert.equal(exhausted.remaining(),0);exhausted.close();
  assert.equal(readFileSync(join(root,'budget.json'),'utf8'),history);
});
test('conversation budget preserves both prior ledgers and never refills its separate twenty-one requests',t=>{
  const root=mkdtempSync(join(tmpdir(),'pimi-conversation-budget-'));t.after(()=>rmSync(root,{recursive:true,force:true}));
  const original=JSON.stringify({model:244,modelLimit:244}),stock=JSON.stringify({model:9,limit:9,historicalModelTotal:244,completionApproved:true});
  writeFileSync(join(root,'budget.json'),original);writeFileSync(join(root,'stock-correction-budget.json'),stock);
  assert.throws(()=>new CrossDayBudget(root),/approval required/);const first=new CrossDayBudget(root,true);first.reserve();assert.throws(()=>new CrossDayBudget(root,true));first.close();
  const second=new CrossDayBudget(root,true);assert.equal(second.remaining(),20);for(let i=0;i<20;i++)second.reserve();assert.throws(()=>second.reserve(),/exhausted/);assert.equal(second.summary().cumulativeModelTotal,274);second.close();
  const last=new CrossDayBudget(root,true);assert.equal(last.remaining(),0);last.close();
  assert.equal(readFileSync(join(root,'budget.json'),'utf8'),original);assert.equal(readFileSync(join(root,'stock-correction-budget.json'),'utf8'),stock);
});
test('eight more conversation requests preserve the unused request and cannot be granted twice',t=>{
  const root=mkdtempSync(join(tmpdir(),'pimi-conversation-completion-'));t.after(()=>rmSync(root,{recursive:true,force:true}));
  writeFileSync(join(root,'budget.json'),JSON.stringify({model:244,modelLimit:244}));writeFileSync(join(root,'stock-correction-budget.json'),JSON.stringify({model:9,limit:9,historicalModelTotal:244,completionApproved:true}));
  const initial=new CrossDayBudget(root,true);for(let i=0;i<20;i++)initial.reserve();initial.close();
  const extended=new CrossDayBudget(root,false,true);assert.equal(extended.summary().model,20);assert.equal(extended.remaining(),9);extended.reserve();extended.close();
  const resumed=new CrossDayBudget(root,true,true);assert.equal(resumed.remaining(),8);for(let i=0;i<8;i++)resumed.reserve();assert.equal(resumed.summary().cumulativeModelTotal,282);assert.throws(()=>resumed.reserve(),/exhausted/);resumed.close();
  const exhausted=new CrossDayBudget(root,false,true);assert.equal(exhausted.remaining(),0);exhausted.close();
});
test('coordination approval caps all requests across restarts and leaves old budget files untouched',t=>{
  const root=mkdtempSync(join(tmpdir(),'pimi-coordination-budget-'));t.after(()=>rmSync(root,{recursive:true,force:true}));
  const history='{"model":277,"limit":282}';writeFileSync(join(root,'budget.json'),history);
  assert.throws(()=>new CoordinationBudget(root),/approval required/);const first=new CoordinationBudget(root,true);first.reserve();assert.throws(()=>new CoordinationBudget(root,true));first.close();
  const resumed=new CoordinationBudget(root,true);assert.equal(resumed.remaining(),47);for(let i=0;i<47;i++)resumed.reserve();assert.throws(()=>resumed.reserve(),/exhausted/);resumed.close();
  const exhausted=new CoordinationBudget(root,true);assert.equal(exhausted.remaining(),0);assert.equal(exhausted.summary().used,48);exhausted.close();assert.equal(readFileSync(join(root,'budget.json'),'utf8'),history);
});
test('coordination budget refuses a changed allowance rather than repairing it silently',t=>{
  const root=mkdtempSync(join(tmpdir(),'pimi-coordination-budget-invalid-'));t.after(()=>rmSync(root,{recursive:true,force:true}));
  writeFileSync(join(root,'coordination-budget.json'),JSON.stringify({id:'coordination-foundation-2026-10-16',used:0,limit:49}));assert.throws(()=>new CoordinationBudget(root,true),/differs/);
});
test('coordination completion grants six additional requests once at the exhausted approved baseline',t=>{
  const root=mkdtempSync(join(tmpdir(),'pimi-coordination-completion-'));t.after(()=>rmSync(root,{recursive:true,force:true}));
  const initial=new CoordinationBudget(root,true);for(let i=0;i<48;i++)initial.reserve();initial.close();
  const extra=new CoordinationBudget(root,false,true);assert.equal(extra.remaining(),6);extra.reserve();extra.close();
  const resumed=new CoordinationBudget(root,true,true);assert.equal(resumed.remaining(),5);for(let i=0;i<5;i++)resumed.reserve();assert.throws(()=>resumed.reserve(),/exhausted/);resumed.close();
  const exhausted=new CoordinationBudget(root,true,true);assert.equal(exhausted.remaining(),0);assert.equal(exhausted.summary().limit,54);exhausted.close();
});
test('reliability model and audio ceilings survive restarts and cannot be replenished',t=>{
  const root=mkdtempSync(join(tmpdir(),'pimi-reliability-budget-'));t.after(()=>rmSync(root,{recursive:true,force:true}));
  assert.throws(()=>new ReliabilityBudget(root),/approval required/);const first=new ReliabilityBudget(root,true);assert.throws(()=>new ReliabilityBudget(root,true));first.reserve();first.reserve('voice');first.reserve('transcription');first.close();
  const resumed=new ReliabilityBudget(root,true);assert.equal(resumed.remaining(),119);assert.equal(resumed.remaining('voice'),5);assert.equal(resumed.remaining('transcription'),5);
  for(const kind of ['model','voice','transcription'] as const){while(resumed.remaining(kind))resumed.reserve(kind);assert.throws(()=>resumed.reserve(kind),/exhausted/);}resumed.close();
  const last=new ReliabilityBudget(root,true);assert.equal(last.remaining(),0);assert.equal(last.remaining('voice'),0);last.close();
});
