// Owner-approved one-time application-data reset. Never deploys a different image.
import assert from 'node:assert/strict';
import {readFileSync,writeFileSync,existsSync} from 'node:fs';
import {homedir} from 'node:os';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {spawn,execFileSync} from 'node:child_process';
import {createServer,connect} from 'node:net';
import {setTimeout as delay} from 'node:timers/promises';
import {initializeApp,applicationDefault,deleteApp} from 'firebase-admin/app';
import {getStorage} from 'firebase-admin/storage';
import pg from 'pg';
import {PostgresStore} from '../src/postgres.ts';
import {commitHouse,defaultRules,initialHousehold} from '../src/households.ts';
import {cutoverSnapshot,assertLiveDestination} from '../src/live-cutover.ts';
import {CloudArchive} from '../src/cloud-archive.ts';

process.umask(0o077);
const mode=process.argv[2];if(!['apply','start'].includes(mode)||!process.argv.includes('--approved'))throw Error('Explicit approved apply/start required');
const root=join(homedir(),'.config/gcloud/pimi-deploy'),load=(name:string)=>JSON.parse(readFileSync(join(root,name),'utf8'));
const plan=load('live-plan.json'),config=load('bootstrap.json'),stage=load('staging-plan.json'),credentials=load('live-secrets.json');
assertLiveDestination(plan.database,plan.restore,plan.id);assert.equal(plan.projectId,config.projectId);assert.equal(plan.projectId,stage.projectId);assert.equal(plan.region,config.region);
const ledgerFile=join(root,'fresh-reset-execution.json');let ledger:any=existsSync(ledgerFile)?load('fresh-reset-execution.json'):{approved:true,startedAt:new Date().toISOString(),recoveryCopiesRetained:true};
const save=()=>writeFileSync(ledgerFile,JSON.stringify(ledger,null,2),{mode:0o600});
const env={...process.env,CLOUDSDK_CONFIG:root,CLOUDSDK_PYTHON:join(root,'python/bin/python'),CLOUDSDK_PYTHON_SITEPACKAGES:'1'};
const cloud=(args:string[])=>{try{return JSON.parse(execFileSync('gcloud',[...args,'--project',config.projectId,'--account',config.account,'--format=json','--quiet'],{env,encoding:'utf8',stdio:['ignore','pipe','pipe'],timeout:240000}));}catch{throw Error('Cloud operation failed; do not assume a state change');}};
const worker=cloud(['run','worker-pools','describe',stage.names.workerPool,'--region',config.region]);assert.equal(worker.metadata?.labels?.run,stage.id);
if(mode==='start'){
  assert.ok(ledger.bootstrapComplete&&ledger.mediaDeletionComplete&&ledger.baselineUpdated,'Finish reset before restarting');
  cloud(['run','worker-pools','update',stage.names.workerPool,'--region',config.region,'--instances','1']);
  ledger.workerStartRequestedAt=new Date().toISOString();save();console.log(JSON.stringify({sameImageWorkerStartRequested:true,processingStillPaused:true}));
}else{
  assert.ok(!ledger.databaseCommitted,'Already committed: inspect ledger instead of rerunning reset');
  const rehearsal='/var/folders/g9/d740tydx031cl1cd3_rdz1t80000gn/T/opencode/pimi-reset-fJq6p2';
  const checked=JSON.parse(readFileSync(join(rehearsal,'result.json'),'utf8'));assert.ok(checked.passed&&checked.coldRestartVerified&&checked.rollbackVerified);
  const sql=readFileSync(join(rehearsal,'reset.sql'),'utf8');assert.equal(createHash('sha256').update(sql).digest('hex'),'8f65c6a10923be918a61951451760e2102108dd36112c047dcb12d608d81261c');
  process.env.GOOGLE_APPLICATION_CREDENTIALS=join(root,'application_default_credentials.json');process.env.GOOGLE_CLOUD_QUOTA_PROJECT=config.projectId;
  const app=initializeApp({projectId:config.projectId,credential:applicationDefault()});
  const archive=new CloudArchive(app,plan.mediaBucket,plan.archiveBucket),bucket=getStorage(app).bucket(plan.mediaBucket);
  const listener=createServer();await new Promise<void>(r=>listener.listen(0,'127.0.0.1',r));const port=(listener.address() as {port:number}).port;await new Promise<void>(r=>listener.close(()=>r()));
  const proxy=spawn(join(root,'bin/cloud-sql-proxy'),['--address=127.0.0.1',`--port=${port}`,'--quiet','--credentials-file',join(root,'application_default_credentials.json'),`${plan.projectId}:${plan.region}:${stage.names.instance}`],{stdio:'ignore'});
  let proxyFailed=false;proxy.on('error',()=>{proxyFailed=true;});
  const connection=`postgresql://${plan.role}:${encodeURIComponent(credentials.app)}@127.0.0.1:${port}/${plan.database}`;
  const client=new pg.Client({connectionString:connection,connectionTimeoutMillis:10000,query_timeout:60000});let store:PostgresStore|undefined;
  try{
    let ready=false;for(let i=0;i<40;i++){ready=await new Promise<boolean>(r=>{const s=connect({host:'127.0.0.1',port});s.setTimeout(500);s.once('connect',()=>{s.destroy();r(true);});s.once('error',()=>r(false));s.once('timeout',()=>{s.destroy();r(false);});});if(ready||proxyFailed)break;await delay(500);}assert.ok(ready&&!proxyFailed,'Proxy unavailable');
    await client.connect();
    const manifest=await archive.getManifest(plan.latestBackup);assert.ok(Date.now()-Date.parse(manifest.createdAt)<3600000,'Fresh verified recovery snapshot required');
    const [files]=await bucket.getFiles({prefix:'media/'}),[bucketMetadata]=await bucket.getMetadata();
    assert.equal(files.length,manifest.media.length,'Media changed after backup');
    const media=[];for(const file of files){const metadata=file.metadata.generation?file.metadata:(await file.getMetadata())[0],saved=manifest.media.find(m=>file.name===`media/${m.storageKey}`);assert.ok(saved&&Number(metadata.size)===saved.sizeBytes&&metadata.generation,'Media backup mismatch');media.push({name:file.name,generation:String(metadata.generation),size:Number(metadata.size)});}
    const before=await cutoverSnapshot(client),tables=Object.keys(before.tables).sort();assert.deepEqual(tables,Object.keys(manifest.tableCounts).sort());
    for(const table of tables)assert.equal(before.tables[table].count,manifest.tableCounts[table],`Data changed after backup: ${table}`);
    assert.equal(before.tables.households.count,1);assert.equal(before.tables.participants.count,2);assert.equal(before.tables.household_memberships.count,2);
    assert.equal(Number((await client.query("SELECT count(*) AS n FROM capture_events WHERE kind='participant_bound'")).rows[0].n),2);
    assert.equal(Number((await client.query("SELECT count(*) AS n FROM capture_events WHERE kind='participant_unbound'")).rows[0].n),0);
    assert.ok(!(await client.query("SELECT 1 FROM capture_events WHERE payload->>'resetTombstone'='true' LIMIT 1")).rowCount,'Reset marker already exists');
    assert.equal((await client.query('SELECT id FROM households')).rows[0].id,initialHousehold);
    assert.equal((await client.query("SELECT payload->'metadata'->'processingPaused' AS paused FROM runtime_settings WHERE id='primary'")).rows[0].paused,true);
    ledger={...ledger,preSnapshot:before,backup:plan.latestBackup,media,softDeletePolicy:bucketMetadata.softDeletePolicy||null,deletedMedia:[]};save();
    writeFileSync(join(root,'fresh-reset-original-live-plan.json'),JSON.stringify(plan,null,2),{mode:0o600,flag:'wx'});
    await client.query('BEGIN');
    assert.equal((await client.query('SELECT pg_try_advisory_xact_lock(1717103,1) AS acquired')).rows[0].acquired,true,'Stop worker before resetting cached state');
    await client.query("SET LOCAL lock_timeout='5s'");await client.query(sql);
    const clear=sql.split('\n')[0].match(/"([a-z_]+)"/g)!.map(s=>s.slice(1,-1));assert.equal(clear.length,28);
    for(const table of clear)assert.equal(Number((await client.query(`SELECT count(*) AS n FROM "${table}"`)).rows[0].n),0);
    assert.equal(Number((await client.query("SELECT count(*) AS n FROM capture_events WHERE kind='message_received' AND (payload ? 'householdId' OR payload ? 'participantBinding' OR payload->'message' ? 'text')")).rows[0].n),0);
    await client.query('COMMIT');ledger.databaseCommitted=new Date().toISOString();save();
    store=await PostgresStore.open(connection);assert.equal(store.pending().length,0);
    await commitHouse(store,undefined,initialHousehold,'fresh-test-reset-bootstrap',[],{},defaultRules);
    assert.equal(store.pending().length,0);await store.close();store=undefined;ledger.bootstrapComplete=new Date().toISOString();save();
    for(const media of ledger.media){await bucket.file(media.name).delete({ifGenerationMatch:media.generation});ledger.deletedMedia.push(media.name);save();}
    assert.equal((await bucket.getFiles({prefix:'media/'}))[0].length,0);ledger.mediaDeletionComplete=new Date().toISOString();save();
    const after=await cutoverSnapshot(client);
    for(const table of ['schema_migrations','household_memberships','runtime_settings','runtime_settings_versions','journal_imports'])assert.deepEqual(after.tables[table],before.tables[table],`Preserved setup changed: ${table}`);
    assert.equal(after.tables.participants.count,2);assert.equal(after.tables.households.count,1);
    assert.equal(after.messages,0);assert.equal(after.tables.meal_outcome_state.count,0);assert.equal(after.tables.learned_memories.count,0);
    plan.source=after;plan.freshTestReset={at:ledger.databaseCommitted,priorBaseline:'fresh-reset-original-live-plan.json',backup:ledger.backup,recoveryCopiesRetained:true};
    writeFileSync(join(root,'live-plan.json'),JSON.stringify(plan,null,2)+'\n',{mode:0o600});
    ledger.postSnapshot=after;ledger.baselineUpdated=new Date().toISOString();save();
    console.log(JSON.stringify({databaseResetCommitted:true,oldMessages:before.messages,messagesRemaining:0,clearedContextTables:28,blankBootstrap:true,activeMediaDeleted:ledger.deletedMedia.length,activeMediaRemaining:0,softDeleteRetentionSeconds:bucketMetadata.softDeletePolicy?.retentionDurationSeconds??null,configurationPreserved:true,recoveryCopiesRetained:true,workerStillStopped:true}));
  }catch(error){await client.query('ROLLBACK').catch(()=>{});ledger.failure={at:new Date().toISOString(),code:(error as {code?:string}).code||'reset_step_failed',message:error instanceof Error?error.message.slice(0,180):'unknown'};save();console.error('Reset step failed; inspect the private execution ledger before continuing.');process.exitCode=1;}
  finally{await store?.close().catch(()=>{});await client.end().catch(()=>{});proxy.kill('SIGTERM');await deleteApp(app);}
}
