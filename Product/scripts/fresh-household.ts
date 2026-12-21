// Fresh household for a new Pimi copy (Jio): one owner and one cook, default rules,
// no meals, memory, recipes or history from any other copy. Uses the same records the
// hosted worker would create for home:initial, then single-owner mode like Test.
// Input comes from a private file (phone numbers never go to Git or logs).
import type {EventStore} from '../src/store.ts';
import {ParticipantRoles,normalizePhone} from '../src/participants.ts';
import {commitHouse,household,initialHousehold,defaultRules} from '../src/households.ts';
import {initializeAgent} from '../src/agent-state.ts';
import {initializePreferences} from '../src/trial-households.ts';
import {applyOwnerMaintenance,selectedOwnerHome} from '../src/owner-maintenance.ts';

export type FreshHouseholdInput={approvalId:string;owner:string;cook:string};
export function validFreshInput(input:any):FreshHouseholdInput{
  if(!input||typeof input!=='object'||Object.keys(input).sort().join('|')!=='approvalId|cook|owner'||!/^[-a-zA-Z0-9_]{1,80}$/.test(input.approvalId))throw Error('invalid_fresh_household_input');
  const owner=normalizePhone(input.owner),cook=normalizePhone(input.cook);
  if(!/^\d{10,15}$/.test(owner)||!/^\d{10,15}$/.test(cook)||owner===cook)throw Error('invalid_fresh_household_numbers');
  return {approvalId:input.approvalId,owner,cook};
}

// Only for an empty database: refuses if any participant, household or message already exists.
export async function bootstrapFreshHousehold(store:EventStore,raw:FreshHouseholdInput,now:()=>number=Date.now){
  const input=validFreshInput(raw);
  if(store.events.some(e=>['participant_bound','kitchen_commit','message_received','owner_maintenance'].includes(String(e.kind))))throw Error('fresh_household_requires_empty_database');
  const config={accessToken:'',appSecret:'',verifyToken:'',phoneNumberId:'',wabaId:'',graphVersion:'v25.0',allowedSenders:[input.owner]};
  const roles=new ParticipantRoles(store,()=>config,now);await roles.initialize();
  await roles.bindCook(input.cook,false);
  // Same key and empty catalog as the hosted worker's own first start.
  if(!household(store.events,initialHousehold))await commitHouse(store,undefined,initialHousehold,`house:${initialHousehold}:initial`,[],{},defaultRules);
  await initializeAgent(store,roles,initialHousehold);
  await initializePreferences(store,roles,initialHousehold);
  const owner=roles.active('owner',initialHousehold)!;
  await applyOwnerMaintenance(store,roles,{approvalId:input.approvalId,home:initialHousehold,ownerBinding:owner.bindingKey,expectedOwner:input.owner},true);
  const cook=roles.active('cook',initialHousehold)!;
  if(selectedOwnerHome(store.events)!==initialHousehold||owner.identity!==input.owner||cook.identity!==input.cook||cook.isTest)throw Error('fresh_household_readback_failed');
  return {householdId:initialHousehold,ownerBinding:owner.bindingKey,cookBinding:cook.bindingKey,activeMembers:roles.bindings().length};
}
