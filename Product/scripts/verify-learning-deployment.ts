import {createHash} from 'node:crypto';
import {existsSync,readFileSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {loadEnvironment,privateDirectory,Settings} from '../src/config.ts';
import {databaseClient} from '../src/postgres.ts';
import {agentState} from '../src/agent-state.ts';
import {pendingMessages} from '../src/store.ts';
import type {JournalEvent} from '../src/journal.ts';
loadEnvironment();process.umask(0o077);
const selected=process.argv.find(a=>a.startsWith('--baseline='))?.slice('--baseline='.length)||'learning-first-deployment-baseline.json';
if(!/^[a-z][a-z0-9-]*\.json$/.test(selected))throw Error('invalid_baseline_name');
const file=join(privateDirectory(),selected),client=databaseClient(new Settings(privateDirectory()).databaseUrl());
const hash=(v:unknown)=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
try{
  await client.connect();await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
  const names=(await client.query("SELECT tablename FROM pg_tables WHERE schemaname='public' ORDER BY tablename")).rows.map(r=>String(r.tablename));
  const rows:Record<string,string[]>={};
  for(const name of names){if(!/^[a-z_]+$/.test(name))throw Error('unexpected_table_name');rows[name]=(await client.query(`SELECT to_jsonb(t)::text row FROM ${name} t ORDER BY to_jsonb(t)::text`)).rows.map(r=>hash(r.row));}
  const events=(await client.query('SELECT payload FROM capture_events ORDER BY id')).rows.map(r=>r.payload as JournalEvent);
   const revisions=(await client.query('SELECT household_id,revision FROM coordination_state ORDER BY household_id')).rows;
   const operationalCursors=names.includes('worker_scan_cursors')?(await client.query('SELECT scan_key,cursor_position FROM worker_scan_cursors ORDER BY scan_key')).rows:[];
  await client.query('COMMIT');
  const pending=pendingMessages(events).length,unfinished=revisions.flatMap(r=>agentState(events,r.household_id)?.records||[]).filter(r=>r.kind==='message'&&!events.some(e=>e.kind==='coordination_delivery'&&e.key===r.id)).length;
  if(process.argv.includes('--snapshot')){
    if(existsSync(file))throw Error('baseline_already_exists');
    writeFileSync(file,JSON.stringify({rows,eventCount:events.length,eventHash:hash(events),revisions,operationalCursors},null,2),{mode:0o600,flag:'wx'});
    console.log(JSON.stringify({baselineSaved:true,tables:names.length,captureEvents:events.length,revision:revisions.map(r=>r.revision),pendingInputs:pending,unfinishedMessages:unfinished}));
    if(pending||unfinished)process.exitCode=1;
  }else{
    const baseline=JSON.parse(readFileSync(file,'utf8')),preserved=Object.entries(baseline.rows as Record<string,string[]>).filter(([name])=>!['coordination_state','capture_events','worker_scan_cursors'].includes(name)).every(([name,old])=>old.every(h=>rows[name]?.includes(h)));
    const cursorsMonotonic=baseline.operationalCursors?(baseline.operationalCursors as {scan_key:string;cursor_position:string}[]).every(old=>operationalCursors.some(r=>r.scan_key===old.scan_key&&BigInt(r.cursor_position)>=BigInt(old.cursor_position))):!baseline.rows.worker_scan_cursors?.length;
    const prefix=baseline.eventHash===hash(events.slice(0,baseline.eventCount));
    const settingsMigrations=events.slice(baseline.eventCount).filter(e=>e.kind==='coordination_commit'&&e.configurationMigration);
    const revisionPreserved=baseline.revisions.every((old:any)=>revisions.some(r=>r.household_id===old.household_id&&r.revision===old.revision+settingsMigrations.filter(e=>e.householdId===old.household_id).length));
    const sends=events.slice(baseline.eventCount).filter(e=>e.kind==='coordination_send_attempt'||e.kind==='message_received').length;
    console.log(JSON.stringify({priorRowsPreserved:preserved,operationalCursorsMonotonic:cursorsMonotonic,eventPrefixPreserved:prefix,revisionChangeOnlySettings:revisionPreserved,newSettingsCommits:settingsMigrations.length,
      priorTables:Object.keys(baseline.rows).length,currentTables:names.length,newEvents:events.slice(baseline.eventCount).map(e=>e.kind),newTraffic:sends,pendingInputs:pending,unfinishedMessages:unfinished}));
    if(!preserved||!cursorsMonotonic||!prefix||!revisionPreserved||sends||pending||unfinished)process.exitCode=1;
  }
}catch{console.error('Learning deployment verification failed; inspect private baseline and database.');process.exitCode=1;}
finally{await client.end().catch(()=>{});}
