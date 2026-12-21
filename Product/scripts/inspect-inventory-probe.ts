import { join } from 'node:path';
import { privateDirectory } from '../src/config.ts';
import { readJournal } from '../src/journal.ts';
const name=process.argv[2] || '';if(!/^inventory-probe-\d+$/.test(name))throw new Error('Select a synthetic inventory probe run.');
const events=readJournal(join(privateDirectory(),`${name}.jsonl`));
console.log(JSON.stringify(events.filter(e=>e.kind==='model_result').map((e,index)=>{
  let intent:Record<string,unknown>={};try{intent=JSON.parse(String(e.outputText));}catch{}
  return {index,status:e.status,scope:intent.scope,intent:intent.intent,evidence:intent.evidence,date:intent.date,dateEvidence:intent.dateEvidence,cycleId:intent.cycleId,checkId:intent.checkId,
    complete:intent.complete,ingredientsMode:intent.ingredientsMode,selections:intent.selections,skips:intent.skips,stock:intent.stock,items:intent.items,restocks:intent.restocks,facts:intent.facts,
    validationFailed:events.some(v=>v.kind==='kitchen_validation_failed' && `kitchen:${v.key}:interpret`===e.key)};
})));
