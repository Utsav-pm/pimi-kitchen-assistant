// Developer-only maintenance. No model tool, setup form or HTTP route exposes this.
import type {EventStore} from './store.ts';
import type {JournalEvent} from './journal.ts';
import {ParticipantRoles,normalizePhone} from './participants.ts';
import {fingerprint} from './meal-domain.ts';

export type OwnerMaintenance={approvalId:string;home:string;ownerBinding:string;expectedOwner:string;replacementOwner?:string};
export function selectedOwnerHome(events:readonly JournalEvent[]):string|undefined{
  const event=events.findLast(e=>e.kind==='owner_maintenance');return event?String(event.householdId):undefined;
}
export function householdActive(events:readonly JournalEvent[],home:string):boolean{
  const selected=selectedOwnerHome(events);return !selected||selected===home;
}
export async function applyOwnerMaintenance(store:EventStore,roles:ParticipantRoles,input:OwnerMaintenance,paused:boolean){
  if(!input||typeof input!=='object'||Object.keys(input).some(k=>!['approvalId','home','ownerBinding','expectedOwner','replacementOwner'].includes(k))||!/^[-a-zA-Z0-9_]{1,80}$/.test(input.approvalId)||!/^home:[a-zA-Z0-9:_-]{1,100}$/.test(input.home)||typeof input.ownerBinding!=='string')throw Error('invalid_owner_maintenance');
  const expected=normalizePhone(input.expectedOwner),identity=normalizePhone(input.replacementOwner||expected);
  const configHash=fingerprint({...input,expectedOwner:expected,replacementOwner:identity}),key=`owner-maintenance:${input.approvalId}`;
  const previous=store.events.find(e=>e.kind==='owner_maintenance'&&e.key===key);
  if(previous){if(previous.configHash!==configHash)throw Error('owner_maintenance_conflict');return;}
  if(!paused)throw Error('owner_maintenance_requires_pause');
  const owner=roles.active('owner',input.home),cook=roles.active('cook',input.home);
  if(!owner||!cook||owner.identity!==expected||owner.bindingKey!==input.ownerBinding)throw Error('owner_maintenance_stale');
  if(store.pending().length)throw Error('owner_maintenance_pending_inputs');
  if(roles.bindings().some(b=>b.identity===identity&&b.bindingKey!==owner.bindingKey)||store.events.some(e=>e.kind==='participant_bound'&&e.identity===identity&&e.key!==owner.bindingKey))throw Error('owner_number_already_used');
  await store.append({kind:'owner_maintenance',key,householdId:input.home,ownerBinding:owner.bindingKey,cookBinding:cook.bindingKey,previousIdentity:expected,identity,configHash,changedAt:new Date(roles.now()).toISOString()});
}
