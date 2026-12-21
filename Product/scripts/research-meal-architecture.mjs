// Read-only approved architecture inspection. Full traces stay in private storage.
import {readFileSync,writeFileSync} from 'node:fs';
import {homedir} from 'node:os';
import {join} from 'node:path';
import {spawn} from 'node:child_process';
import {createServer,connect} from 'node:net';
import {setTimeout as delay} from 'node:timers/promises';
import pg from 'pg';
const root=join(homedir(),'.config/gcloud/pimi-deploy');
const load=name=>JSON.parse(readFileSync(join(root,name),'utf8'));
const plan=load('live-plan.json'),stage=load('staging-plan.json'),credentials=load('live-secrets.json');
const listener=createServer();await new Promise(r=>listener.listen(0,'127.0.0.1',r));const port=listener.address().port;await new Promise(r=>listener.close(r));
const proxy=spawn(join(root,'bin/cloud-sql-proxy'),['--address=127.0.0.1',`--port=${port}`,'--quiet','--credentials-file',join(root,'application_default_credentials.json'),`${plan.projectId}:${plan.region}:${stage.names.instance}`],{stdio:'ignore'});
let client;
try{
  for(let i=0;i<60;i++){const ready=await new Promise(r=>{const s=connect({host:'127.0.0.1',port});s.once('connect',()=>{s.destroy();r(true)});s.once('error',()=>r(false))});if(ready)break;await delay(500)}
  client=new pg.Client({host:'127.0.0.1',port,database:plan.database,user:plan.role,password:credentials.app,query_timeout:15000});await client.connect();
  await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
  const at=(await client.query('SELECT now() AS at')).rows[0].at;
  const since='2026-10-09T00:00:00Z';
  const schema=(await client.query("SELECT table_name,column_name FROM information_schema.columns WHERE table_schema='public' AND table_name=ANY($1)",[['messages','model_runs','coordination_tasks','learned_memories','coordination_threads']])).rows;
  const messages=(await client.query('SELECT * FROM messages WHERE recorded_at >= $1 ORDER BY recorded_at',[since])).rows;
  const runs=(await client.query('SELECT * FROM model_runs WHERE started_at >= $1 ORDER BY started_at',[since])).rows;
  const kinds=['message_received','coordination_review','coordination_commit','coordination_failure','reply_skipped','thread_supervisor_attempt','thread_supervisor_result','coordination_send_attempt','coordination_send_result','coordination_tool_result','coordination_delivery','memory_job_result'];
  const events=(await client.query('SELECT id,kind,recorded_at,payload FROM capture_events WHERE recorded_at >= $1 AND kind=ANY($2) ORDER BY id',[since,kinds])).rows;
  const tasks=(await client.query('SELECT payload FROM coordination_tasks')).rows.map(r=>r.payload);
  const memories=(await client.query('SELECT payload FROM learned_memories')).rows.map(r=>r.payload);
  const grouped=new Map();for(const run of runs){const key=run.source_message_id;const entry=grouped.get(key)||{calls:[],source:key};entry.calls.push(run);grouped.set(key,entry);}
  const episodes=[];
  for(const [i,m] of messages.filter(m=>m.direction==='in').entries()){
    const calls=grouped.get(m.id)?.calls||[];
    const sourceKey=m.id.startsWith('in:')?m.id.slice(3):m.id;
    const related=events.filter(e=>e.payload.sourceKey===sourceKey||e.payload.key===sourceKey||(e.payload.consumedKeys||[]).includes(sourceKey));
    const attempts=related.filter(e=>e.kind==='coordination_send_attempt');
    const first=attempts[0];
    episodes.push({episode:i+1,at:m.recorded_at,role:m.participant_role,inputType:m.message_type,calls:calls.length,purposes:calls.map(r=>({purpose:r.purpose,status:r.status,durationMs:r.duration_ms,inputTokens:r.input_tokens,outputTokens:r.output_tokens})),modelMs:calls.reduce((n,r)=>n+Number(r.duration_ms||0),0),inputTokens:calls.reduce((n,r)=>n+Number(r.input_tokens||0),0),firstSendAfterMs:first?new Date(first.recorded_at)-new Date(m.recorded_at):null,outboundParts:attempts.length,recipientParts:attempts.map(e=>({role:e.payload.participantRole,part:e.payload.part})),reviewOutcomes:related.filter(e=>e.kind==='coordination_review').map(e=>e.payload.status),toolErrors:related.filter(e=>e.kind==='coordination_tool_result'&&e.payload.result?.ok===false).map(e=>e.payload.result.error),failures:related.filter(e=>['coordination_failure','reply_skipped'].includes(e.kind)).map(e=>e.payload.reason)});
  }
  const summary={at,since,messages:messages.length,modelRuns:runs.length,episodes,taskCount:tasks.length,taskStatuses:tasks.reduce((o,t)=>(o[t.status]=(o[t.status]||0)+1,o),{}),memoryCount:memories.length,memoryKinds:memories.map(m=>({basis:m.basis,scope:m.scope,audience:m.audience,status:m.status})),supervisorAttempts:events.filter(e=>e.kind==='thread_supervisor_attempt').length};
  writeFileSync(join(root,'meal-architecture-private-evidence.json'),JSON.stringify({schema,messages,runs,events,tasks,memories},null,2),{mode:0o600});
  writeFileSync(join(root,'meal-architecture-summary.json'),JSON.stringify(summary,null,2),{mode:0o600});
  console.log(JSON.stringify(summary));
  await client.query('ROLLBACK');
}catch(e){console.log(JSON.stringify({inspectionFailed:true,code:typeof e.code==='string'?e.code:undefined}));process.exitCode=1}
finally{if(client)await client.end();proxy.kill('SIGTERM')}
