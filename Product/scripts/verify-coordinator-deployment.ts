import {createHash} from 'node:crypto';
import {existsSync,readFileSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {loadEnvironment,privateDirectory,Settings} from '../src/config.ts';
import {databaseClient} from '../src/postgres.ts';
import {agentTables} from '../src/agent-state.ts';
import {pendingMessages} from '../src/store.ts';
import type {JournalEvent} from '../src/journal.ts';
loadEnvironment();process.umask(0o077);const quiet=process.argv.includes('--quiet-cook'),threads=process.argv.includes('--threads')||quiet;
const file=join(privateDirectory(),quiet?'quiet-cook-deployment-db-baseline.json':threads?'threads-deployment-db-baseline.json':'coordinator-deployment-baseline.json');const c=databaseClient(new Settings(privateDirectory()).databaseUrl());
const oldTables=['messages','outbound_operations','model_runs','message_artifacts','voice_stages','participants','households','household_memberships','household_rule_versions','kitchen_records','checkin_notifications','message_events','journal_imports',
  ...(threads?['coordination_state','household_instructions','meals','meal_ingredient_sets','meal_ingredient_versions','coordination_tasks','household_needs','coordination_questions','coordination_outbox','coordination_reminders','coordination_reviews']:[]),...(quiet?['coordination_threads']:[])];
const hash=(v:unknown)=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
try{
  await c.connect();await c.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
  const tables:Record<string,{count:number;hash:string}>={};
  for(const name of oldTables){const rows=(await c.query(`SELECT to_jsonb(t) AS row FROM ${name} t ORDER BY to_jsonb(t)::text`)).rows;tables[name]={count:rows.length,hash:hash(rows)};}
  const events=(await c.query('SELECT id,payload FROM capture_events ORDER BY id')).rows;
  const migrations=(await c.query('SELECT version,sha256 FROM schema_migrations ORDER BY version')).rows;
  const newCounts:Record<string,number>={};
  for(const name of ['coordination_state',...Object.values(agentTables),'meal_ingredient_versions','coordination_reviews']){
    if((await c.query('SELECT to_regclass($1) n',[name])).rows[0].n)newCounts[name]=(await c.query(`SELECT count(*)::int n FROM ${name}`)).rows[0].n;
  }
  await c.query('COMMIT');
  const pending=pendingMessages(events.map(r=>r.payload as JournalEvent)).length;
  if(process.argv.includes('--snapshot')){
    if(existsSync(file))throw new Error('baseline_exists');
    writeFileSync(file,JSON.stringify({tables,eventCount:events.length,eventHash:hash(events),migrations}),{mode:0o600,flag:'wx'});
    console.log(JSON.stringify({baselineSaved:true,captureEvents:events.length,legacyCounts:Object.fromEntries(Object.entries(tables).map(([k,v])=>[k,v.count])),pendingInputs:pending}));
  }else{
    const old=JSON.parse(readFileSync(file,'utf8'));const preserved=JSON.stringify(old.tables)===JSON.stringify(tables),prefix=old.eventHash===hash(events.slice(0,old.eventCount));
    const migrationPrefix=JSON.stringify(old.migrations)===JSON.stringify(migrations.slice(0,old.migrations.length));
    console.log(JSON.stringify({legacyTablesPreserved:preserved,eventPrefixPreserved:prefix,priorMigrationHashesPreserved:migrationPrefix,migrations:migrations.length,newCounts,
      newEventKinds:events.slice(old.eventCount).map(r=>r.payload.kind),pendingInputs:pending}));if(!preserved||!prefix||!migrationPrefix)process.exitCode=1;
  }
}catch{console.error('Coordinator preservation check failed; inspect private evidence.');process.exitCode=1;}finally{await c.end().catch(()=>{});}
