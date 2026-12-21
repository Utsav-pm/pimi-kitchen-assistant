// Inspect only synthetic supplemental checks; omit provider reasoning and credentials.
import {readFileSync,readdirSync,existsSync} from 'node:fs';
import {join} from 'node:path';
import {loadEnvironment,privateDirectory} from '../src/config.ts';
const name=process.argv[2];if(!/^(stock-correction|cross-day-conversation)-[A-Za-z0-9]+$/.test(name||''))throw Error('Supply a supported synthetic run name.');
loadEnvironment();const root=join(privateDirectory(),'meal-outcome-validation-2026-10-10',name);
const entries=existsSync(join(root,'events.jsonl'))?[{name:'conversation',path:root}]:readdirSync(root,{withFileTypes:true}).filter(e=>e.isDirectory()).map(e=>({name:e.name,path:join(root,e.name)}));
for(const entry of entries){
  const events=readFileSync(join(entry.path,'events.jsonl'),'utf8').trim().split('\n').map(line=>JSON.parse(line));
  const latest=events.findLast(e=>e.kind==='message_received')?.key,keys=events.filter(e=>e.kind==='model_attempt'&&e.sourceMessageId===`in:${latest}`).map(e=>e.key);
  console.log(JSON.stringify({case:entry.name,results:events.filter(e=>e.kind==='model_result'&&(!process.argv.includes('--latest')||keys.includes(e.key))).map(e=>({status:e.status,reason:e.reason,durationMs:e.durationMs,text:e.outputText||e.text,tools:(e.agentOutput||e.output||[]).filter((o:any)=>o.type==='function_call').map((o:any)=>({name:o.name,arguments:o.arguments}))})),failures:events.filter(e=>e.kind==='meal_turn_failure').map(e=>({reason:e.reason}))}));
}
