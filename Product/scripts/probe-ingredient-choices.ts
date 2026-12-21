// Explicit paid real-model probe. Synthetic fixtures only; no WhatsApp send or production-state writes.
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { loadEnvironment,Settings,privateDirectory } from '../src/config.ts';
import type { RuntimeConfig } from '../src/config.ts';
import { Journal } from '../src/journal.ts';
import { ParticipantRoles } from '../src/participants.ts';
import { Kitchen } from '../src/kitchen.ts';
import { household,initialHousehold,defaultRules } from '../src/households.ts';
import type { Cycle,Meal } from '../src/households.ts';
loadEnvironment();const settings=new Settings(privateDirectory());
if(!settings.azure().enabled)throw new Error('Azure must already be configured and enabled.');
const root=mkdtempSync(join(privateDirectory(),'ingredient-probe-'));
const owner='10000000001',cook='10000000002';
const config:RuntimeConfig={verifyToken:'fixture',appSecret:'fixture',accessToken:'fixture',phoneNumberId:'10001',wabaId:'10002',graphVersion:'v25.0',allowedSenders:[owner]};
const meals:Meal[]=[{id:'D01',kind:'meal',version:1,status:'enabled',name:'Paneer sabzi + roti',category:'dinner',evidence:'synthetic fixture'}];
const stores:Journal[]=[];let fixtureId=0;
async function fixture(){const store=new Journal(join(root,`${++fixtureId}.jsonl`));stores.push(store);let now=Math.floor(Date.now()/1000)*1000,serial=0;
  const roles=new ParticipantRoles(store,()=>config,()=>now);await roles.initialize();await roles.bindCook(cook,true);
  const kitchen=new Kitchen(store,roles,()=>settings.azure());await kitchen.initialize(initialHousehold,{...defaultRules,inventoryBaselineMode:'needed'},meals);
  const turn=async(text:string,from=owner,quote?:string)=>{const id=`probe-${++serial}`,message={id,from,type:'text',text:{body:text},timestamp:String(Math.floor(now/1000)),...(quote?{context:{id:quote}}:{})};
    const e=store.append({kind:'message_received',key:`10001:${id}`,phoneNumberId:'10001',...roles.stamp(message),message});const response=await kitchen.handle(e,text);return {event:e,response};};
  const cycle=()=>household(store.events)!.records.filter((r):r is Cycle=>r.kind==='cycle').at(-1);
  return {store,turn,cycle,advance:()=>{now+=86400000;}};
}
const results:{case:string;passed:boolean}[]=[];
const check=(name:string,value:unknown)=>{results.push({case:name,passed:!!value});console.log(JSON.stringify(results.at(-1)));};
try{
  const a=await fixture();await a.turn('Aaj dinner mein paneer sabzi aur roti rakhna. Ingredients: paneer, capsicum, chilli,');
  check('combined_list_trailing_comma',a.cycle()?.items.length===3 && a.cycle()?.status==='handoff');
  a.advance();await a.turn('Aaj dinner mein paneer sabzi aur roti banaana hai.');
  check('saved_list_requires_confirmation',a.cycle()?.reusePending && !a.cycle()?.checkId && a.cycle()?.items.length===3);
  await a.turn('Haan, yehi saved ingredients use karo aur cook ko bhej do.');
  check('plain_language_saved_confirmation',a.cycle()?.status==='handoff');
  const b=await fixture();const first=await b.turn('Aaj dinner mein paneer sabzi aur roti. Ingredients parts mein bhejunga. Abhi paneer 200 g, baaki baad mein.');
  check('explicit_multipart_waits',b.cycle()?.collecting && b.cycle()?.items.length===1 && !b.cycle()?.checkId);
  const ref=await b.turn('I have sent ingredients in the last message.');
  check('unquoted_reference_acknowledges',ref.response.text.includes('paneer') && !b.cycle()?.checkId);
  const quoted=await b.turn('Refer to this message.',owner,(first.event.message as {id:string}).id);
  check('quoted_reference_acknowledges',quoted.response.text.includes('paneer') && !b.cycle()?.checkId);
  await b.turn('Capsicum 2 aur chilli 3 bhi. List complete hai, cook ko bhej do.');
  check('multipart_complete_with_final_items',b.cycle()?.items.length===3 && b.cycle()?.status==='handoff');
  const c=await fixture();await c.turn('mnustard oil missing, 1 litre chahiye',cook);
  const needs=household(c.store.events)!.records.filter(r=>r.kind==='restock');check('spontaneous_typo_shortage',needs.length===1 && needs[0].status==='open');
  await c.turn('mustard oil 1 litre chahiye',cook);check('repeated_shortage_deduplicates',household(c.store.events)!.records.filter(r=>r.kind==='restock').length===1);
} finally {
  const runs=stores.flatMap(s=>s.events.filter(e=>e.kind==='model_result'));
  console.log(JSON.stringify({cases:results.length,passed:results.filter(r=>r.passed).length,modelRuns:runs.length,
    totalTokens:runs.reduce((sum,e)=>sum+Number((e.usage as {totalTokens?:number})?.totalTokens || 0),0),syntheticOnly:true,whatsappSends:0}));
  for(const s of stores)s.close();
  if(results.some(r=>!r.passed))process.exitCode=1;
}
