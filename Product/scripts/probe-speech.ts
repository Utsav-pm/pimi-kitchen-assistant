// Explicit synthetic paid script-conversion probes, with no WhatsApp sends or TTS requests.
import { join } from 'node:path';
import { loadEnvironment,privateDirectory,Settings } from '../src/config.ts';
import { Journal } from '../src/journal.ts';
import { SpeechScripts } from '../src/speech-script.ts';
process.umask(0o077);loadEnvironment();
if(process.argv[2]!=='--run-paid-probes')throw new Error('Explicit --run-paid-probes required.');
const settings=new Settings(privateDirectory()),run=`speech-probe-${Date.now()}`,store=new Journal(join(privateDirectory(),`${run}.jsonl`));
const scripts=new SpeechScripts(store,()=>settings.azure());
const cases=[
  {name:'menu_names',text:'Aaj dinner ke liye yeh options hain:\n1. Paneer sabzi + roti\n2. Soyabean gravy/sabzi + roti\n3. Palak paneer + roti\nAap kya rakhna chahenge? Saath mein ingredients bhi bhej dijiye.'},
  {name:'dish_ingredients_quantities',text:'Aaj dinner ke liye Paneer sabzi + roti banana hai. Ingredients: paneer (200 g), atta (500 g), namak.'}
];
const checks:{name:string;passed:boolean}[]=[];
try {
  for(const [n,c] of cases.entries()) {
    try {const script=await scripts.convert(`probe:${n}`,`in:probe:${n}`,c.text);checks.push({name:c.name,passed:!/[a-zA-Z]/.test(script) && /पनीर/.test(script)});}
    catch {checks.push({name:c.name,passed:false});}
  }
  const results=store.events.filter(e=>e.kind==='model_result');
  console.log(JSON.stringify({run,checks,modelCalls:results.length,totalReportedTokens:results.reduce((n,e)=>n+Number((e.usage as {totalTokens?:number})?.totalTokens || 0),0),whatsappSends:0,ttsCalls:0}));
  if(checks.some(c=>!c.passed))process.exitCode=1;
} finally {store.close();}
