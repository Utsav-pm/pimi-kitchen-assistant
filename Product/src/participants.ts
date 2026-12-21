import { randomUUID } from 'node:crypto';
import type { RuntimeConfig } from './config.ts';
import type { EventStore } from './store.ts';
import type { JournalEvent } from './journal.ts';
import { initialHousehold } from './households.ts';
import {indexedEvents} from './event-index.ts';
import {householdActive,selectedOwnerHome} from './owner-maintenance.ts';

export type ParticipantRole = 'owner' | 'cook';
export type ParticipantBinding = { identity: string; role: ParticipantRole; bindingKey: string; activatedAt: string; isTest: boolean; householdId: string; phoneChangedAt?:string };
export type IncomingIdentity = { from: string; timestamp?: string; type: string };
export const serviceWindowMilliseconds = 24 * 60 * 60 * 1000;
export function normalizePhone(value: string): string {
  const phone = value.replace(/[+\s()-]/g, '');
  if (!/^\d{8,15}$/.test(phone)) throw new Error('Use a phone number with country code.');
  return phone;
}

export class ParticipantRoles {
  readonly store: EventStore;
  readonly baseConfig: () => RuntimeConfig;
  readonly now: () => number;
  constructor(store: EventStore, baseConfig: () => RuntimeConfig, now = Date.now) { this.store = store; this.baseConfig = baseConfig; this.now = now; }

