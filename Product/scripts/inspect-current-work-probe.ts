// Read only the explicitly selected synthetic probe, never live conversation data or model reasoning.
import {join,resolve,basename} from 'node:path';
import {loadEnvironment,privateDirectory} from '../src/config.ts';
import {readJournal} from '../src/journal.ts';
loadEnvironment();
const folder=process.argv[2]||'',scenario=process.argv[3]||'';
if(!/^current-work-probe-[A-Za-z0-9]+$/.test(basename(folder))||resolve(folder)!==join(privateDirectory(),basename(folder))||!/^[-a-z_]+$/.test(scenario))throw Error('Select an existing synthetic current-work probe only.');
const events=readJournal(join(folder,`${scenario}.jsonl`));
console.log(JSON.stringify(events.flatMap<Record<string,unknown>>(e=>{
  if(e.kind==='coordination_tool_result')return [{kind:e.kind,tool:e.tool,ok:(e.result as any)?.ok,changedKinds:(e.stagedRecords as any[]||[]).map(r=>r.kind)}];
  if(e.kind==='model_result'&&e.status!=='completed')return [{kind:e.kind,status:e.status,reason:e.reason,durationMs:e.durationMs,httpStatus:e.httpStatus,providerCode:e.providerCode}];
  if(['coordination_final_draft','coordination_text_repair'].includes(e.kind))return [{kind:e.kind,drafts:(e.stagedRecords as any[]||[]).filter(r=>r.kind==='message').map(r=>({role:r.recipientRole,text:r.text}))}];
  if(e.kind==='coordination_review'&&e.sourceKey){const v=e.verdict as any;return [{kind:e.kind,status:e.status,repairTarget:v.repairTarget,issues:v.issues.map((i:any)=>({category:i.category,detail:i.detail})),conversationChecks:v.conversationChecks,threadChecks:v.threadChecks,cookChecks:v.cookContactChecks}];}
  return [];
}),null,2));
