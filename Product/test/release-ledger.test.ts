import assert from 'node:assert/strict';
import {test} from 'node:test';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {parseVersion,formatVersion,nextVersion,baselineLedger,allocateTestRelease,markTestDeployed,recordResult,recordGitHub,jioBlockers,markJioDeployed,
  rollbackTarget,recordRollback,abandonPrepared,renderReleases,validate,label} from '../scripts/release-ledger.ts';
import type {Ledger,JioChecks} from '../scripts/release-ledger.ts';
import {copyFromArgs,copyLayout,jioSiteId} from '../scripts/pimi-copies.ts';
import {committedRuntime,createLocalTag,onGitHubMain} from '../scripts/git-release.ts';
import {bootstrapFreshHousehold} from '../scripts/fresh-household.ts';
import {Journal} from '../src/journal.ts';
import {household,initialHousehold} from '../src/households.ts';
import {selectedOwnerHome} from '../src/owner-maintenance.ts';
import {agentState} from '../src/agent-state.ts';

const image=(n:number)=>`asia-south1-docker.pkg.dev/p/r/pimi@sha256:${String(n).repeat(64).slice(0,64)}`;
const commit=(n:number)=>String(n).repeat(40).slice(0,40);
const base=()=>baselineLedger({image:image(1),commit:commit(1),deployedAt:'2026-11-04T17:38:00Z',githubAt:'2026-11-04T18:34:00Z'});
function deploy(l:Ledger,n:number,opts:{major?:boolean;replace?:boolean}={}){
  const a=allocateTestRelease(l,{name:`change ${n}`,major:!!opts.major,commit:commit(n),image:image(n),deployedBy:'owner',at:'2026-11-06T00:00:00Z',replaceUntested:opts.replace});
  return {ledger:markTestDeployed(a.ledger,a.release.version,'2026-11-06T01:00:00Z'),version:a.release.version,release:a.release};
}
const healthy=(l:Ledger,v:string,o:Partial<JioChecks>={}):JioChecks=>({testImage:l.releases.find(r=>r.version===v)!.image,testHealthy:true,jioHealthy:true,jioUnfinished:false,onGitHubMain:true,...o});

test('version numbers: two minor digits, major resets to .00, release count never restarts',()=>{
  assert.deepEqual(parseVersion('v1.04'),{major:1,minor:4});assert.equal(formatVersion(2,0),'v2.00');assert.equal(formatVersion(1,9),'v1.09');
  for(const bad of ['1.04','v1.4','v1.004','v0.01','v1.1'])assert.throws(()=>parseVersion(bad));
  let l=base();assert.equal(nextVersion(l,false),'v1.01');
  const a=deploy(l,2);assert.equal(label(a.release),'v1.01 · #2 · "change 2"');l=recordResult(a.ledger,'v1.01',true,'t');
  const b=deploy(l,3,{major:true});assert.equal(b.version,'v2.00');assert.equal(b.release.release,3);
  l=recordResult(b.ledger,'v2.00',false,'t');const c=deploy(l,4);assert.equal(c.version,'v2.01');assert.equal(c.release.release,4);
  const full:Ledger=structuredClone(base());full.releases[0].version='v1.99';assert.throws(()=>nextVersion(full,false),/major/);assert.equal(nextVersion(full,true),'v2.00');
});

test('Test deployments need a name, a commit and a digest, and never silently replace an untested version',()=>{
  const l=base();
  assert.throws(()=>allocateTestRelease(l,{name:'x',major:false,commit:commit(2),image:image(2),deployedBy:'o',at:'t'}),/short name/);
  assert.throws(()=>allocateTestRelease(l,{name:'ok name',major:false,commit:'abc',image:image(2),deployedBy:'o',at:'t'}),/commit/);
  assert.throws(()=>allocateTestRelease(l,{name:'ok name',major:false,commit:commit(2),image:'pimi:latest',deployedBy:'o',at:'t'}),/digest/);
  const prepared=allocateTestRelease(l,{name:'ok name',major:false,commit:commit(2),image:image(2),deployedBy:'o',at:'t'}).ledger;
  assert.throws(()=>allocateTestRelease(prepared,{name:'other',major:false,commit:commit(3),image:image(3),deployedBy:'o',at:'t'}),/not installed/);
  const abandoned=abandonPrepared(prepared,'v1.01');assert.equal(deploy(abandoned,3).version,'v1.02','abandoned numbers are never reused');
  const a=deploy(l,2);assert.throws(()=>deploy(a.ledger,3),/without a recorded test result/);
  assert.equal(deploy(a.ledger,3,{replace:true}).version,'v1.02');
});