  active(role: ParticipantRole, householdId = initialHousehold): ParticipantBinding | undefined {
    if(!householdActive(this.store.events,householdId))return;
    let binding: ParticipantBinding | undefined;
    for (const event of indexedEvents(this.store.events).ofKinds('participant_bound','participant_unbound','owner_maintenance')) {
      if ((event.householdId || initialHousehold) !== householdId) continue;
      if (event.kind === 'participant_bound' && event.role === role && event.additional!==true) binding = { identity: String(event.identity), role,
        bindingKey: event.key!, activatedAt: String(event.activatedAt || event.at), isTest: event.isTest === true, householdId };
      if (event.kind === 'participant_unbound' && event.role === role && event.bindingKey === binding?.bindingKey) binding = undefined;
      if(event.kind==='owner_maintenance'&&role==='owner'&&binding&&binding.bindingKey===event.ownerBinding&&event.identity!==binding.identity)binding={...binding,identity:String(event.identity),phoneChangedAt:String(event.changedAt||event.at)};
    }
    return binding;
  }
  resolve(identity: string, householdId?:string): ParticipantBinding | undefined {
    const matches = this.readyBindings(identity).filter(binding => !householdId||binding.householdId===householdId);
    if(matches.length!==1)return; // Never infer a home from ambiguous identity.
    return matches[0];
  }
  readyBindings(identity:string):ParticipantBinding[]{
    const index=indexedEvents(this.store.events);
    return this.bindings().filter(binding=>binding.identity===identity).filter(binding=>{
      if(index.ofKind('trial_home_setup').some(e=>e.householdId===binding.householdId)&&!index.ofKind('trial_home_ready').some(e=>e.householdId===binding.householdId))return false;
      return !index.ofKind('meal_home_setup').some(e=>e.householdId===binding.householdId)||index.ofKind('meal_home_ready').some(e=>e.householdId===binding.householdId);
    });
  }
  bindings(): ParticipantBinding[] {
    const homes = new Set([initialHousehold, ...indexedEvents(this.store.events).ofKind('participant_bound').map(e => String(e.householdId || initialHousehold))]);
    const primary=[...homes].flatMap(home => [this.active('owner',home),this.active('cook',home)]).filter((b): b is ParticipantBinding => !!b);
    const extra=new Map<string,ParticipantBinding>();for(const e of indexedEvents(this.store.events).ofKinds('participant_bound','participant_unbound')){
      if(e.kind==='participant_bound'&&e.additional===true)extra.set(e.key!,{identity:String(e.identity),role:'owner',bindingKey:e.key!,activatedAt:String(e.activatedAt||e.at),isTest:e.isTest===true,householdId:String(e.householdId)});
      if(e.kind==='participant_unbound')extra.delete(String(e.bindingKey));
      if(e.kind==='participant_bound'&&e.role==='owner'&&e.additional!==true)for(const [key,b] of extra)if(b.householdId===e.householdId)extra.delete(key);
    }
    return [...primary,...extra.values()].filter(b=>householdActive(this.store.events,b.householdId)&&(!selectedOwnerHome(this.store.events)||b.role==='cook'||this.active('owner',b.householdId)?.bindingKey===b.bindingKey));
  }
  async initialize(): Promise<void> {
    const selected=selectedOwnerHome(this.store.events);
    if(selected){if(!this.active('owner',selected)||!this.active('cook',selected))throw Error('Maintained household is incomplete.');return;}
    const ownerPhone = normalizePhone(this.baseConfig().allowedSenders[0] || '');
    const existing = this.active('owner');
    if (existing) {
      if (existing.identity !== ownerPhone) throw new Error('Owner binding differs from local configuration; inspect before changing identity.');
      return;
    }
    await this.store.append({ kind: 'participant_bound', key: 'owner:initial', identity: ownerPhone, role: 'owner', isTest: false,
      householdId: initialHousehold, activatedAt: new Date(this.now()).toISOString(), timezone: 'Asia/Kolkata', lastInboundAt: this.latestLegacyOwnerTime(ownerPhone) });
  }
  async bindCook(value: string, isTest: boolean, householdId = initialHousehold): Promise<void> {
    if(!householdActive(this.store.events,householdId))throw Error('household_inactive');
    const identity = normalizePhone(value), owner = this.active('owner',householdId);
    if (!owner || owner.identity === identity) throw new Error('Cook must be a different contact from the configured owner.');
    if(this.bindings().some(b=>b.identity===identity&&b.householdId!==householdId))throw new Error('Identity already belongs to another active trial household.');
    const current = this.active('cook',householdId);
    if (current?.identity === identity && current.isTest === isTest) return;
    await this.store.append({ kind: 'participant_bound', key: `cook:${randomUUID()}`, identity, role: 'cook', isTest,
      householdId, activatedAt: new Date(this.now()).toISOString(), previousBinding: current?.bindingKey });
  }
  async unbindCook(householdId = initialHousehold): Promise<void> {
    const current = this.active('cook',householdId);
    if (current) await this.store.append({ kind: 'participant_unbound', key: `unbind:${randomUUID()}`, role: 'cook', bindingKey: current.bindingKey, householdId });
  }
  configuration(): RuntimeConfig {
    return { ...this.baseConfig(), allowedSenders: [...new Set(this.bindings().map(b => b.identity))] };
  }
  private eligibleTime(message: IncomingIdentity, receipt: number): number | undefined {
    if (!['text', 'audio', 'interactive','image','reaction','video'].includes(message.type)) return;
    const providerAt = Number(message.timestamp) * 1000;
    if (!Number.isFinite(providerAt) || providerAt <= 0 || providerAt > receipt + 60000) return;
    return Math.min(providerAt, receipt);
  }
  stamp(message: IncomingIdentity, householdId?:string): Record<string, unknown> | undefined {
    const binding = this.resolve(message.from,householdId);
    if (!binding) return;
    const providerAt = Number(message.timestamp) * 1000;
    if(binding.phoneChangedAt&&(!Number.isFinite(providerAt)||providerAt<Math.ceil(Date.parse(binding.phoneChangedAt)/1000)*1000))return;
    // Phone reactivation starts a fresh scope. Do not adopt delayed pre-activation messages.
    if (binding.role === 'cook' && Number.isFinite(providerAt) && providerAt < Math.ceil(Date.parse(binding.activatedAt) / 1000) * 1000) return;
    const time = this.eligibleTime(message, this.now());
    return { participantRole: binding.role, participantBinding: binding.bindingKey, participantIsTest: binding.isTest, householdId: binding.householdId,
      receivedAt:new Date(this.now()).toISOString(),
      activeCookBinding: binding.role === 'owner' ? this.active('cook',binding.householdId)?.bindingKey : undefined,
      serviceWindowAt: time === undefined ? undefined : new Date(time).toISOString() };
  }
  isCurrent(event: JournalEvent): boolean {
    if (event.phoneNumberId !== this.baseConfig().phoneNumberId) return false;
    const message = event.message as IncomingIdentity;
    const binding = this.resolve(message.from,String(event.householdId||initialHousehold));
    if (!binding) return false;
    if ((event.householdId || initialHousehold) !== binding.householdId) return false;
    if(binding.phoneChangedAt&&Number(message.timestamp)*1000<Math.ceil(Date.parse(binding.phoneChangedAt)/1000)*1000)return false;
    return event.participantBinding ? event.participantBinding === binding.bindingKey && event.participantRole === binding.role :
      binding.role === 'owner' && binding.bindingKey === 'owner:initial';
  }
  // Reading accepted history is distinct from admitting or replaying old inputs.
  historicalSourceCurrent(event:JournalEvent):boolean {
    if(!this.store.events.some(e=>e.kind==='message_received'&&e.key===event.key))return false;
    if(this.isCurrent(event))return true;
    if(event.phoneNumberId!==this.baseConfig().phoneNumberId||event.participantRole!=='owner')return false;
    const current=this.active('owner',String(event.householdId||initialHousehold));
    if(!current||event.participantBinding!==current.bindingKey)return false;
    let identity:string|undefined;
    for(const e of this.store.events){
      if(e===event||e.kind==='message_received'&&e.key===event.key)break;
      if(e.kind==='participant_bound'&&e.key===current.bindingKey)identity=String(e.identity);
      if(e.kind==='owner_maintenance'&&e.ownerBinding===current.bindingKey)identity=String(e.identity);
    }
    return identity===(event.message as IncomingIdentity)?.from;
  }
  private latestLegacyOwnerTime(identity: string): string | undefined {
    let latest = 0;
    for (const event of this.store.events) {
      if (event.kind !== 'message_received' || event.phoneNumberId !== this.baseConfig().phoneNumberId) continue;
      const message = event.message as IncomingIdentity;
      if (message.from !== identity || event.participantBinding) continue;
      const time = this.eligibleTime(message, Date.parse(event.at));
      if (time && time > latest) latest = time;
    }
    return latest ? new Date(latest).toISOString() : undefined;
  }
  window(binding: ParticipantBinding, now = this.now()): { open: boolean; lastInboundAt?: string; expiresAt?: string } {
    let latest = 0;
    for (const event of this.store.events) {
      if (event.kind !== 'message_received' || event.phoneNumberId !== this.baseConfig().phoneNumberId) continue;
      const message = event.message as IncomingIdentity;
      if (message.from !== binding.identity) continue;
      if(binding.phoneChangedAt&&Number(message.timestamp)*1000<Math.ceil(Date.parse(binding.phoneChangedAt)/1000)*1000)continue;
      if (event.participantBinding !== binding.bindingKey && !(binding.role === 'owner' && binding.bindingKey === 'owner:initial' && !event.participantBinding)) continue;
      const time = typeof event.serviceWindowAt === 'string' ? Date.parse(event.serviceWindowAt) : this.eligibleTime(message, Date.parse(event.at));
      if (time && Number.isFinite(time) && time <= now && time > latest) latest = time;
    }
    return latest ? { open: now < latest + serviceWindowMilliseconds, lastInboundAt: new Date(latest).toISOString(),
      expiresAt: new Date(latest + serviceWindowMilliseconds).toISOString() } : { open: false };
  }
  safeSummary() {
    return (['owner', 'cook'] as const).map(role => {
      const binding = this.active(role);
      return { role, active: !!binding, isTest: binding?.isTest || false, ...(binding ? this.window(binding) : { open: false }) };
    });
  }

