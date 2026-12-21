// Read-only application checks plus a private, content-free baseline for this deployment.
import {existsSync,readFileSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {loadEnvironment,privateDirectory} from '../src/config.ts';
import {agentHash} from '../src/agent-state.ts';
import {speechScriptVersion} from '../src/speech-script.ts';
import {recipientReviewPolicy} from '../src/recipient-policy.ts';
import {readReceiptPolicy} from '../src/typing.ts';
import {conversationPolicy} from '../src/coordination-context.ts';
import {threadPolicy} from '../src/coordination-threads.ts';
import {cookCommunicationPolicy} from '../src/cook-communication.ts';
import {partialStockPolicy} from '../src/partial-stock-policy.ts';
loadEnvironment();process.umask(0o077);
const partial=process.argv.includes('--partial-stock');
const quiet=process.argv.includes('--quiet-cook')||partial;
const threads=process.argv.includes('--threads')||quiet;
const handoffOrder=process.argv.includes('--handoff-order')||threads;
const readReceipts=process.argv.includes('--read-receipts')||handoffOrder;
const recipient=process.argv.includes('--recipient')||readReceipts;
const path=join(privateDirectory(),partial?'partial-stock-deployment-message-baseline.json':quiet?'quiet-cook-deployment-message-baseline.json':threads?'threads-deployment-message-baseline.json':handoffOrder?'handoff-order-deployment-baseline.json':readReceipts?'read-receipts-deployment-baseline.json':recipient?'recipient-language-deployment-baseline.json':'speech-typing-deployment-baseline.json');
async function get(path:string){const response=await fetch(`http://127.0.0.1:3181${path}`,{signal:AbortSignal.timeout(10000)});if(!response.ok)throw new Error('Private check unavailable');return response.json() as Promise<any>;}
const state=await get('/coordination/export'),view=await get('/review/export?limit=200');
let offset=view.coverage.nextOffset;
while(offset!==null){const page=await get(`/review/export?limit=200&offset=${offset}&asOf=${encodeURIComponent(view.filters.asOf)}`);
  if(page.household!==view.household||page.coverage.truncatedTables.length)throw new Error('Private review baseline is partial');view.messages.push(...page.messages);offset=page.coverage.nextOffset;}
if(view.coverage.truncatedTables.length||new Set(view.messages.map((m:any)=>m.ref)).size!==view.coverage.matchingMessages)throw new Error('Private review baseline is partial');
const snapshot={at:new Date().toISOString(),revision:state.revision,recordsHash:agentHash(state.records),
  messages:view.messages.map((m:any)=>({ref:m.ref,hash:agentHash({text:m.text,type:m.type,source:m.source,audio:m.attachedAudio})})),counts:state.counts};
if(process.argv[2]==='capture'){
  if(existsSync(path))throw new Error('Baseline already exists; preserve it.');
  writeFileSync(path,JSON.stringify(snapshot),{mode:0o600,flag:'wx'});
  console.log(JSON.stringify({captured:true,revision:snapshot.revision,messages:snapshot.messages.length,counts:snapshot.counts}));
}else if(process.argv[2]==='verify'){
  const before=JSON.parse(readFileSync(path,'utf8'));
  const preserved=before.recordsHash===snapshot.recordsHash&&before.revision===snapshot.revision&&before.messages.every((m:any)=>snapshot.messages.some((n:any)=>m.ref===n.ref&&m.hash===n.hash));
  const policy=state.speechPolicy===speechScriptVersion&&state.typingPolicy==='read-text-while-processing-v1'&&(!recipient||state.recipientReviewPolicy===recipientReviewPolicy)&&(!readReceipts||state.readReceiptPolicy===readReceiptPolicy)&&(!handoffOrder||state.conversationPolicy===conversationPolicy)&&(!threads||state.threadPolicy===threadPolicy)&&(!quiet||state.cookCommunicationPolicy===cookCommunicationPolicy)&&(!partial||state.partialStockPolicy===partialStockPolicy);
  console.log(JSON.stringify({preserved,policy,revision:snapshot.revision,messages:snapshot.messages.length,newMessages:snapshot.messages.length-before.messages.length,speechPolicy:state.speechPolicy,typingPolicy:state.typingPolicy,recipientReviewPolicy:state.recipientReviewPolicy,readReceiptPolicy:state.readReceiptPolicy,threadPolicy:state.threadPolicy,cookCommunicationPolicy:state.cookCommunicationPolicy,partialStockPolicy:state.partialStockPolicy}));
  if(!preserved||!policy)process.exitCode=1;
}else throw new Error('Use capture or verify');
