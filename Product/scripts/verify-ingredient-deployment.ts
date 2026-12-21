// Content-free preservation check for the additive ingredient/choice deployment.
import { createHash } from 'node:crypto';
import { existsSync,readFileSync,writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadEnvironment,privateDirectory,Settings } from '../src/config.ts';
import { databaseClient } from '../src/postgres.ts';
loadEnvironment();const file=join(privateDirectory(),'ingredient-deployment-baseline.json');
const client=databaseClient(new Settings(privateDirectory()).databaseUrl());
const tables=['messages','outbound_operations','model_runs','message_artifacts','voice_stages','participants','households','household_memberships','household_rule_versions','kitchen_records','checkin_notifications','message_events','journal_imports'];
const hash=(v:unknown)=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
try {
  await client.connect();await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
  const state:Record<string,{count:number;hash:string}>={};
  for(const table of tables){const rows=(await client.query(`SELECT to_jsonb(t) AS row FROM ${table} t ORDER BY to_jsonb(t)::text`)).rows;state[table]={count:rows.length,hash:hash(rows)};}
  const events=(await client.query('SELECT id,payload FROM capture_events ORDER BY id')).rows;
  const migrations=(await client.query('SELECT version,sha256 FROM schema_migrations ORDER BY version')).rows;
  await client.query('COMMIT');
  if(process.argv.includes('--snapshot')) {
    if(existsSync(file))throw new Error('Baseline already exists; preserve it.');
    writeFileSync(file,JSON.stringify({state,eventsCount:events.length,eventsHash:hash(events),migrations}),{mode:0o600,flag:'wx'});
    console.log(JSON.stringify({baselineSaved:true,tables:tables.length,captureEvents:events.length,counts:Object.fromEntries(Object.entries(state).map(([k,v])=>[k,v.count]))}));
  } else {
    const old=JSON.parse(readFileSync(file,'utf8'));
    const tablesPreserved=JSON.stringify(state)===JSON.stringify(old.state);
    const eventPrefixPreserved=hash(events.slice(0,old.eventsCount))===old.eventsHash;
    const migrationsPreserved=JSON.stringify(migrations.slice(0,old.migrations.length))===JSON.stringify(old.migrations);
    const newEvents=events.slice(old.eventsCount).map(e=>e.payload.kind);
    console.log(JSON.stringify({tablesPreserved,eventPrefixPreserved,migrationsPreserved,migrations:migrations.length,newEvents,counts:Object.fromEntries(Object.entries(state).map(([k,v])=>[k,v.count]))}));
    if(!tablesPreserved || !eventPrefixPreserved || !migrationsPreserved)process.exitCode=1;
  }
}catch {console.error('Deployment preservation check failed; inspect private state.');process.exitCode=1;}
finally{await client.end().catch(()=>{});}
