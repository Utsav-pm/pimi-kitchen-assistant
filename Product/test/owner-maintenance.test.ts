import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Journal} from '../src/journal.ts';
import {ParticipantRoles} from '../src/participants.ts';
import {TrialHouseholds} from '../src/trial-households.ts';
import {applyOwnerMaintenance,householdActive} from '../src/owner-maintenance.ts';
import {HouseholdRouting} from '../src/household-routing.ts';

const config={accessToken:'fixture',appSecret:'fixture',verifyToken:'fixture',phoneNumberId:'10001',wabaId:'10002',graphVersion:'v25.0',allowedSenders:['10000000001']};
async function fixture(t:any){
  const directory=mkdtempSync(join(tmpdir(),'pimi-owner-')),store=new Journal(join(directory,'events.jsonl'));
  t.after(()=>{store.close();rmSync(directory,{recursive:true,force:true});});
  let now=Date.parse('2026-11-03T10:00:00Z');const roles=new ParticipantRoles(store,()=>config,()=>now);
  await roles.initialize();await roles.bindCook('10000000002',true);
  await new TrialHouseholds(store,roles).createMeal({home:'home:trial:second',owner:'10000000003',cook:'10000000002',shareCook:true,cookIsTest:true});
  const spec={approvalId:'fixture-maintenance',home:'home:initial',ownerBinding:roles.active('owner')!.bindingKey,expectedOwner:'10000000001'};
  return {store,roles,spec,directory,advance:()=>{now+=1000;},message:(from='10000000001',id='fixture')=>({id,from,type:'text',text:{body:'Remember my meal'},timestamp:String(now/1000)})};
}
test('single-owner selection preserves history and makes the shared cook unambiguous',async t=>{
  const f=await fixture(t),prefix=structuredClone(f.store.events),cookBinding=f.roles.active('cook')!.bindingKey;
  await applyOwnerMaintenance(f.store,f.roles,f.spec,true);
  assert.deepEqual(f.store.events.slice(0,prefix.length),prefix);assert.equal(f.roles.bindings().length,2);
  assert.equal(f.roles.resolve('10000000003'),undefined);assert.equal(f.roles.resolve('10000000002')!.bindingKey,cookBinding);
  assert.equal(f.roles.isSharedCook('10000000002'),false);assert.equal(householdActive(f.store.events,'home:trial:second'),false);
  let sends=0;const routing=new HouseholdRouting(f.store,f.roles,async()=>{sends++;return {status:'accepted',messageId:'not-needed'};});
  await routing.route(f.message('10000000002'));await routing.tick();assert.equal(sends,0);
  f.store.append({kind:'coordination_send_attempt',key:'old-household-message:text',householdId:'home:trial:second',recipient:'10000000002'});
  f.store.append({kind:'coordination_send_result',key:'old-household-message:text',status:'accepted',messageId:'old-household-message'});
  assert.deepEqual(await routing.route({...f.message('10000000002','quote-archived'),context:{id:'old-household-message'}}),{handled:true});
  assert.equal(f.store.events.filter(e=>e.kind==='household_route_rejected').length,1);
  await assert.rejects(new TrialHouseholds(f.store,f.roles).createMeal({home:'home:trial:new',owner:'10000000005',cook:'10000000006',cookIsTest:true}),/single_owner_mode/);
});
test('owner phone rotation keeps logical history, starts a fresh window and survives restart',async t=>{
  const f=await fixture(t),raw=f.message(),source=f.store.append({kind:'message_received',key:'10001:fixture',phoneNumberId:'10001',message:raw,...f.roles.stamp(raw)});
  f.store.append({kind:'reply_complete',key:source.key});f.advance();
  const spec={...f.spec,replacementOwner:'10000000004'};await applyOwnerMaintenance(f.store,f.roles,spec,true);
  const owner=f.roles.active('owner')!;assert.equal(owner.bindingKey,f.spec.ownerBinding);assert.equal(owner.identity,spec.replacementOwner);
  assert.equal(f.roles.resolve(raw.from),undefined);assert.equal(f.roles.isCurrent(source),false);assert.equal(f.roles.historicalSourceCurrent(source),true);
  assert.equal(f.roles.window(owner).open,false);assert.equal(f.roles.stamp({...raw,from:spec.replacementOwner}),undefined);
  const next=f.message(spec.replacementOwner,'new');const incoming=f.store.append({kind:'message_received',key:'10001:new',phoneNumberId:'10001',message:next,...f.roles.stamp(next)});f.store.append({kind:'reply_complete',key:incoming.key});
  assert.equal(f.roles.isCurrent(incoming),true);assert.equal(f.roles.window(owner).open,true);
  const count=f.store.events.length;await applyOwnerMaintenance(f.store,f.roles,spec,false);assert.equal(f.store.events.length,count);
  const reopened=new Journal(join(f.directory,'events.jsonl'));try{const roles=new ParticipantRoles(reopened,()=>config,()=>f.roles.now());await roles.initialize();assert.deepEqual(roles.active('owner'),owner);assert.equal(roles.historicalSourceCurrent(reopened.events.find(e=>e.key===source.key&&e.kind==='message_received')!),true);}finally{reopened.close();}
});
test('unpaused, stale, conflicting and pending-input maintenance makes no changes',async t=>{
  const f=await fixture(t),count=f.store.events.length;
  await assert.rejects(applyOwnerMaintenance(f.store,f.roles,f.spec,false),/requires_pause/);
  await assert.rejects(applyOwnerMaintenance(f.store,f.roles,{...f.spec,expectedOwner:'10000000009'},true),/stale/);
  await assert.rejects(applyOwnerMaintenance(f.store,f.roles,{...f.spec,replacementOwner:'10000000003'},true),/already_used/);
  assert.equal(f.store.events.length,count);
  const raw=f.message();f.store.append({kind:'message_received',key:'10001:fixture',phoneNumberId:'10001',message:raw,...f.roles.stamp(raw)});
  await assert.rejects(applyOwnerMaintenance(f.store,f.roles,f.spec,true),/pending_inputs/);
});
