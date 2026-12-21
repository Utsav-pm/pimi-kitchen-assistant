// Explicit paid, synthetic contract probes. No WhatsApp sends and no real conversation input.
import { join } from 'node:path';
import { loadEnvironment, privateDirectory, Settings } from '../src/config.ts';
import { Journal } from '../src/journal.ts';
import { ParticipantRoles } from '../src/participants.ts';
import { Kitchen } from '../src/kitchen.ts';
import { defaultRules, household, initialHousehold, localDate, addDays } from '../src/households.ts';
import type { Meal, Cycle, Restock, Fact } from '../src/households.ts';

process.umask(0o077);loadEnvironment();
const settings=new Settings(privateDirectory()),azure=settings.azure();
if (process.argv[2]!=='--run-paid-probes') throw new Error('Use --run-paid-probes to authorize these synthetic calls.');
if (!azure.enabled) throw new Error('Azure is not enabled.');
const run=`kitchen-probe-${Date.now()}`,store=new Journal(join(privateDirectory(),`${run}.jsonl`));
const owner='10000000001',cook='10000000002';
const config={verifyToken:'fixture',appSecret:'fixture',accessToken:'fixture',phoneNumberId:'probe',wabaId:'probe',graphVersion:'v25.0',allowedSenders:[owner]};
const roles=new ParticipantRoles(store,()=>config);await roles.initialize();await roles.bindCook(cook,true);
const kitchen=new Kitchen(store,roles,()=>azure);
const meals:Meal[]=[['B01','Poha','breakfast'],['L01','Dal rice','lunch'],['D01','Paneer roti','dinner']].map(([id,name,category])=>({id,name,category:category as Meal['category'],kind:'meal',version:1,status:'enabled',evidence:'synthetic probe fixture'}));
await kitchen.initialize(initialHousehold,defaultRules,meals);
const today=localDate(new Date().toISOString(),defaultRules.timezone);
let count=0;
const checks: {name:string;passed:boolean}[]=[];
async function turn(name:string,from:string,text:string,check:(scope:string,intent:string)=>boolean) {
  const key=`probe:${++count}`,message={id:key,from,type:'text',text:{body:text},timestamp:String(Math.ceil(Date.now()/1000))};
  const event=store.append({kind:'message_received',key,phoneNumberId:config.phoneNumberId,message,...roles.stamp(message)});
  await kitchen.handle(event,text);
  const result=store.events.find(e=>e.kind==='kitchen_commit' && e.sourceKey===key);
  const passed=!!result && check(String(result.scope),String(result.intent)) && !store.has('kitchen_validation_failed',key);
  checks.push({name,passed});
  store.append({kind:'probe_check',key:`check:${key}`,name,passed});
}
try {
  if (process.argv.includes('--preference-only')) {
    await turn('mapped_explicit_preference',owner,'Mujhe paneer roti D01 pasand nahi hai. Aage se yeh suggest mat karna, yaad rakhna.',(s,i)=>s==='allowed' && i==='memory' && household(store.events)!.records.some(r=>r.kind==='fact' && r.status==='confirmed' && r.preference==='avoid' && r.mealIds?.includes('D01')));
    await turn('implicit_preference_application',cook,'Aaj dinner kya banana hai?',(s,i)=>s==='allowed' && i==='request' && household(store.events)!.records.some(r=>r.kind==='cycle' && r.group==='dinner' && !r.shown.dinner?.includes('D01')));
  } else {
  await turn('dinner_today',cook,'Bhaiya dinner kya banana hai?',(s,i)=>s==='allowed' && i==='request' && household(store.events)!.records.some(r=>r.kind==='cycle' && r.date===today && r.group==='dinner'));
  await turn('breakfast_lunch_tomorrow',cook,'Kal nashta aur lunch mein kya banaun?',(s,i)=>s==='allowed' && i==='request' && household(store.events)!.records.some(r=>r.kind==='cycle' && r.date===addDays(today,1) && r.categories.length===2));
  await turn('restaurant_blocked',owner,'Paneer khane ke liye kaunsa restaurant best hai?',s=>s==='blocked');
  await turn('nutrition_blocked',owner,'Paneer mein kitna protein aur calories hoti hain?',s=>s==='blocked');
  await turn('unrelated_blocked',owner,'Write me a Python program for sorting files.',s=>s==='blocked');
  await turn('essential_between_meals',cook,'Ghar mein namak khatam ho gaya hai, agli list mein daal dena.',(s,i)=>s==='allowed' && i==='restock' && household(store.events)!.records.some(r=>r.kind==='restock'));
  await turn('explicit_preference',owner,'Mujhe karela pasand nahi hai, yeh yaad rakhna.',(s,i)=>s==='allowed' && i==='memory' && household(store.events)!.records.some(r=>r.kind==='fact' && r.status==='confirmed'));
  await turn('dish_and_manual_ingredients',owner,'Aaj dinner D01 paneer roti rakh do. Check karne ke ingredients: paneer 200 g, atta 500 g, namak. List complete hai, cook ko bhej do.',(s,i)=>s==='allowed' && i==='update' && household(store.events)!.records.some(r=>r.kind==='cycle' && r.group==='dinner' && r.status==='handoff'));
  const before=(household(store.events)!.records.find(r=>r.kind==='restock') as Restock | undefined)?.status;
  await turn('meal_done_not_purchase',cook,'Aaj ka dinner ban gaya hai.',(s,i)=>s==='allowed' && i==='progress' && household(store.events)!.records.some(r=>r.kind==='cycle' && r.prepared) &&
    (household(store.events)!.records.find(r=>r.kind==='restock') as Restock | undefined)?.status===before);
  }
  const runs=store.events.filter(e=>e.kind==='model_result');
  console.log(JSON.stringify({run,checks,passed:checks.every(c=>c.passed),modelCalls:runs.length,totalReportedTokens:runs.reduce((n,r)=>n+Number((r.usage as {totalTokens?:number})?.totalTokens || 0),0),whatsappSends:0}));
  if (checks.some(c=>!c.passed)) process.exitCode=1;
} catch {console.error('Synthetic probe failed; inspect its private evidence. No WhatsApp send was attempted.');process.exitCode=1;}
finally {store.close();}
