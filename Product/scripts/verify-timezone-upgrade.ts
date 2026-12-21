// Operational release verification only; never changes the live database.
import {createHash} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import type pg from 'pg';
import type {CutoverSnapshot} from '../src/live-cutover.ts';
import {verifyCutoverSnapshot} from '../src/live-cutover.ts';
type Approval={home:string;timezone:string;approvalId:string};
export function timezoneDeltaValid(before:any,after:any,approval:Approval,key:string):boolean{
  if(!before||!after||after.id!=='profile'||after.kind!=='profile'||after.timezone!==approval.timezone||after.timezoneConfirmed!==true||after.version!==before.version+1||after.source!==key||!Number.isFinite(Date.parse(after.updatedAt)))return false;
  const stable=(p:any)=>Object.fromEntries(Object.entries(p).filter(([k])=>!['timezone','timezoneConfirmed','version','source','updatedAt'].includes(k)));
  return isDeepStrictEqual(stable(before),stable(after));
}
export async function verifyTimezoneUpgrade(client:pg.Client,before:CutoverSnapshot,after:CutoverSnapshot,approvals:Approval[]){
  if(!approvals.length)return verifyCutoverSnapshot(before,after,true);
  const base=new Map<string,{revision:number;records:Record<string,any>;capture:number}>();
  await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
  try{
    const old=(await client.query("SELECT id,payload FROM capture_events WHERE kind='meal_commit' AND id<=$1 ORDER BY id",[before.maxEventId])).rows;
    for(const row of old){const e=row.payload,home=e.householdId;let state=base.get(home);if(!state){state={revision:0,records:{},capture:0};base.set(home,state);}for(const record of e.records)state.records[record.id]=record;state.revision=Number(e.revision);state.capture=Number(row.id);}
    const hashes:string[]=[];
    for(const [home,state] of base){const row=(await client.query("SELECT encode(sha256(convert_to(jsonb_build_object('household_id',$1::text,'revision',$2::bigint,'records',$3::jsonb,'capture_event_id',$4::bigint)::text,'UTF8')),'hex') AS hash",[home,state.revision,JSON.stringify(state.records),state.capture])).rows[0];hashes.push(row.hash);}
    const hash=createHash('sha256');for(const value of hashes.sort())hash.update(value).update('\n');
    if(base.size!==before.tables.meal_outcome_state.count||hash.digest('hex')!==before.tables.meal_outcome_state.digest)throw Error('Pre-upgrade meal projection could not be reconstructed exactly.');
    const fresh=(await client.query("SELECT id,event_key,payload FROM capture_events WHERE kind='meal_commit' AND id>$1 ORDER BY id",[before.maxEventId])).rows;
    const seen=new Set<string>();
    for(const row of fresh){
      const e=row.payload,a=approvals.find(a=>a.home===e.householdId&&row.event_key===`timezone-approval:${a.approvalId}:${a.home}`),state=base.get(e.householdId);
      if(!a||!state||seen.has(row.event_key)||e.expectedRevision!==state.revision||e.revision!==state.revision+1||e.records.length>1||e.consumedKeys?.length)throw Error('Unexpected meal change during timezone upgrade.');
      seen.add(row.event_key);
      if(e.records.length){if(!timezoneDeltaValid(state.records.profile,e.records[0],a,row.event_key))throw Error('Timezone upgrade changed unapproved profile fields.');state.records.profile=e.records[0];}
      else if(state.records.profile?.timezone!==a.timezone||state.records.profile?.timezoneConfirmed!==true)throw Error('Timezone approval was not applied.');
      state.revision=e.revision;state.capture=Number(row.id);
    }
    const current=(await client.query('SELECT household_id,revision,records,capture_event_id FROM meal_outcome_state ORDER BY household_id')).rows;
    if(current.length!==base.size)throw Error('Meal households changed during upgrade.');
    for(const row of current){const expected=base.get(row.household_id);if(!expected||Number(row.revision)!==expected.revision||Number(row.capture_event_id)!==expected.capture||!isDeepStrictEqual(row.records,expected.records))throw Error('Meal state differs beyond approved timezone changes.');}
    for(const a of approvals){const state=base.get(a.home);if(state?.records.profile?.timezone!==a.timezone||state.records.profile.timezoneConfirmed!==true)throw Error('Approved timezone missing after upgrade.');}
    await client.query('ROLLBACK');
    const omit=(snapshot:CutoverSnapshot)=>({...snapshot,tables:Object.fromEntries(Object.entries(snapshot.tables).filter(([name])=>name!=='meal_outcome_state'))});
    return {...verifyCutoverSnapshot(omit(before),omit(after),true),approvedTimezoneProjectionVerified:true,unchangedMealAndDishRecords:true};
  }catch(error){await client.query('ROLLBACK').catch(()=>{});throw error;}
}
