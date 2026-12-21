import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {TestContext} from 'node:test';
import {createHash,randomUUID} from 'node:crypto';
import {Readable} from 'node:stream';
import {dirname} from 'node:path';
import {loadEnvironment,privateDirectory,Settings} from '../src/config.ts';
import {adminClient,databaseRole,postgresBin} from '../src/local-database.ts';
import {databaseClient,migrateDatabase,PostgresStore} from '../src/postgres.ts';
import {createCloudBackup,verifyCloudBackup,cloudBackupIfDue} from '../src/cloud-backup.ts';
import type {BackupArchive,BackupObject,BackupMedia,CloudBackupManifest} from '../src/cloud-backup.ts';

class Archive implements BackupArchive {
  databases=new Map<string,Buffer>();manifests=new Map<string,CloudBackupManifest>();media=new Map<string,Buffer>();omitMedia=false;
  async putDatabase(object:string,input:Readable):Promise<BackupObject> {
    const chunks:Buffer[]=[];for await(const chunk of input)chunks.push(Buffer.from(chunk));const bytes=Buffer.concat(chunks);this.databases.set(object,bytes);
    return {object,generation:'1',sizeBytes:bytes.length,sha256:createHash('sha256').update(bytes).digest('hex')};
  }
  async readDatabase(entry:BackupObject){return Readable.from([Buffer.from(this.databases.get(entry.object)!)]);}
  async archiveMedia():Promise<BackupMedia[]> {return this.omitMedia?[]:[...this.media].map(([storageKey,bytes])=>({storageKey,generation:'1',sizeBytes:bytes.length,sha256:storageKey.split('.')[0]}));}
  async readMedia(entry:BackupMedia){return Buffer.from(this.media.get(entry.storageKey)!);}
  async putManifest(name:string,value:CloudBackupManifest){this.manifests.set(name,structuredClone(value));}
  async getManifest(name:string){const value=this.manifests.get(name);if(!value)throw Error('Missing manifest');return structuredClone(value);}
  async latestManifest(){const value=[...this.manifests.values()].at(-1);return value?structuredClone(value):undefined;}
}
async function fixture(t:TestContext) {
  loadEnvironment();const settings=new Settings(privateDirectory()),admin=adminClient();await admin.connect();
  const source=`kitchen_test_${randomUUID().replaceAll('-','')}`,target=`kitchen_restore_${randomUUID().replaceAll('-','')}`,created:string[]=[];
  let store:PostgresStore|undefined;
  t.after(async()=>{await store?.close();for(const name of created)await admin.query(`DROP DATABASE ${name} WITH (FORCE)`);await admin.end();});
  for(const name of [source,target]){await admin.query(`CREATE DATABASE ${name} OWNER ${databaseRole}`);created.push(name);}
  await admin.query(`ALTER DATABASE ${source} SET timezone TO 'Asia/Kolkata'`);
  await admin.query(`ALTER DATABASE ${target} SET timezone TO 'America/New_York'`);
  const sourceUrl=new URL(settings.databaseUrl());sourceUrl.pathname=`/${source}`;const targetUrl=new URL(settings.databaseUrl());targetUrl.pathname=`/${target}`;
  await migrateDatabase(sourceUrl.toString());store=await PostgresStore.open(sourceUrl.toString());
  const message=await store.append({kind:'message_received',key:'10001:backup-fixture',phoneNumberId:'10001',message:{id:'backup-fixture',from:'10000000001',type:'text',timestamp:'1',text:{body:'Synthetic backup evidence'}}});
  const bytes=Buffer.from('opaque synthetic media bytes'),sha256=createHash('sha256').update(bytes).digest('hex'),storageKey=`${sha256}.source`;
  await store.append({kind:'artifact_saved',key:'fixture-artifact',sourceMessageId:`in:${message.key}`,sourceKey:message.key,artifactKind:'incoming_audio',version:1,
    file:{storageKey,sha256,sizeBytes:bytes.length,mimeType:'audio/wav',durationSeconds:1}});
  const archive=new Archive();archive.media.set(storageKey,bytes);
  return {source:sourceUrl.toString(),target:targetUrl.toString(),store,archive,bin:dirname(postgresBin('pg_dump'))};
}
const options={skip:process.env.KITCHEN_PG_TEST!=='1'};

test('streamed cloud backup restores SQL across timezones and verifies original media; corrupt dump never executes',options,async t=>{
  const f=await fixture(t),manifest=await createCloudBackup(f.source,f.bin,f.archive),name=`${manifest.database.object}.json`;
  assert.equal(Object.keys(manifest.tableCounts).length,36);assert.equal(manifest.media.length,1);
  assert.equal(await cloudBackupIfDue(f.source,f.bin,f.archive),undefined);
  const bytes=Buffer.from(f.archive.databases.get(manifest.database.object)!);f.archive.databases.get(manifest.database.object)![0]^=1;
  await assert.rejects(verifyCloudBackup(name,f.target,f.bin,f.archive),/checksum/);
  const reader=databaseClient(f.target);await reader.connect();
  try {assert.equal((await reader.query("SELECT count(*)::int n FROM pg_tables WHERE schemaname='public'")).rows[0].n,0);}
  finally {await reader.end();}
  f.archive.databases.set(manifest.database.object,bytes);
  const result=await verifyCloudBackup(name,f.target,f.bin,f.archive);assert.equal(result.verified,true);assert.equal(result.mediaFiles,1);
  assert.deepEqual(result.tableCounts,manifest.tableCounts);
  await assert.rejects(verifyCloudBackup(name,f.target,f.bin,f.archive),/not empty/);
  await assert.rejects(verifyCloudBackup(name,'postgres://fixture@127.0.0.1/kitchen_assistant',f.bin,f.archive),/disposable/);
  assert.equal(f.store.events.length,2);
});

test('a missing referenced original prevents manifest commit and corrupted archive media fails verification',options,async t=>{
  const f=await fixture(t);f.archive.omitMedia=true;
  await assert.rejects(createCloudBackup(f.source,f.bin,f.archive),/Referenced media/);assert.equal(f.archive.manifests.size,0);
  f.archive.omitMedia=false;const manifest=await createCloudBackup(f.source,f.bin,f.archive);
  f.archive.media.set(manifest.media[0].storageKey,Buffer.from('corrupt media'));
  await assert.rejects(verifyCloudBackup(`${manifest.database.object}.json`,f.target,f.bin,f.archive),/media checksum/);
});
