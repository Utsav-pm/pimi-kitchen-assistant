// Inspect only synthetic coordinator evaluation journals; never a production event export.
import {readJournal} from '../src/journal.ts';
import {basename,dirname} from 'node:path';
for(const file of process.argv.slice(2)){
  if(!basename(dirname(file)).startsWith('coordinator-probe-'))throw new Error('Synthetic probe directory required.');
  const events=readJournal(file);
  if(process.env.PROBE_FAILURES==='1'){
    console.log(JSON.stringify(events.filter(e=>e.kind==='model_result'&&e.status!=='completed').map(e=>({status:e.status,reason:e.reason,http:e.httpStatus,durationMs:e.durationMs,
      providerCode:(e.response as any)?.error?.code,incomplete:(e.response as any)?.incomplete_details?.reason})),null,2));continue;
  }
  console.log(JSON.stringify(events.filter(e=>['coordination_tool_result','coordination_review','coordination_commit','coordination_final_draft'].includes(e.kind)&&(!process.env.PROBE_SOURCE||String(e.sourceKey).endsWith(process.env.PROBE_SOURCE))).map(e=>e.kind==='coordination_tool_result'?
    {kind:'tool',source:e.sourceKey,name:e.tool,ok:(e.result as any)?.ok,error:(e.result as any)?.error}:
    e.kind==='coordination_review'?{kind:'review',source:e.sourceKey,status:e.status,verdict:e.verdict}:
    {kind:e.kind==='coordination_final_draft'?'draft':'commit',source:e.sourceKey,records:((e.records||e.stagedRecords||[]) as any[]).map(r=>({kind:r.kind,status:r.status,goal:r.goal,date:r.date,categories:r.categories,mealIds:r.mealIds,
      itemCount:r.items?.length,ingredientsConfirmed:r.ingredientsConfirmed,text:r.text,recipient:r.recipientRole,instruction:r.instruction,scope:r.scope}))}),null,2));
}
