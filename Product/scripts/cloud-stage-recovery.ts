// Synthetic cloud intake/restart/restore acceptance. Private account and resource
// names are read only from the approved staging profile; no live data import.
import assert from 'node:assert/strict';
import {execFileSync,spawn} from 'node:child_process';
import {readFileSync,writeFileSync,existsSync} from 'node:fs';
import {homedir} from 'node:os';
import {join,dirname} from 'node:path';
import {createHmac,randomBytes} from 'node:crypto';
import {createServer,connect} from 'node:net';
import type {AddressInfo} from 'node:net';
import {setTimeout as delay} from 'node:timers/promises';
import {initializeApp,applicationDefault,deleteApp} from 'firebase-admin/app';
import pg from 'pg';
import {CloudArchive} from '../src/cloud-archive.ts';
import {createCloudBackup,verifyCloudBackup} from '../src/cloud-backup.ts';
import {postgresBin} from '../src/local-database.ts';

process.umask(0o077);
const root=join(homedir(),'.config','gcloud','pimi-deploy');
if(existsSync(join(root,'live-plan.json'))&&JSON.parse(readFileSync(join(root,'live-plan.json'),'utf8')).cutoverStarted)throw Error('Synthetic recovery cannot act on the live worker.');
const config=JSON.parse(readFileSync(join(root,'bootstrap.json'),'utf8'));
const plan=JSON.parse(readFileSync(join(root,'staging-plan.json'),'utf8'));
const workerEnv=JSON.parse(readFileSync(join(root,'worker-env.json'),'utf8'));
const secrets=JSON.parse(readFileSync(join(root,'staging-secrets.json'),'utf8'));
if(plan.projectId!==config.projectId||plan.region!==config.region||workerEnv.PIMI_DEPLOYMENT_PURPOSE!=='synthetic'||
  workerEnv.WHATSAPP_PHONE_NUMBER_ID!=='10001'||workerEnv.WHATSAPP_WABA_ID!=='10002'||plan.names.instance!==`pimi-stage-${plan.id}`)throw Error('Approved synthetic staging configuration required.');
const env={...process.env,CLOUDSDK_CONFIG:root,CLOUDSDK_PYTHON:join(root,'python','bin','python'),CLOUDSDK_PYTHON_SITEPACKAGES:'1'};
function gcloud(args:string[]):any {
  try {return JSON.parse(execFileSync('gcloud',[...args,'--project',config.projectId,'--account',config.account,'--format=json','--quiet'],{env,encoding:'utf8',stdio:['ignore','pipe','pipe'],timeout:180000})||'null');}
  catch(error){const failure=error as {stdout?:string;stderr?:string};writeFileSync(join(root,'staging-recovery-command-error.json'),JSON.stringify({stdout:failure.stdout,stderr:failure.stderr}),{mode:0o600});throw Error('Cloud recovery command failed.');}
}
const pool=gcloud(['run','worker-pools','describe',plan.names.workerPool,'--region',config.region]);
if(pool.metadata?.labels?.run!==plan.id)throw Error('Staging worker ownership could not be verified.');
const listener=createServer();await new Promise<void>(resolve=>listener.listen(0,'127.0.0.1',resolve));
const port=(listener.address() as AddressInfo).port;await new Promise<void>(resolve=>listener.close(()=>resolve()));
const proxy=spawn(join(root,'bin','cloud-sql-proxy'),['--address=127.0.0.1',`--port=${port}`,'--quiet','--credentials-file',join(root,'application_default_credentials.json'),
  `${config.projectId}:${config.region}:${plan.names.instance}`],{stdio:'ignore'});
