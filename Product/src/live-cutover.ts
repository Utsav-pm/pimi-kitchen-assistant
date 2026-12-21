import {createHash} from 'node:crypto';
import type pg from 'pg';
import {backupTables} from './backup.ts';

export type CutoverSnapshot={tables:Record<string,{count:number;digest:string}>;maxEventId:number;eventPrefix:string;revision:number;messages:number};
export function assertLiveDestination(database:string,restore:string,run:string){
  if(!/^[a-f0-9]{8}$/.test(run)||database!==`kitchen_live_${run}`||restore!==`kitchen_restore_${run}`)throw Error('Unapproved live database destination.');
}
export async function cutoverSnapshot(client:pg.Client,prefixThrough?:number):Promise<CutoverSnapshot>{
  await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
  try{
    await client.query("SET LOCAL TIME ZONE 'UTC'");
    const tables:CutoverSnapshot['tables']={};
    for(const table of backupTables){
      if(table==='meal_outcome_state'&&!(await client.query('SELECT to_regclass($1) AS name',[table])).rows[0].name){
        if((await client.query("SELECT 1 FROM schema_migrations WHERE version='013_meal_outcome'")).rowCount)throw Error('Meal state projection missing after migration.');
        continue;
      }
      const rows=(await client.query(`SELECT encode(sha256(convert_to(to_jsonb(t)::text,'UTF8')),'hex') AS hash FROM ${table} t ORDER BY hash`)).rows;
      const digest=createHash('sha256');for(const row of rows)digest.update(row.hash).update('\n');tables[table]={count:rows.length,digest:digest.digest('hex')};
    }
    const maxEventId=prefixThrough??Number((await client.query('SELECT coalesce(max(id),0) AS n FROM capture_events')).rows[0].n);
    const prefixRows=(await client.query("SELECT encode(sha256(convert_to(to_jsonb(t)::text,'UTF8')),'hex') AS hash FROM capture_events t WHERE id<=$1 ORDER BY id",[maxEventId])).rows;
    const prefix=createHash('sha256');for(const row of prefixRows)prefix.update(row.hash).update('\n');
    const revision=Number((await client.query('SELECT coalesce(max(revision),0) AS n FROM coordination_state')).rows[0].n);
    await client.query('COMMIT');return {tables,maxEventId,eventPrefix:prefix.digest('hex'),revision,messages:tables.messages.count};
  }catch(error){await client.query('ROLLBACK').catch(()=>{});throw error;}
}
export function verifyCutoverSnapshot(before:CutoverSnapshot,after:CutoverSnapshot,booted=false,verifiedMigrationExtension=false){
  const mutable=booted?new Set(['capture_events','worker_scan_cursors','runtime_settings','runtime_settings_versions']):new Set<string>();
  if(verifiedMigrationExtension)mutable.add('schema_migrations');
  const differences=Object.keys(before.tables).filter(table=>!mutable.has(table)&&JSON.stringify(before.tables[table])!==JSON.stringify(after.tables[table]));
  if(differences.length||before.eventPrefix!==after.eventPrefix||before.revision!==after.revision||before.messages!==after.messages)throw Error('Live data preservation verification failed.');
  return {originalTablesVerified:Object.keys(before.tables).length-mutable.size,eventPrefixPreserved:true,revision:after.revision,messages:after.messages};
}

export function verifyMigrationExtension(before:{version:string;sha256:string}[],after:{version:string;sha256:string}[],allowed:string[]){
  if(before.some(b=>!after.some(a=>a.version===b.version&&a.sha256===b.sha256))||after.some(a=>!before.some(b=>b.version===a.version)&&!allowed.includes(a.version))||after.length!==new Set(after.map(r=>r.version)).size)throw Error('Unexpected schema migration change.');
  return true;
}
