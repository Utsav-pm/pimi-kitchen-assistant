import { createHash } from 'node:crypto';
import { readFileSync,writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadEnvironment,privateDirectory,Settings } from '../src/config.ts';
import { databaseClient } from '../src/postgres.ts';
process.umask(0o077);loadEnvironment();
const settings=new Settings(privateDirectory()),client=databaseClient(settings.databaseUrl());
const label=process.argv[3] || 'household';if(!/^[a-z][a-z0-9_-]{0,30}$/.test(label))throw new Error('Invalid migration label.');
const path=join(privateDirectory(),`${label}-migration-baseline.json`);
const tables=['participants','messages','outbound_operations','message_events','model_runs','message_artifacts','voice_stages','checkin_notifications',
  ...(label==='inventory'?['households','household_memberships','household_rule_versions','kitchen_records']:[])];
async function data() {
  const result:Record<string,{count:number;sha256:string}>={};
  for (const table of tables) {
    const expression=label==='inventory'?'to_jsonb(t)':"(to_jsonb(t)-'household_id')";
    const rows=await client.query(`SELECT ${expression}::text AS row FROM ${table} t ORDER BY ${expression}::text`);
    const sha256=createHash('sha256').update(rows.rows.map(r=>r.row).join('\n')).digest('hex');result[table]={count:rows.rowCount || 0,sha256};
  }
  return result;
}
try {
  await client.connect();
  const events=(await client.query('SELECT payload::text AS row FROM capture_events ORDER BY id')).rows.map(r=>r.row);
  const hash=(rows:string[])=>createHash('sha256').update(rows.join('\n')).digest('hex');
  if (process.argv[2]==='before') {
    const contents=await data();writeFileSync(path,JSON.stringify({tables:contents,events:events.length,sha256:hash(events)}),{flag:'wx',mode:0o600});
    console.log(JSON.stringify({at:new Date().toISOString(),baselineSaved:true,eventCount:events.length,tables:Object.fromEntries(Object.entries(contents).map(([k,v])=>[k,v.count]))}));
  } else if (process.argv[2]==='after') {
    const baseline=JSON.parse(readFileSync(path,'utf8'));const actual=await data();
    if (JSON.stringify(actual)!==JSON.stringify(baseline.tables) || hash(events.slice(0,baseline.events))!==baseline.sha256) throw new Error('Legacy content changed.');
    const unmatched=(await client.query('SELECT count(*)::int n FROM messages WHERE household_id IS NULL')).rows[0].n;
    const mismatched=(await client.query(`SELECT count(*)::int n FROM messages m JOIN household_memberships h ON h.binding_key=m.participant_binding WHERE m.household_id<>h.household_id`)).rows[0].n;
    if (unmatched || mismatched) throw new Error('Ownership backfill incomplete.');
    console.log(JSON.stringify({at:new Date().toISOString(),legacyContentPreserved:true,preservedEventPrefix:baseline.events,householdBackfillComplete:true}));
  } else throw new Error('Choose before or after.');
} catch {console.error('Household migration verification failed; inspect private evidence.');process.exitCode=1;}
finally {await client.end();}
