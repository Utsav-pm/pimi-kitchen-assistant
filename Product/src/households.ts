import { readFileSync } from 'node:fs';
import type { EventStore } from './store.ts';
import type { JournalEvent } from './journal.ts';

export const initialHousehold = 'home:initial';
export type Category = 'breakfast' | 'lunch' | 'dinner';
export type Rules = { timezone: string; groups: { id: string; categories: Category[]; dayOffset: number }[];
  inventoryCheckSeconds: number; memberHourlyLimit: number; householdHourlyLimit: number; inventoryBaselineMode?: 'needed'|'unconfirmed' };
export const defaultRules: Rules = { timezone: 'Asia/Kolkata', groups: [
  { id: 'breakfast_lunch', categories: ['breakfast','lunch'], dayOffset: 1 },
  { id: 'dinner', categories: ['dinner'], dayOffset: 0 }], inventoryCheckSeconds: 600, memberHourlyLimit: 60, householdHourlyLimit: 100 };
export const categories: Category[] = ['breakfast','lunch','dinner'];
export function quantityKey(value:string):string {
  return value.normalize('NFKC').toLowerCase().replace(/[०-९]/g,d=>String(d.charCodeAt(0)-0x0966)).replace(/\s+/g,'')
    .replace(/(?:kilograms?|kilos?|किलोग्राम|किलो)$/,'kg').replace(/(?:grams?|ग्राम)$/,'g')
    .replace(/(?:millilitres?|milliliters?|मिलीलीटर)$/,'ml').replace(/(?:litres?|liters?|लीटर)$/,'l');
}
export type Meal = { id: string; kind: 'meal'; version: number; status: 'enabled' | 'disabled'; name: string; category: Category; evidence: string };
export type Item = { label: string; speech: string; evidence: string; quantity: string; sourceKey?: string };
export type ReplyButton = { id: string; title: string };
export type Recipe = { id:string;kind:'recipe';version:number;status:'active'|'deleted';dishKey:string;mealIds:string[];
  items:Item[];source:string;sourceDate:string;ownerBinding:string };
export type Choice = { id:string;kind:'choice';version:number;status:'open'|'used';cycleId:string;binding:string;source:string;
  phase:'meal'|'ingredients';category?:Category;fingerprint:string;renderDate:string;usedSource?:string;
  options:{id:string;title:string;value:string}[] };
export type Cycle = { id: string; kind: 'cycle'; version: number; status: 'choosing' | 'ingredients' | 'handoff' | 'cancelled';
  date: string; group: string; categories: Category[]; rules: Rules; ruleVersion: number;
  ownerBinding: string; cookBinding: string; selected: Partial<Record<Category,string>>; skipped: Category[];
  shown: Partial<Record<Category,string[]>>; round: number; items: Item[]; complete: boolean; prepared: boolean; source: string; handoffCount?: number;
  baselineVersion?: number; checkId?: string; collecting?:boolean; reusePending?:boolean;
  recipeRefs?:{id:string;version:number}[]; rememberMode?:'default'|'once'|'save'; ingredientRevision?:number;recipeLookupDone?:boolean };
export type Fact = { id: string; kind: 'fact'; version: number; status: 'confirmed' | 'candidate' | 'deleted' | 'superseded';
  factKind: 'preference' | 'schedule' | 'alias' | 'temporary'; label: string; value: string; evidence: string;
  audience: 'owner' | 'shared' | 'self'; binding: string; validUntil: string | null; source: string;
  mealIds?: string[]; preference?: 'prefer' | 'avoid' | 'none' };
export type Restock = { id: string; kind: 'restock'; version: number; status: 'open' | 'ordered' | 'resolved' | 'cancelled';
  item: Item; source: string; reportedAt: string };
export type Notice = { id: string; kind: 'notice'; version: number; status: 'queued'; cycleId: string; cycleVersion: number;
  recipientRole: 'owner' | 'cook'; recipient: string; binding: string; text: string; speech: string; voice: boolean;
  source: string; phoneNumberId: string; createdAt: string; renderDate?: string; purpose?: 'checklist' | 'shopping' | 'choices'; checkId?: string; baselineVersion?: number; snapshotId?: string;
  buttons?:ReplyButton[]; choiceId?:string };
export type StockAction = { op: 'available' | 'needed' | 'uncertain' | 'extra' | 'all_needed' | 'done'; index: number; item: Item };
export type StockInput = { id:string;kind:'stock_input';version:number;status:'recorded'|'late';checkId:string;source:string;receivedAt:string;providerAt:string;actions:StockAction[] };
export type StockCheck = { id:string;kind:'check';version:number;status:'awaiting_delivery'|'checking'|'finalizing'|'summary_ready'|'summary_sent'|'blocked'|'cancelled';
  cycleId:string;baselineVersion:number;noticeId:string;durationSeconds:number;baseline:Item[];ownerBinding:string;cookBinding:string;source:string;createdAt:string;
  startedAt?:string;deadline?:string;acceptedKeys?:string[];snapshotId?:string;summaryNoticeId?:string;reason?:string;baselineMode?:'needed'|'unconfirmed' };
