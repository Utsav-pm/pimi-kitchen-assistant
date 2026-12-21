// Read-only fresh-test reset inventory. Never prints secrets or raw conversations.
import {readFileSync,writeFileSync} from 'node:fs';
import {homedir} from 'node:os';
import {join} from 'node:path';
import {spawn} from 'node:child_process';
import {createServer,connect} from 'node:net';
import {setTimeout as delay} from 'node:timers/promises';
import pg from 'pg';
import assert from 'node:assert/strict';

process.umask(0o077);
const root=join(homedir(),'.config/gcloud/pimi-deploy');
const load=name=>JSON.parse(readFileSync(join(root,name),'utf8'));
const plan=load('live-plan.json'),stage=load('staging-plan.json'),credentials=load('live-secrets.json');
if(plan.projectId!==stage.projectId||plan.region!==stage.region||plan.database!==`kitchen_live_${plan.id}`)throw Error('Live destination mismatch');
const listener=createServer();await new Promise(r=>listener.listen(0,'127.0.0.1',r));
const port=listener.address().port;await new Promise(r=>listener.close(r));
const proxy=spawn(join(root,'bin/cloud-sql-proxy'),['--address=127.0.0.1',`--port=${port}`,'--quiet','--credentials-file',join(root,'application_default_credentials.json'),`${plan.projectId}:${plan.region}:${stage.names.instance}`],{stdio:'ignore'});
let client,proxyFailed=false;proxy.on('error',()=>{proxyFailed=true;});
const identifier=value=>'"'+value.replaceAll('"','""')+'"';
try{
  let ready=false;
  for(let i=0;i<40;i++){
    ready=await new Promise(r=>{const s=connect({host:'127.0.0.1',port});s.setTimeout(500);s.once('connect',()=>{s.destroy();r(true);});s.once('error',()=>r(false));s.once('timeout',()=>{s.destroy();r(false);});});
    if(ready||proxyFailed||proxy.exitCode!==null)break;await delay(500);
  }
  if(!ready||proxyFailed)throw Error('Private connection unavailable');
  client=new pg.Client({host:'127.0.0.1',port,database:plan.database,user:plan.role,password:credentials.app,connectionTimeoutMillis:10000,query_timeout:20000});
  await client.connect();await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
  await client.query("SET LOCAL statement_timeout='15s'");
  const at=(await client.query('SELECT now() AS at')).rows[0].at;
  const schema=(await client.query("SELECT table_name,column_name,data_type FROM information_schema.columns WHERE table_schema='public' ORDER BY table_name,ordinal_position")).rows;
  const tables=(await client.query("SELECT tablename FROM pg_tables WHERE schemaname='public' ORDER BY tablename")).rows.map(r=>r.tablename);
  const counts={};for(const table of tables)counts[table]=Number((await client.query(`SELECT count(*) AS n FROM ${identifier(table)}`)).rows[0].n);
  const constraints=(await client.query("SELECT conrelid::regclass::text AS table_name,confrelid::regclass::text AS referenced_table,pg_get_constraintdef(oid) AS definition FROM pg_constraint WHERE contype='f' AND connamespace='public'::regnamespace ORDER BY conrelid::regclass::text")).rows;
  const eventKinds=(await client.query('SELECT kind,count(*)::int AS count FROM capture_events GROUP BY kind ORDER BY kind')).rows;
  const households=(await client.query('SELECT household_id,revision,records FROM meal_outcome_state')).rows;
  const legacy=(await client.query('SELECT payload FROM learned_memories')).rows.map(r=>r.payload);
  const settings=(await client.query("SELECT payload->'metadata'->'processingPaused' AS paused FROM runtime_settings WHERE id='primary'")).rows[0];
  let blankContextVerified=false;
  if(process.argv.includes('--expect-blank')){
    for(const table of ['messages','message_artifacts','model_runs','learned_memories','learned_memory_versions','coordination_state','coordination_tasks','coordination_outbox','coordination_threads','household_needs','household_instructions','participant_settings','kitchen_records','meals','memory_jobs'])assert.equal(counts[table],0,`Expected empty ${table}`);
    assert.equal(households.length,1);const records=Object.values(households[0].records);
    assert.equal(records.length,3);assert.equal(records.filter(r=>r.kind==='profile').length,1);assert.equal(records.filter(r=>r.kind==='member').length,2);
    for(const member of records.filter(r=>r.kind==='member')){assert.equal(member.textLanguage,null);assert.equal(member.audioLanguage,null);assert.equal(member.confirmed,false);}
    const profile=records.find(r=>r.kind==='profile');assert.equal(profile.communicationConfirmed,false);assert.equal(profile.timezoneConfirmed,false);assert.equal(profile.householdSize,null);assert.deepEqual(profile.occasions,[]);assert.equal(profile.stockChecker,null);
    const receipts=(await client.query("SELECT event_key,payload FROM capture_events WHERE kind='message_received'")).rows;
    for(const row of receipts){assert.deepEqual(Object.keys(row.payload).sort(),['at','key','kind','message','resetTombstone'].sort());assert.equal(row.payload.resetTombstone,true);assert.deepEqual(row.payload.message,{type:'reset_tombstone'});}
    assert.equal(Number((await client.query("SELECT count(*) AS n FROM capture_events r WHERE r.kind='message_received' AND NOT EXISTS (SELECT 1 FROM capture_events s WHERE s.kind='reply_skipped' AND s.event_key=r.event_key)")).rows[0].n),0);
    blankContextVerified=true;
  }
  const summarize=records=>Object.values(records).reduce((out,r)=>{out[r.kind]=(out[r.kind]||0)+1;return out;},{});
  const privateInventory={at,schema,constraints,counts,eventKinds,households,legacyMemories:legacy};
  const privatePath=join(root,`fresh-reset-private-inventory-${Date.now()}.json`);
  writeFileSync(privatePath,JSON.stringify(privateInventory,null,2),{mode:0o600,flag:'wx'});
  const summary={at,readOnly:true,blankContextVerified,processingPaused:settings?.paused,tableCounts:counts,eventKinds,
    households:households.map(h=>({revision:Number(h.revision),kinds:summarize(h.records),
      dishStatuses:Object.values(h.records).filter(r=>r.kind==='dish').reduce((o,r)=>(o[r.status]=(o[r.status]||0)+1,o),{}),
      completeRecipes:Object.values(h.records).filter(r=>r.kind==='dish'&&r.complete).length,
      memoryStatuses:Object.values(h.records).filter(r=>r.kind==='memory').map(r=>({status:r.status,category:r.category,audience:r.audience})),
      members:Object.values(h.records).filter(r=>r.kind==='member').map(r=>({role:r.role,textLanguage:r.textLanguage,audioLanguage:r.audioLanguage,confirmed:r.confirmed})),
      meals:Object.values(h.records).filter(r=>r.kind==='meal').map(r=>({date:r.date,occasion:r.occasion,headcount:r.headcount,needed:r.needed,readiness:r.readiness,procurement:r.procurement,cooking:r.cooking})),
      profile:Object.values(h.records).filter(r=>r.kind==='profile').map(({timezone,timezoneConfirmed,householdSize,occasions,proactive,stockChecker,checkerByOccasion,quietHours,followupMinutes,maxFollowups,learning,communicationConfirmed})=>({timezone,timezoneConfirmed,householdSize,occasions,proactive,stockChecker,checkerByOccasion,quietHours,followupMinutes,maxFollowups,learning,communicationConfirmed}))})),
    legacyMemoryStatuses:legacy.map(r=>({status:r.status,basis:r.basis,audience:r.audience})),privateInventoryPath:privatePath};
  await client.query('ROLLBACK');console.log(JSON.stringify(summary,null,2));
}catch(e){console.log(JSON.stringify({inspectionFailed:true,code:typeof e.code==='string'?e.code:undefined}));process.exitCode=1;}
finally{if(client)await client.end().catch(()=>{});proxy.kill('SIGTERM');}