test('Deploy to Jio is refused unless the exact Test version passed, is on GitHub and both copies are healthy',()=>{
  let {ledger:l,version:v}=deploy(base(),2);
  assert.ok(jioBlockers(l,v,healthy(l,v)).some(m=>/passed human test/.test(m)));
  assert.throws(()=>recordGitHub(l,v,'t'),/passed test/);
  l=recordResult(l,v,true,'2026-11-06T02:00:00Z');assert.throws(()=>recordResult(l,v,true,'t'),/already/);
  assert.ok(jioBlockers(l,v,healthy(l,v)).some(m=>/GitHub/.test(m)));
  l=recordGitHub(l,v,'2026-11-06T03:00:00Z');
  assert.deepEqual(jioBlockers(l,v,healthy(l,v)),[]);
  for(const [o,re] of [[{testImage:image(9)},/recorded image/],[{testHealthy:false},/Test health/],[{jioHealthy:false},/Jio health/],[{jioUnfinished:true},/unfinished/],[{onGitHubMain:false},/GitHub/]] as const)
    assert.ok(jioBlockers(l,v,healthy(l,v,o as any)).some(m=>re.test(m)),String(re));
  assert.ok(jioBlockers(l,'v1.00',healthy(l,'v1.00')).some(m=>/not the version currently on Test/.test(m)));
  assert.deepEqual(jioBlockers(l,'v9.99',healthy(l,v)),['v9.99 is not in the release ledger.']);
  l=markJioDeployed(l,v,'2026-11-06T04:00:00Z');assert.equal(l.current.jio,'v1.01');
  assert.ok(jioBlockers(l,v,healthy(l,v)).some(m=>/already has/.test(m)));
  const failed=recordResult(deploy(l,3).ledger,'v1.02',false,'t');assert.throws(()=>markJioDeployed(failed,'v1.02','t'));
});

test('rollback returns a copy to its previous recorded version and the record mirrors the ledger',()=>{
  let {ledger:l}=deploy(base(),2);l=recordResult(l,'v1.01',false,'t');
  assert.equal(rollbackTarget(l,'test',image(1)),'v1.00');assert.throws(()=>rollbackTarget(l,'test',image(7)),/not a recorded version/);assert.throws(()=>rollbackTarget(l,'jio',image(1)));
  l=recordRollback(l,'test','v1.00','2026-11-06T05:00:00Z');assert.equal(l.current.test,'v1.00');
  const md=renderReleases(l);assert.match(md,/\*\*Test: v1\.00 · Jio: —\*\*/);assert.match(md,/\| v1\.01 \| #2 \| change 2 \| `2222222` .* failed/);assert.match(md,/test v1\.01 → v1\.00/);
  assert.throws(()=>validate({...l,releases:[l.releases[1]]} as Ledger),/count/);
});

test('copy choice is always explicit and Jio never reuses Test files or cloud names',()=>{
  for(const argv of [[],['--copy'],['--copy','live'],['--copy','test','--copy','test']])assert.throws(()=>copyFromArgs(argv));
  assert.equal(copyFromArgs(['upgrade','--copy','jio']),'jio');
  const t=copyLayout('test','/r',{workerPool:'pimi-worker',gateway:'pimi-gateway'}),j=copyLayout('jio','/r',{workerPool:'pimi-worker',gateway:'pimi-gateway'});
  assert.equal(t.planFile,'/r/live-plan.json');assert.equal(t.workerPool,'pimi-worker');
  for(const key of ['planFile','workerEnvFile','gatewayEnvFile','secretsFile','workerPool','gateway','workerHost'] as const)assert.notEqual(t[key],j[key],key);
  assert.equal(jioSiteId('1a2b3c4d'),'pimi-jio-1a2b3c4d');assert.throws(()=>jioSiteId('X'));
});

test('Test builds only from committed runtime code; Jio needs the tag on GitHub main',()=>{
  const calls:string[][]=[];const fake=(answers:Record<string,string|Error>)=>(args:string[])=>{calls.push(args);const a=answers[args[0]];if(a instanceof Error)throw a;return a??'';};
  assert.throws(()=>committedRuntime(fake({status:' M src/x.ts'})),/Commit the runtime code/);
  assert.equal(committedRuntime(fake({status:'','rev-parse':commit(5)})),commit(5));
  assert.throws(()=>createLocalTag('v1.01','n',commit(5),fake({tag:'v1.01'})),/never reused/);
  assert.equal(onGitHubMain('v1.01',commit(5),fake({'ls-remote':`${commit(5)}\trefs/tags/v1.01^{}`,'merge-base':''})),true);
  assert.equal(onGitHubMain('v1.01',commit(5),fake({'ls-remote':`${commit(6)}\trefs/tags/v1.01^{}`})),false);
  assert.equal(onGitHubMain('v1.01',commit(5),fake({'ls-remote':`${commit(5)}\trefs/tags/v1.01^{}`,'merge-base':new Error('not ancestor')})),false);
});

test('fresh household: one owner and one cook, empty catalog, single-owner mode, refuses a used database',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'pimi-fresh-')),store=new Journal(join(dir,'events.jsonl'));t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true});});
  const input={approvalId:'jio-initial',owner:'+91 90000 00001',cook:'919000000002'};
  const result=await bootstrapFreshHousehold(store,input,()=>Date.parse('2026-11-06T00:00:00Z'));
  assert.equal(result.householdId,initialHousehold);assert.equal(result.activeMembers,2);
  const h=household(store.events,initialHousehold)!;assert.equal(h.records.filter(r=>r.kind==='meal').length,0);assert.equal(h.rules.timezone,'Asia/Kolkata');
  assert.equal(selectedOwnerHome(store.events),initialHousehold);assert.ok(agentState(store.events,initialHousehold));
  assert.equal(store.events.filter(e=>e.kind==='message_received').length,0);
  await assert.rejects(bootstrapFreshHousehold(store,input),/empty_database/);
  for(const bad of [{...input,cook:input.owner},{...input,extra:1},{...input,approvalId:'bad id'},{...input,owner:'123'}])await assert.rejects(bootstrapFreshHousehold(store,bad as any),/invalid_fresh|country code/);
});
