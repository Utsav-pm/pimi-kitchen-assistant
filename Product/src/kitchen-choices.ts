import { createHash, randomUUID } from 'node:crypto';
import type { Choice, Cycle, Category, House, Recipe, Item } from './households.ts';
import type { JournalEvent } from './journal.ts';

export const dishKey=(ids:string[])=>[...new Set(ids)].sort().join('|');
export const recipeId=(key:string)=>`recipe:${createHash('sha256').update(key).digest('hex').slice(0,24)}`;
export function choiceFingerprint(c:Cycle,phase:Choice['phase'],category?:Category):string {
  const value=phase==='meal'?{selected:category?c.selected[category]:null,shown:category?c.shown[category]:[],round:c.round,skipped:category?c.skipped.includes(category):false}:
    {selected:c.selected,skipped:c.skipped,items:c.items,complete:c.complete,revision:c.ingredientRevision || 0,refs:c.recipeRefs || []};
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}
export function makeChoice(c:Cycle,source:string,date:string,phase:Choice['phase'],values:{title:string;value:string}[],category?:Category):Choice {
  return {id:`choice:${randomUUID()}`,kind:'choice',version:1,status:'open',cycleId:c.id,binding:c.ownerBinding,source,phase,...(category?{category}:{}),
    fingerprint:choiceFingerprint(c,phase,category),renderDate:date,options:values.map(v=>({id:randomUUID(),title:[...v.title].slice(0,20).join(''),value:v.value}))};
}
export function choiceIsCurrent(choice:Choice,c:Cycle,date:string):boolean {
  return choice.status==='open' && choice.binding===c.ownerBinding && choice.renderDate===date && !['handoff','cancelled'].includes(c.status) &&
    !c.checkId && choice.fingerprint===choiceFingerprint(c,choice.phase,choice.category);
}
// Backfill is read-only and conservative: only completed, source-attributed owner baselines.
// A deleted recipe tombstone prevents resurrecting it from historical cycles.
export function availableRecipes(h:House,events:readonly JournalEvent[]):Recipe[] {
  const recipes=new Map(h.records.filter((r):r is Recipe=>r.kind==='recipe').map(r=>[r.dishKey,r]));
  for(const e of events) {
    if(e.kind!=='kitchen_commit' || e.householdId!==h.id || !e.sourceKey)continue;
    const source=events.find(s=>s.kind==='message_received' && s.key===e.sourceKey && s.householdId===h.id && s.participantRole==='owner');
    if(!source)continue;
    for(const c of (e.records || []) as Cycle[]) {
      if(c.kind!=='cycle' || !c.complete || c.status!=='handoff' || !c.items.length || c.rememberMode==='once')continue;
      const mealIds=Object.values(c.selected),key=dishKey(mealIds);
      if(!key || h.records.some(r=>r.kind==='recipe' && r.dishKey===key))continue;
      recipes.set(key,{id:recipeId(key),kind:'recipe',version:0,status:'active',dishKey:key,mealIds,items:structuredClone(c.items),
        source:String(e.sourceKey),sourceDate:c.date,ownerBinding:c.ownerBinding});
    }
  }
  return [...recipes.values()].filter(r=>r.status==='active');
}
export function proposedRecipe(c:Cycle,recipes:Recipe[]):{items:Item[];refs:{id:string;version:number}[]}|undefined {
  const ids=Object.values(c.selected);if(!ids.length)return;
  const exact=recipes.find(r=>r.dishKey===dishKey(ids));
  const selected=exact?[exact]:ids.map(id=>recipes.find(r=>r.dishKey===dishKey([id])));
  if(selected.some(r=>!r))return;
  const items:Item[]=[];
  for(const r of selected as Recipe[])for(const item of r.items) {
    const previous=items.find(i=>i.label.toLowerCase()===item.label.toLowerCase());
    // Separate dishes may each need this item. Do not invent an aggregate quantity.
    if(previous)return;
    items.push(structuredClone(item));
  }
  return {items,refs:(selected as Recipe[]).map(r=>({id:r.id,version:r.version}))};
}
