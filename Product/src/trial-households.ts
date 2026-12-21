import {randomUUID} from 'node:crypto';
import type {EventStore} from './store.ts';
import {ParticipantRoles,normalizePhone} from './participants.ts';
import {commitHouse,household,validateRules} from './households.ts';
import type {Rules} from './households.ts';
import {agentState,initializeAgent,agentHash,commitAgent} from './agent-state.ts';
import type {AgentRecord} from './agent-state.ts';
import {preferencePolicy,validatePreferences} from './participant-preferences.ts';
import type {Preferences} from './participant-preferences.ts';
import {selectedOwnerHome} from './owner-maintenance.ts';

export async function initializePreferences(store:EventStore,roles:ParticipantRoles,home:string,configured?:{owner:Preferences;cook:Preferences}){
  const state=agentState(store.events,home);if(!state)throw Error('household_not_initialized');
  const now=new Date(roles.now()).toISOString();
  const records:AgentRecord[]=(['owner','cook'] as const).flatMap(role=>{
    const binding=roles.active(role,home);if(!binding)throw Error('participant_unavailable');
    const id=`setting:${binding.bindingKey}:standing`;if(state.records.some(r=>r.id===id))return [];
    const preferences=validatePreferences(configured?.[role]||{language:role==='owner'?'English':'Roman Hinglish',media:role==='owner'?'text':'text_audio',contact:'contextual'});
    return [{id,kind:'setting',version:1,status:'active',householdId:home,binding:binding.bindingKey,preferences,taskId:null,validUntil:null,updatedAt:now,evidence:[],policy:preferencePolicy,origin:configured?'private_trial_setup':'existing_household_settings_migration'}];
  });
  if(!records.length)return;
  const key=`${preferencePolicy}:${home}:${agentHash(records)}`;
  await store.append({kind:'coordination_review',key,householdId:home,status:'approved',stateRevision:state.revision,draftHash:agentHash(records),reviewer:'validated_private_configuration',verdict:{verdict:'approve',issues:[]}});
  await commitAgent(store,state,records,`${key}:commit`,{reviewId:key,configurationMigration:true});
}

type TrialSetup={home:string;owner:string;cook:string;cookIsTest:boolean;rules:Rules;preferences:{owner:Preferences;cook:Preferences}};
export class TrialHouseholds{
  readonly store:EventStore;readonly roles:ParticipantRoles;private queue:Promise<unknown>=Promise.resolve();
  constructor(store:EventStore,roles:ParticipantRoles){this.store=store;this.roles=roles;}
  create(input:TrialSetup){const next=this.queue.then(()=>this.setup(input));this.queue=next.catch(()=>{});return next;}
  createMeal(input:{home:string;owner:string;cook:string;cookIsTest:boolean;additionalOwners?:string[];shareCook?:boolean;label?:string}){
    const next=this.queue.then(async()=>{
      if(selectedOwnerHome(this.store.events))throw Error('single_owner_mode');
      if(!/^home:trial:[a-z0-9_-]{1,40}$/.test(input.home))throw Error('invalid_trial_home');
      const owner=normalizePhone(input.owner),cook=normalizePhone(input.cook),others=(input.additionalOwners||[]).map(normalizePhone);
      const identities=[owner,cook,...others],foreign=this.roles.bindings().filter(b=>identities.includes(b.identity)&&b.householdId!==input.home);
      if(others.length>8||new Set(identities).size!==identities.length||foreign.some(b=>!(input.shareCook===true&&b.identity===cook&&b.role==='cook')))throw Error('identity_already_in_trial');
      if(input.shareCook!==undefined&&typeof input.shareCook!=='boolean')throw Error('invalid_shared_cook');
      const label=input.label?.trim();if(label&&(!/^[\p{L}\p{N} ._-]{1,20}$/u.test(label)||this.roles.bindings().some(b=>b.householdId!==input.home&&this.roles.householdLabel(b.householdId)===label)))throw Error('invalid_household_label');
      const sharedFrom=foreign.find(b=>b.identity===cook);
      const key=`meal-trial:${input.home}`,hash=agentHash({owner,cook,others,isTest:input.cookIsTest===true,...input.shareCook?{shareCook:true}:{},...label?{label}:{}});
      const old=this.store.events.find(e=>e.kind==='meal_home_setup'&&e.key===key);
      if(old&&old.configHash!==hash||!old&&this.roles.bindings().some(b=>b.householdId===input.home))throw Error('trial_setup_conflict');
      if(this.store.has('meal_home_ready',key))return {householdId:input.home,alreadyReady:true};
      if(!old)await this.store.append({kind:'meal_home_setup',key,householdId:input.home,configHash:hash,...label?{label}:{},...input.shareCook?{shareCook:true}:{}});
      for(const [index,identity] of identities.entries()){
        if(this.store.events.some(e=>e.kind==='participant_bound'&&e.householdId===input.home&&e.identity===identity))continue;
        await this.store.append({kind:'participant_bound',key:`member:${randomUUID()}`,householdId:input.home,identity,role:index===1?'cook':'owner',additional:index>1,isTest:index===1&&input.cookIsTest===true,activatedAt:new Date(this.roles.now()).toISOString(),...index===1&&sharedFrom?{sharedCook:true,sharedFromBinding:sharedFrom.bindingKey}:{}});
      }
      // No household rules, catalog, previous memory or language is imported.
      await this.store.append({kind:'meal_home_ready',key,householdId:input.home});return {householdId:input.home,alreadyReady:false};
    });this.queue=next.catch(()=>{});return next;
  }
  private async setup(input:TrialSetup){
    if(selectedOwnerHome(this.store.events))throw Error('single_owner_mode');
    if(!/^home:trial:[a-z0-9_-]{1,40}$/.test(input.home))throw Error('invalid_trial_home');
    const rules=validateRules(input.rules),owner=normalizePhone(input.owner),cook=normalizePhone(input.cook);
    if(owner===cook||this.roles.bindings().some(b=>[owner,cook].includes(b.identity)&&b.householdId!==input.home))throw Error('identity_already_in_trial');
    const preferences={owner:validatePreferences(input.preferences.owner),cook:validatePreferences(input.preferences.cook)};
    const config={...input,owner,cook,rules,preferences},hash=agentHash(config),key=`trial-setup:${input.home}`;
    const existing=this.store.events.find(e=>e.kind==='trial_home_setup'&&e.key===key);
    if(existing&&existing.configHash!==hash||!existing&&household(this.store.events,input.home))throw Error('trial_setup_conflict');
    if(this.store.has('trial_home_ready',key))return {householdId:input.home,alreadyReady:true};
    if(!existing)await this.store.append({kind:'trial_home_setup',key,householdId:input.home,configHash:hash});
    if(!household(this.store.events,input.home))await commitHouse(this.store,undefined,input.home,`${key}:rules`,[],{privateSetup:true},rules);
    for(const role of ['owner','cook'] as const){const active=this.roles.active(role,input.home);
      if(active&&active.identity!==config[role])throw Error('trial_setup_binding_conflict');
      if(!active)await this.store.append({kind:'participant_bound',key:`${role}:${randomUUID()}`,householdId:input.home,role,identity:config[role],isTest:role==='cook'&&input.cookIsTest,activatedAt:new Date(this.roles.now()).toISOString()});
    }
    await initializeAgent(this.store,this.roles,input.home);
    await initializePreferences(this.store,this.roles,input.home,preferences);
    await this.store.append({kind:'trial_home_ready',key,householdId:input.home,configHash:hash});
    return {householdId:input.home,alreadyReady:false};
  }
}
