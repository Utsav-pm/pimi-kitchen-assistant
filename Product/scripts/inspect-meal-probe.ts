import {readFileSync} from 'node:fs';
import {join} from 'node:path';
const root=process.argv[2];if(!root)throw Error('Probe directory required.');
const events=readFileSync(join(root,'events.jsonl'),'utf8').trim().split('\n').map(l=>JSON.parse(l));
for(const e of events){
  if(e.kind==='model_attempt'){const input=e.request.input[0].content;let brief:any;try{brief=JSON.parse(typeof input==='string'?input:input[0].text);}catch{}console.log(JSON.stringify({request:e.key,feedback:brief?.feedback}));}
  if(e.kind==='model_result')console.log(JSON.stringify({result:e.key,text:e.outputText,calls:e.agentOutput?.filter((o:any)=>o.type==='function_call'),inputTokens:e.usage?.inputTokens}));
}