export type ShoppingItem = { item:Item;state:'unconfirmed'|'available'|'needed'|'uncertain'|'ordered';source:string;restockId?:string;restockVersion?:number;previouslyListed?:boolean;notes?:string[] };
export type Shopping = { id:string;kind:'shopping';version:number;status:'frozen';checkId:string;cycleId:string;source:string;deadline:string;createdAt:string;
  items:ShoppingItem[];unreadSources:string[];acceptedKeys:string[];text:string;restockVersions:{id:string;version:number}[];baselineMode?:'needed'|'unconfirmed' };
export type KitchenRecord = Meal | Cycle | Fact | Restock | Notice | StockCheck | StockInput | Shopping | Recipe | Choice;
export type House = { id: string; revision: number; rules: Rules; ruleVersion: number; records: KitchenRecord[] };

export function validateRules(value: unknown): Rules {
  const r = value as Rules;
  if (!r || typeof r.timezone !== 'string') throw new Error('Invalid household rules.');
  if(r.inventoryBaselineMode!==undefined && !['needed','unconfirmed'].includes(r.inventoryBaselineMode))throw new Error('Invalid inventory baseline rule.');
  new Intl.DateTimeFormat('en', { timeZone: r.timezone });
  if (!Array.isArray(r.groups) || !r.groups.length || r.groups.length > 3) throw new Error('Invalid meal groups.');
  const seen = new Set<string>(), ids = new Set<string>();
  for (const g of r.groups) {
    if (!g || !/^[a-z][a-z0-9_]{0,30}$/.test(g.id) || ids.has(g.id) || !Array.isArray(g.categories) || !g.categories.length ||
      !Number.isInteger(g.dayOffset) || g.dayOffset < 0 || g.dayOffset > 7) throw new Error('Invalid meal group.');
    ids.add(g.id);
    for (const c of g.categories) { if (!categories.includes(c) || seen.has(c)) throw new Error('Meal categories must be unique.'); seen.add(c); }
  }
  for (const [n,min,max] of [[r.inventoryCheckSeconds,60,3600],[r.memberHourlyLimit,1,200],[r.householdHourlyLimit,1,500]]) {
    if (!Number.isInteger(n) || n < min || n > max) throw new Error('Household limits out of range.');
  }
  return structuredClone(r);
}
export function localDate(at: string, timezone: string): string {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit' });
  // Explicit parts avoid locale-specific ordering.
  const map = Object.fromEntries(parts.formatToParts(new Date(at)).map(p => [p.type,p.value]));
  return `${map.year}-${map.month}-${map.day}`;
}
export function addDays(date: string, days: number): string { return new Date(Date.parse(`${date}T12:00:00Z`) + days * 86400000).toISOString().slice(0,10); }
export function household(events: readonly JournalEvent[], id = initialHousehold): House | undefined {
  let current: House | undefined;
  for (const e of events) {
    if (e.kind !== 'kitchen_commit' || e.householdId !== id) continue;
    if (!current) current = { id, revision: 0, rules: structuredClone(defaultRules), ruleVersion: 0, records: [] };
    current.revision = Number(e.revision);
    if (e.rules) { current.rules = e.rules as Rules; current.ruleVersion = current.revision; }
    for (const record of (e.records || []) as KitchenRecord[]) {
      const index = current.records.findIndex(r => r.id === record.id);
      if (index < 0) current.records.push(record); else current.records[index] = record;
    }
  }
  return current && structuredClone(current);
}
export function catalogCandidates(): Meal[] {
  const text = readFileSync(new URL('../research/MEAL_LIBRARY.md', import.meta.url), 'utf8');
  return text.split('\n').flatMap(line => {
    const match = /^\| ([BLD]\d+) \| ([^|]+) \| ([^|]+) \|/.exec(line);
    if (!match) return [];
    return [{ id: match[1], kind: 'meal' as const, version: 1, status: 'disabled' as const, name: match[2].trim(),
      category: ({ B:'breakfast',L:'lunch',D:'dinner' } as const)[match[1][0] as 'B'|'L'|'D'], evidence: match[3].trim() }];
  });
}
export async function commitHouse(store: EventStore, house: House | undefined, id: string, key: string, records: KitchenRecord[],
  extra: Record<string,unknown> = {}, rules?: Rules): Promise<JournalEvent> {
  const prior = store.events.find(e => e.kind === 'kitchen_commit' && e.key === key);
  if (prior) return prior;
  if ((household(store.events,id)?.revision || 0) !== (house?.revision || 0)) throw new Error('Household changed; retry with current state.');
  return store.append({ ...extra, kind: 'kitchen_commit', key, householdId: id, expectedRevision: house?.revision || 0,
    revision: (house?.revision || 0)+1, records, ...(rules ? { rules: validateRules(rules) } : {}) });
}