let admin:pg.Client|undefined,reader:pg.Client|undefined,restoreCreated=false,workerStopped=false,step='proxy';
const restore=`kitchen_restore_${randomBytes(12).toString('hex')}`;
process.env.GOOGLE_APPLICATION_CREDENTIALS=join(root,'application_default_credentials.json');process.env.GOOGLE_CLOUD_QUOTA_PROJECT=config.projectId;
const app=initializeApp({projectId:config.projectId,credential:applicationDefault()});
try {
  for(let i=0;i<60;i++) {
    const ready=await new Promise<boolean>(resolve=>{const socket=connect({host:'127.0.0.1',port});socket.setTimeout(500);socket.once('connect',()=>{socket.destroy();resolve(true);});socket.once('error',()=>resolve(false));socket.once('timeout',()=>{socket.destroy();resolve(false);});});
    if(ready)break;if(i===59)throw Error('Cloud SQL proxy did not become ready.');await delay(500);
  }
  const source=`postgresql://kitchen_stage_app:${secrets.app}@127.0.0.1:${port}/kitchen_staging`;
  reader=new pg.Client({connectionString:source,connectionTimeoutMillis:10000});await reader.connect();
  admin=new pg.Client({connectionString:`postgresql://postgres:${secrets.admin}@127.0.0.1:${port}/postgres`,connectionTimeoutMillis:10000});await admin.connect();
  const base=workerEnv.PIMI_PUBLIC_BASE_URL;
  const health=async()=>{const response=await fetch(`${base}/health`,{signal:AbortSignal.timeout(60000)});if(response.status!==200)throw Error('Staging health failed.');return response.json() as Promise<any>;};
  assert.equal((await health()).processingPaused,true);step='signed_intake';
  const id=`synthetic-stage-${plan.id}`,key=`10001:${id}`;
  const body=' '+JSON.stringify({object:'whatsapp_business_account',entry:[{id:'10002',changes:[{field:'messages',value:{metadata:{phone_number_id:'10001'},messages:[
    {id,from:'10000000001',type:'text',timestamp:String(Math.floor(Date.now()/1000)),text:{body:'Synthetic paused staging intake — पिमी'}}]}}]}]})+'\n';
  const signature=`sha256=${createHmac('sha256',secrets.meta).update(body).digest('hex')}`;
  const send=(value:string,signed=true)=>fetch(`${base}/webhook`,{method:'POST',headers:{'Content-Type':'application/json',...(signed?{'x-hub-signature-256':signature}:{})},body:value,signal:AbortSignal.timeout(60000)});
  assert.equal((await send(body)).status,200);assert.equal((await send(body)).status,200);
  assert.equal((await send(body+' ')).status,401);assert.equal((await send(body,false)).status,401);
  const count=async()=>Number((await reader!.query("SELECT count(*)::int n FROM capture_events WHERE kind='message_received' AND event_key=$1",[key])).rows[0].n);
  assert.equal(await count(),1);
  const costly=async()=>Number((await reader!.query("SELECT count(*)::int n FROM capture_events WHERE kind IN ('model_attempt','model_request','voice_stage_attempt','coordination_send_attempt','outgoing_attempt','typing_attempt','read_receipt_attempt')")).rows[0].n);
  assert.equal(await costly(),0);step='archive_restore';
  const archive=new CloudArchive(app,plan.names.mediaBucket,plan.names.archiveBucket),bin=dirname(postgresBin('pg_dump'));
  const manifest=await createCloudBackup(source,bin,archive);assert.ok(manifest.media.length>=2);
  // Cloud SQL's admin cannot SET ROLE to the restricted app role. Own only this
  // disposable database as admin, then grant app schema creation within it.
  await admin.query(`CREATE DATABASE ${restore}`);restoreCreated=true;
  writeFileSync(join(root,'staging-restore-target.json'),JSON.stringify({database:restore,instance:plan.names.instance,removed:false}),{mode:0o600});
  await admin.query(`GRANT CONNECT ON DATABASE ${restore} TO kitchen_stage_app`);
  const restoreAdmin=new pg.Client({connectionString:`postgresql://postgres:${secrets.admin}@127.0.0.1:${port}/${restore}`});
  await restoreAdmin.connect();try {await restoreAdmin.query('GRANT USAGE,CREATE ON SCHEMA public TO kitchen_stage_app');}finally {await restoreAdmin.end();}
  const target=`postgresql://kitchen_stage_app:${secrets.app}@127.0.0.1:${port}/${restore}`;
  const restored=await verifyCloudBackup(`${manifest.database.object}.json`,target,bin,archive);assert.equal(restored.verified,true);
  // Preserve the exact pre-restart event prefix, not just its row count.
  await reader.query("SET TIME ZONE 'UTC'");
  const maximum=Number((await reader.query('SELECT coalesce(max(id),0) id FROM capture_events')).rows[0].id);
  const prefix=async()=> (await reader!.query("SELECT md5(string_agg(encode(sha256(convert_to(to_jsonb(t)::text,'UTF8')),'hex'),'' ORDER BY id)) hash FROM capture_events t WHERE id<=$1",[maximum])).rows[0].hash;
  const before=await prefix();step='worker_restart';
  gcloud(['run','worker-pools','update',plan.names.workerPool,'--region',config.region,'--instances','0']);workerStopped=true;await delay(12000);
  const stoppedLocks=await reader.query("SELECT count(*)::int n FROM pg_locks WHERE locktype='advisory' AND classid=1717103 AND objid=1 AND granted AND database=(SELECT oid FROM pg_database WHERE datname=current_database())");
  assert.equal(stoppedLocks.rows[0].n,0);
  gcloud(['run','worker-pools','update',plan.names.workerPool,'--region',config.region,'--instances','1']);workerStopped=false;
  for(let i=0;i<60;i++){try{if((await health()).processingPaused===true)break;}catch{}if(i===59)throw Error('Restarted worker did not become healthy.');await delay(2000);}
  assert.equal(await prefix(),before);assert.equal(await count(),1);assert.equal(await costly(),0);
  step='restore_cleanup';await admin.query(`DROP DATABASE ${restore} WITH (FORCE)`);restoreCreated=false;
  writeFileSync(join(root,'staging-restore-target.json'),JSON.stringify({database:restore,instance:plan.names.instance,removed:true}),{mode:0o600});
  const result={at:new Date().toISOString(),signedIntakeVerified:true,exactRawSignatureVerified:true,duplicateInputRows:1,processingPaused:true,
    providerAttempts:0,cloudSqlRestoreVerified:true,restoredTables:Object.keys(restored.tableCounts).length,restoredMedia:restored.mediaFiles,
    originalEventPrefixPreserved:true,workerLockReleasedOnStop:true,workerRestartHealthy:true,disposableRestoreRemoved:true};
  writeFileSync(join(root,'staging-recovery-verification.json'),JSON.stringify(result,null,2),{mode:0o600});console.log(JSON.stringify(result,null,2));
} catch(error) {
  const value=error as {code?:string;message?:string};writeFileSync(join(root,'staging-recovery-error.json'),JSON.stringify({step,code:value.code,message:value.message}),{mode:0o600});
  console.error(`Synthetic staging verification failed during ${step}; private diagnostics retained.`);process.exitCode=1;
} finally {
  if(workerStopped){try{gcloud(['run','worker-pools','update',plan.names.workerPool,'--region',config.region,'--instances','1']);}catch{console.error('Staging worker restart remains pending.');}}
  await reader?.end().catch(()=>{});
  if(restoreCreated&&admin)await admin.query(`DROP DATABASE ${restore} WITH (FORCE)`).catch(()=>{console.error('Disposable restore database cleanup remains pending.');process.exitCode=1;});
  await admin?.end().catch(()=>{});proxy.kill('SIGTERM');await deleteApp(app);
}