  householdLabel(home:string):string {
    const setup=this.store.events.find(e=>e.kind==='meal_home_setup'&&e.householdId===home);
    if(typeof setup?.label==='string'&&setup.label.trim())return setup.label;
    const homes=[initialHousehold,...new Set(this.store.events.filter(e=>e.kind==='meal_home_setup'&&e.householdId!==initialHousehold).map(e=>String(e.householdId)))];
    return `Household ${homes.indexOf(home)+1||1}`;
  }
  isSharedCook(identity:string):boolean {
    const bindings=this.readyBindings(identity);
    return bindings.length>1&&bindings.every(b=>b.role==='cook');
  }
  labelledText(binding:ParticipantBinding,text:string):string {
    return binding.role==='cook'&&this.isSharedCook(binding.identity)?`[${this.householdLabel(binding.householdId)}]\n${text}`:text;
  }
  pendingHouseholdSelection(identity:string):boolean {
    return this.store.events.some(e=>e.kind==='household_route_input'&&(e.message as IncomingIdentity)?.from===identity&&!this.store.has('message_received',e.key!)&&!this.store.has('household_route_expired',e.key!)&&
      this.now()-Number((e.message as IncomingIdentity).timestamp)*1000<serviceWindowMilliseconds&&
      (e.options as {home:string;binding:string}[]).every(o=>this.resolve(identity,o.home)?.bindingKey===o.binding));
  }
}
