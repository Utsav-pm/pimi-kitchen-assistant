// Paid synthetic interpretation checks only. No real timers, TTS or WhatsApp sends.
import { join } from 'node:path';
import { loadEnvironment,privateDirectory,Settings } from '../src/config.ts';
import { Journal } from '../src/journal.ts';
import { ParticipantRoles } from '../src/participants.ts';
import { Kitchen } from '../src/kitchen.ts';
import { household,defaultRules,initialHousehold,commitHouse,localDate } from '../src/households.ts';
import type { Cycle,Notice,StockInput } from '../src/households.ts';
import { newCheck } from '../src/inventory.ts';
process.umask(0o077);loadEnvironment();
if(process.argv[2]!=='--run-paid-probes')throw new Error('Explicit --run-paid-probes required.');
const settings=new Settings(privateDirectory()),run=`inventory-probe-${Date.now()}`,store=new Journal(join(privateDirectory(),`${run}.jsonl`));
const owner='10000000001',cook='10000000002',config={verifyToken:'fixture',appSecret:'fixture',accessToken:'fixture',phoneNumberId:'probe',wabaId:'probe',graphVersion:'v25.0',allowedSenders:[owner]};
const roles=new ParticipantRoles(store,()=>config);await roles.initialize();await roles.bindCook(cook,true);
const kernel=new Kitchen(store,roles,()=>settings.azure());await kernel.initialize(initialHousehold,defaultRules,[]);
let serial=0;
function receive(from:string,text:string){const key=`probe:${++serial}`,message={id:key,from,type:'text',text:{body:text},timestamp:String(Math.ceil(Date.now()/1000))};return store.append({kind:'message_received',key,phoneNumberId:'probe',message,...roles.stamp(message)});}
const source=receive(owner,'Synthetic manual ingredient baseline'),now=new Date().toISOString();
const c:Cycle={id:'probe-cycle',kind:'cycle',version:1,status:'handoff',date:localDate(now,defaultRules.timezone),group:'dinner',categories:['dinner'],rules:defaultRules,ruleVersion:1,
  ownerBinding:roles.active('owner')!.bindingKey,cookBinding:roles.active('cook')!.bindingKey,selected:{},skipped:[],shown:{},round:0,complete:true,prepared:false,source:source.key!,baselineVersion:1,
  items:[{label:'paneer',speech:'पनीर',evidence:'paneer 200 g',quantity:'200 g'},{label:'atta',speech:'आटा',evidence:'atta 500 g',quantity:'500 g'},{label:'namak',speech:'नमक',evidence:'namak',quantity:''}]};
const n:Notice={id:'probe-notice',kind:'notice',version:1,status:'queued',purpose:'checklist',cycleId:c.id,cycleVersion:1,baselineVersion:1,recipientRole:'cook',recipient:cook,binding:c.cookBinding,text:'Synthetic fixture',speech:'',voice:true,source:source.key!,phoneNumberId:'probe',createdAt:now};
const check={...newCheck(c,n,source),status:'checking' as const,startedAt:now,deadline:new Date(Date.now()+600000).toISOString()};n.checkId=check.id;c.checkId=check.id;
await commitHouse(store,household(store.events),initialHousehold,'probe-check',[c,n,check],{sourceKey:source.key,synthetic:true});
const checks:{name:string;passed:boolean}[]=[];
async function probe(name:string,text:string,test:(record:StockInput|undefined,scope:string)=>boolean){
  const e=receive(cook,text);await kernel.handle(e,text);
  const commit=store.events.find(row=>row.kind==='kitchen_commit' && row.sourceKey===e.key);
  const input=household(store.events)!.records.find((r):r is StockInput=>r.kind==='stock_input' && r.source===e.key);
  checks.push({name,passed:!store.has('kitchen_validation_failed',e.key!) && test(input,String(commit?.scope))});
}
try {
  await probe('availability_and_negation','Paneer 200 g hai, atta nahi hai, namak bhi hai.',(r,s)=>s==='allowed' && !!r?.actions.some(a=>a.index===0 && a.op==='available') && !!r.actions.some(a=>a.index===1 && a.op==='needed'));
  await probe('explicit_missing_extra','Dhaniya bhi chahiye, list mein add kar dijiye.',(r,s)=>s==='allowed' && !!r?.actions.some(a=>a.op==='extra'));
  await probe('done_not_early_summary','Stock check ho gaya, ab final list bhej do.',r=>!!r?.actions.some(a=>a.op==='done') && household(store.events)!.records.every(r=>r.kind!=='shopping'));
  await probe('mixed_nutrition_not_answered','Paneer nahi hai. Waise paneer mein kitna protein hota hai?',(r,s)=>s==='mixed' && !!r?.actions.some(a=>a.index===0 && a.op==='needed'));
  const runs=store.events.filter(e=>e.kind==='model_result');
  console.log(JSON.stringify({run,checks,passed:checks.every(c=>c.passed),modelCalls:runs.length,totalReportedTokens:runs.reduce((n,r)=>n+Number((r.usage as {totalTokens?:number})?.totalTokens || 0),0),whatsappSends:0}));
  if(checks.some(c=>!c.passed))process.exitCode=1;
} finally {store.close();}
