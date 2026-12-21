import {createHash,randomBytes} from 'node:crypto';
import {spawn} from 'node:child_process';
import {join,isAbsolute} from 'node:path';
import type {Readable} from 'node:stream';
import {pipeline} from 'node:stream/promises';
import pg from 'pg';
import {backupTables} from './backup.ts';
import {maxMediaBytes} from './media.ts';

export type BackupObject={object:string;generation:string;sha256:string;sizeBytes:number};
export type BackupMedia={storageKey:string;generation:string;sha256:string;sizeBytes:number};
export type CloudBackupManifest={version:2;fingerprint:'row-sha256-utc-v1';createdAt:string;database:BackupObject;
  tableCounts:Record<string,number>;contentSha256:string;media:BackupMedia[]};
export interface BackupArchive {
  putDatabase(object:string,input:Readable):Promise<BackupObject>;
  readDatabase(object:BackupObject):Promise<Readable>;
  archiveMedia():Promise<BackupMedia[]>;
  readMedia(entry:BackupMedia):Promise<Buffer>;
  putManifest(name:string,manifest:CloudBackupManifest):Promise<void>;
  getManifest(name:string):Promise<CloudBackupManifest>;
  latestManifest():Promise<CloudBackupManifest|undefined>;
}
const hashPattern=/^[a-f0-9]{64}$/;
export const backupObjectPattern=/^backups\/kitchen-[0-9TZ-]+-[a-f0-9]{12}\.dump$/;
export function validateCloudManifest(value:CloudBackupManifest):void {
  if(value?.version!==2||value.fingerprint!=='row-sha256-utc-v1'||!Number.isFinite(Date.parse(value.createdAt))||
    !value.database||!backupObjectPattern.test(value.database.object)||!/^\d+$/.test(value.database.generation)||
    !hashPattern.test(value.database.sha256)||!Number.isSafeInteger(value.database.sizeBytes)||value.database.sizeBytes<1||
    !hashPattern.test(value.contentSha256)||!value.tableCounts||!Array.isArray(value.media))throw Error('Invalid cloud backup manifest.');
  if(!Object.keys(value.tableCounts).length||Object.entries(value.tableCounts).some(([table,count])=>!backupTables.includes(table)||!Number.isSafeInteger(count)||count<0))throw Error('Unrecognized backup tables.');
  const keys=new Set<string>();
  for(const entry of value.media) {
    if(!/^[a-f0-9]{64}\.(source|mp3|ogg)$/.test(entry.storageKey)||!hashPattern.test(entry.sha256)||!entry.storageKey.startsWith(`${entry.sha256}.`)||
      !/^\d+$/.test(entry.generation)||!Number.isSafeInteger(entry.sizeBytes)||entry.sizeBytes<1||entry.sizeBytes>maxMediaBytes||keys.has(entry.storageKey))throw Error('Invalid backup media reference.');
    keys.add(entry.storageKey);
  }
}
export function backupTarget(connection:string):{url:URL;environment:NodeJS.ProcessEnv} {
  const url=new URL(connection),database=decodeURIComponent(url.pathname.slice(1)),user=decodeURIComponent(url.username);
  if(!['postgres:','postgresql:'].includes(url.protocol)||url.hostname!=='127.0.0.1'||url.search||url.hash||
    !/^[a-zA-Z_][a-zA-Z0-9_]{0,62}$/.test(database)||!/^[a-zA-Z_][a-zA-Z0-9_]{0,62}$/.test(user))throw Error('An explicitly configured loopback database/proxy target is required.');
  return {url,environment:{...process.env,PGHOST:'127.0.0.1',PGPORT:url.port||'5432',PGDATABASE:database,PGUSER:user,
    PGPASSWORD:decodeURIComponent(url.password),PGSSLMODE:'disable',PGCONNECT_TIMEOUT:'5',PGOPTIONS:'-c statement_timeout=600000 -c lock_timeout=5000'}};
}
function clientFor(connection:string):pg.Client {
  backupTarget(connection);
  return new pg.Client({connectionString:connection,ssl:false,connectionTimeoutMillis:5000,query_timeout:600000,
    application_name:'pimi-cloud-backup',options:'-c statement_timeout=600000 -c lock_timeout=5000'});
}
// Each row is hashed in SQL, then only the fixed-size hashes are sorted/read.
// This avoids loading/sorting all historical prompt JSON in the worker heap.
async function snapshot(client:pg.Client,selected:readonly string[]=backupTables) {
  const tableCounts:Record<string,number>={},hash=createHash('sha256');
  await client.query("SET LOCAL TIME ZONE 'UTC'");
  for(const table of selected) {
    if(!backupTables.includes(table))throw Error('Unrecognized backup table.');
    const exists=(await client.query('SELECT to_regclass($1) AS name',[table])).rows[0].name;
    if(!exists&&table==='meal_outcome_state'&&selected===backupTables&&!(await client.query("SELECT 1 FROM schema_migrations WHERE version='013_meal_outcome'")).rowCount)continue;
    if(!exists)throw Error('Required backup table is missing.');
    await client.query(`DECLARE pimi_backup_rows NO SCROLL CURSOR FOR SELECT encode(sha256(convert_to(to_jsonb(t)::text,'UTF8')),'hex') AS row_hash FROM ${table} t ORDER BY row_hash`);
    let count=0;hash.update(table);
    while(true) {
      const rows=(await client.query('FETCH FORWARD 200 FROM pimi_backup_rows')).rows;
      for(const row of rows){if(!hashPattern.test(row.row_hash))throw Error('Invalid backup row hash.');hash.update(row.row_hash).update('\n');count++;}
      if(rows.length<200)break;
    }
    await client.query('CLOSE pimi_backup_rows');tableCounts[table]=count;
  }
  return {tableCounts,contentSha256:hash.digest('hex')};
}
function tool(name:'pg_dump'|'pg_restore',args:string[],connection:string,binDirectory:string) {
  if(!isAbsolute(binDirectory))throw Error('An explicit PostgreSQL tool directory is required.');
  const child=spawn(join(binDirectory,name),args,{env:backupTarget(connection).environment,stdio:['pipe','pipe','ignore']});
  const timeout=setTimeout(()=>{child.stdout.destroy(Error('Backup tool timed out.'));child.stdin.destroy();child.kill('SIGKILL');},900000);
  const done=new Promise<void>((resolve,reject)=>{child.once('error',()=>reject(Error(`${name}_unavailable`)));child.once('close',code=>code===0?resolve():reject(Error(`${name}_failed`)));}).finally(()=>clearTimeout(timeout));
  return {child,done};
}
async function verifyDatabaseObject(archive:BackupArchive,entry:BackupObject) {
  const input=await archive.readDatabase(entry),hash=createHash('sha256');let size=0;
  try {for await(const chunk of input){size+=chunk.length;if(size>entry.sizeBytes)throw Error('Backup size mismatch.');hash.update(chunk);}}
  finally {input.destroy();}
  if(size!==entry.sizeBytes||hash.digest('hex')!==entry.sha256)throw Error('Backup checksum mismatch.');
}
export async function createCloudBackup(connection:string,binDirectory:string,archive:BackupArchive):Promise<CloudBackupManifest> {
  const client=clientFor(connection),createdAt=new Date().toISOString();
  const object=`backups/kitchen-${createdAt.replace(/[:.]/g,'-')}-${randomBytes(6).toString('hex')}.dump`;
  try {
    await client.connect();await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const snapshotId=(await client.query('SELECT pg_export_snapshot() AS id')).rows[0].id;
    const contents=await snapshot(client);
    const required=(await client.query(`SELECT storage_key,sha256,size_bytes FROM message_artifacts WHERE storage_key IS NOT NULL
      UNION ALL SELECT payload->'result'->>'storageKey',payload->'result'->>'sha256',(payload->'result'->>'sizeBytes')::bigint
        FROM capture_events WHERE kind='voice_stage_result' AND payload->'result' ? 'storageKey'
      UNION ALL SELECT payload->'result'->'file'->>'storageKey',payload->'result'->'file'->>'sha256',(payload->'result'->'file'->>'sizeBytes')::bigint
        FROM capture_events WHERE kind='voice_stage_result' AND payload->'result'->'file' ? 'storageKey'`)).rows;
    const dump=tool('pg_dump',['--format=custom','--compress=1','--no-owner','--no-acl','--no-comments',`--snapshot=${snapshotId}`],connection,binDirectory);
    dump.child.stdin.end();
    const upload=archive.putDatabase(object,dump.child.stdout);
    let database:BackupObject;
    try {[database]=await Promise.all([upload,dump.done]);}
    catch(error){dump.child.stdout.destroy();dump.child.kill('SIGTERM');await Promise.allSettled([upload,dump.done]);throw error;}
    await client.query('COMMIT');
    const media=await archive.archiveMedia(),byKey=new Map(media.map(entry=>[entry.storageKey,entry]));
    if(required.some(row=>{const file=byKey.get(row.storage_key);return !file||file.sha256!==row.sha256||file.sizeBytes!==Number(row.size_bytes);}))throw Error('Referenced media is missing from cloud backup.');
    const manifest:CloudBackupManifest={version:2,fingerprint:'row-sha256-utc-v1',createdAt,database,...contents,media};
    validateCloudManifest(manifest);
    await archive.putManifest(`${object}.json`,manifest);return manifest;
  } finally {await client.end().catch(()=>{});}
}
export async function cloudBackupIfDue(connection:string,binDirectory:string,archive:BackupArchive):Promise<CloudBackupManifest|undefined> {
  const latest=await archive.latestManifest();
  if(latest){validateCloudManifest(latest);const age=Date.now()-Date.parse(latest.createdAt);if(age>=0&&age<86400000)return;}
  return createCloudBackup(connection,binDirectory,archive);
}
// Restores only an explicitly supplied, empty disposable database. Never drops
// a database or touches the running application's database/media directories.
export async function verifyCloudBackup(name:string,target:string,binDirectory:string,archive:BackupArchive):Promise<{verified:true;tableCounts:Record<string,number>;mediaFiles:number}> {
  const parsed=backupTarget(target).url;
  if(!/^kitchen_restore_[a-f0-9_]+$/.test(parsed.pathname.slice(1)))throw Error('Cloud restore requires a disposable restore database.');
  if(!name.endsWith('.json')||!backupObjectPattern.test(name.slice(0,-5)))throw Error('Invalid cloud backup name.');
  const manifest=await archive.getManifest(name);validateCloudManifest(manifest);
  if(name!==`${manifest.database.object}.json`)throw Error('Backup name mismatch.');
  const client=clientFor(target);
  try {
    await client.connect();
    if((await client.query("SELECT 1 FROM pg_tables WHERE schemaname='public' LIMIT 1")).rowCount)throw Error('Restore target is not empty.');
    // Validate the immutable generation completely BEFORE executing its SQL.
    await verifyDatabaseObject(archive,manifest.database);
    const input=await archive.readDatabase(manifest.database);
    const restore=tool('pg_restore',['--no-owner','--no-acl','--exit-on-error','--single-transaction','--dbname',decodeURIComponent(parsed.pathname.slice(1))],target,binDirectory);
    restore.child.stdout.resume();
    const transfer=pipeline(input,restore.child.stdin);
    try {await Promise.all([transfer,restore.done]);}
    catch(error){input.destroy();restore.child.kill('SIGTERM');await Promise.allSettled([transfer,restore.done]);throw error;}
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const actual=await snapshot(client,Object.keys(manifest.tableCounts));await client.query('COMMIT');
    if(JSON.stringify(actual.tableCounts)!==JSON.stringify(manifest.tableCounts)||actual.contentSha256!==manifest.contentSha256)throw Error('Restored database differs from the backup.');
    for(const entry of manifest.media) {
      const bytes=await archive.readMedia(entry);
      if(bytes.length!==entry.sizeBytes||createHash('sha256').update(bytes).digest('hex')!==entry.sha256)throw Error('Archived media checksum mismatch.');
    }
    return {verified:true,tableCounts:actual.tableCounts,mediaFiles:manifest.media.length};
  } finally {await client.end().catch(()=>{});}
}
