import { loadEnvironment,privateDirectory,Settings } from '../src/config.ts';
import { databaseClient,readDatabaseEvents } from '../src/postgres.ts';
import { household } from '../src/households.ts';
import type { Notice, Cycle, StockCheck, Shopping } from '../src/households.ts';
import { validateSpeechScript } from '../src/speech-script.ts';
loadEnvironment();const settings=new Settings(privateDirectory()),events=await readDatabaseEvents(settings.databaseUrl()),h=household(events);
const client=databaseClient(settings.databaseUrl());
try {
  await client.connect();
  const tables=['messages','outbound_operations','model_runs','message_artifacts','kitchen_records'];
  const counts:Record<string,number>={};for(const t of tables)counts[t]=(await client.query(`SELECT count(*)::int n FROM ${t}`)).rows[0].n;
  const cycles=h?.records.filter((r):r is Cycle=>r.kind==='cycle') || [];
  const notices=h?.records.filter((r):r is Notice=>r.kind==='notice') || [];
  const checks=h?.records.filter((r):r is StockCheck=>r.kind==='check') || [];
  const shopping=h?.records.filter((r):r is Shopping=>r.kind==='shopping') || [];
  const speechRuns=(await client.query("SELECT source_message_id,request_payload,output_text,status FROM model_runs WHERE purpose='devanagari_speech' ORDER BY started_at")).rows;
  let verifiedScripts=0,matchingWritten=0;
  for(const run of speechRuns.filter(r=>r.status==='completed')) {
    const written=run.request_payload.input[0].content;
    try {validateSpeechScript(written,run.output_text);verifiedScripts++;}catch{continue;}
    const outputs=await client.query('SELECT m.original_text FROM messages m JOIN outbound_operations o ON o.message_id=m.id WHERE o.source_message_id=$1',[run.source_message_id]);
    if(outputs.rows.some(r=>r.original_text===written))matchingWritten++;
  }
  console.log(JSON.stringify({at:new Date().toISOString(),counts,revision:h?.revision,enabledMeals:h?.records.filter(r=>r.kind==='meal' && r.status==='enabled').length,
    cycles:cycles.map(c=>({date:c.date,categories:c.categories,state:c.status,selectedCount:Object.keys(c.selected).length,itemCount:c.items.length,prepared:c.prepared,handoffCount:c.handoffCount || 0})),
    speechConversion:{runs:speechRuns.length,verifiedScripts,matchingWrittenCopies:matchingWritten},
    stockChecks:checks.map(c=>{const attempt=events.find(e=>e.kind==='kitchen_send_attempt' && e.key===`${c.summaryNoticeId}:text`);return {state:c.status,durationSeconds:c.durationSeconds,baselineMode:c.baselineMode || 'unconfirmed',startedAt:c.startedAt,deadline:c.deadline,acceptedInputs:c.acceptedKeys?.length,reason:c.reason,
      summaryAttemptedAt:attempt?.at,notBeforeDeadline:attempt && c.deadline?Date.parse(attempt.at)>=Date.parse(c.deadline):undefined};}),
    shoppingSnapshots:shopping.map(s=>({itemCount:s.items.length,available:s.items.filter(i=>i.state==='available').length,unconfirmed:s.items.filter(i=>i.state==='unconfirmed').length,
      uncertain:s.items.filter(i=>i.state==='uncertain').length,essentialCount:s.restockVersions.length,unreadInputs:s.unreadSources.length})),
    recentScope:events.filter(e=>e.kind==='kitchen_commit' && e.sourceKey).slice(-8).map(e=>({scope:e.scope,intent:e.intent,policyVersion:e.policyVersion})),
    handoffs:notices.slice(-6).map(n=>({recipientRole:n.recipientRole,voice:n.voice,outcome:events.find(e=>e.kind==='kitchen_notice_complete' && e.key===n.id)?.status || 'pending',
      parts:['text','audio'].filter(p=>p==='text'||n.voice).map(part=>{const result=events.find(e=>e.kind==='kitchen_send_result' && e.key===`${n.id}:${part}`);return {part,outcome:result?.status || 'not_sent',
        delivery:result?.messageId?events.filter(e=>e.kind==='message_status' && (e.status as {id:string}).id===result.messageId).map(e=>(e.status as {status:string}).status):[]};})}))}));
} finally {await client.end();}
