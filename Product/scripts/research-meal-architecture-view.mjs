// Private read-only projection of the already captured research snapshot.
import {readFileSync,writeFileSync} from 'node:fs';
import {homedir} from 'node:os';
import {join} from 'node:path';
const root=join(homedir(),'.config/gcloud/pimi-deploy');
const data=JSON.parse(readFileSync(join(root,'meal-architecture-private-evidence.json'),'utf8'));
const rows=[];
for(const [i,m] of data.messages.filter(m=>m.direction==='in').entries()){
  const key=m.id.replace(/^in:/,'');
  const events=data.events.filter(e=>e.payload.sourceKey===key||e.payload.key===key||(e.payload.consumedKeys||[]).includes(key));
  rows.push(`## Episode ${i+1} | ${m.recorded_at} | ${m.participant_role}\nInput: ${m.original_text||'[audio]'}\n`);
  for(const e of events){
    if(e.kind==='coordination_send_attempt')rows.push(`SEND ${e.payload.participantRole}/${e.payload.part}: ${e.payload.text||'[audio]'}`);
    if(e.kind==='coordination_review')rows.push(`REVIEW: ${JSON.stringify(e.payload.verdict)}`);
    if(['coordination_failure','reply_skipped'].includes(e.kind))rows.push(`FAILURE: ${JSON.stringify(e.payload)}`);
    if(e.kind==='coordination_tool_result')rows.push(`TOOL ${e.payload.tool}: ${JSON.stringify(e.payload.result.ok===false?e.payload.result:{ok:e.payload.result.ok})}`);
  }
  if([7,8].includes(i))for(const r of data.runs.filter(r=>r.source_message_id===m.id&&r.purpose==='coordination_agent')){
    rows.push(`MODEL ${r.started_at}: ${r.output_text||''}`);
    for(const output of r.response_payload?.output||[])if(output.type==='function_call')rows.push(`CALL ${output.name}: ${output.arguments}`);
    const req=r.request_payload;
    rows.push(`REQUEST SHAPE: ${JSON.stringify({keys:Object.keys(req||{}),instructionsChars:req?.instructions?.length,inputCount:req?.input?.length,inputChars:req?.input?.map(x=>JSON.stringify(x).length),tools:req?.tools?.length})}`);
  }
}
rows.push('## Saved memory\n'+JSON.stringify(data.memories.map(m=>({topic:m.topic,content:m.content,value:m.value,text:m.text,basis:m.basis,audience:m.audience,status:m.status})),null,2));
rows.push('## Latest memory attempts\n'+JSON.stringify(data.runs.filter(r=>r.started_at>='2026-10-10'&&['memory_consolidation','memory_review'].includes(r.purpose)).map(r=>({at:r.started_at,purpose:r.purpose,output:r.output_text})),null,2));
rows.push('## Memory job outcomes\n'+JSON.stringify(data.events.filter(e=>e.kind==='memory_job_result').map(e=>({at:e.recorded_at,status:e.payload.status,reason:e.payload.reason})),null,2));
rows.push('## Task shape\n'+JSON.stringify(data.tasks.map(t=>({status:t.status,date:t.date,categories:t.categories,waitingOn:t.waitingOn,fields:Object.keys(t),goal:t.goal})),null,2));
writeFileSync(join(root,'meal-architecture-private-review.md'),rows.join('\n\n'),{mode:0o600});
const diagnostics=data.messages.filter(m=>m.direction==='in').map((m,i)=>{
  const key=m.id.replace(/^in:/,''),runs=data.runs.filter(r=>r.source_message_id===m.id),first=runs.find(r=>r.purpose==='coordination_agent');
  let brief={};try{brief=JSON.parse(first.request_payload.input[0].content)}catch{}
  const events=data.events.filter(e=>e.payload.sourceKey===key||e.payload.key===key||(e.payload.consumedKeys||[]).includes(key));
  return {episode:i+1,at:m.recorded_at,initialContextFields:Object.entries(brief).map(([field,value])=>({field,characters:JSON.stringify(value).length})).sort((a,b)=>b.characters-a.characters),
    failure:events.filter(e=>e.kind==='coordination_failure').map(e=>({reason:e.payload.reason,afterMs:new Date(e.recorded_at)-new Date(m.recorded_at)})),
    sends:events.filter(e=>e.kind==='coordination_send_attempt').map(e=>({role:e.payload.participantRole,part:e.payload.part,afterMs:new Date(e.recorded_at)-new Date(m.recorded_at)})),
    cachedInputTokens:runs.every(r=>r.cached_input_tokens!==null&&r.cached_input_tokens!==undefined)?runs.reduce((n,r)=>n+Number(r.cached_input_tokens),0):null,
    inputTokens:runs.reduce((n,r)=>n+Number(r.input_tokens||0),0)};
});
writeFileSync(join(root,'meal-architecture-diagnostics.json'),JSON.stringify(diagnostics,null,2),{mode:0o600});
console.log(JSON.stringify({episodes:diagnostics.length,privateReviewWritten:true,keyEpisodes:diagnostics.filter(d=>d.episode>=7)}));
