// Owner-approved, guarded real-data cutover. Private inventories/secrets never go to routine output.
import {execFileSync,spawn} from 'node:child_process';
import {readFileSync,writeFileSync,existsSync,readdirSync} from 'node:fs';
import {homedir} from 'node:os';
import {join,dirname} from 'node:path';
import {randomBytes,createHash} from 'node:crypto';
import {createServer,connect} from 'node:net';
import type {AddressInfo} from 'node:net';
import {setTimeout as delay} from 'node:timers/promises';
import {initializeApp,applicationDefault,deleteApp} from 'firebase-admin/app';
import {getStorage} from 'firebase-admin/storage';
import pg from 'pg';
import {loadEnvironment,privateDirectory,Settings} from '../src/config.ts';
import {CloudSecrets} from '../src/cloud-secrets.ts';
import {CloudSettings,secretFields} from '../src/cloud-settings.ts';
import {CloudMedia} from '../src/cloud-media.ts';
import {mediaDirectory,probeAudio} from '../src/media.ts';
import {CloudArchive} from '../src/cloud-archive.ts';
import {createCloudBackup,verifyCloudBackup} from '../src/cloud-backup.ts';
import {postgresBin} from '../src/local-database.ts';
import {assertLiveDestination,cutoverSnapshot,verifyCutoverSnapshot,verifyMigrationExtension} from '../src/live-cutover.ts';
import {migrateDatabase,PostgresStore} from '../src/postgres.ts';
import {ParticipantRoles} from '../src/participants.ts';
import {applyOwnerMaintenance} from '../src/owner-maintenance.ts';
import {mealHouseholds} from '../src/meal-policy.ts';
import {pendingMessages} from '../src/store.ts';
import {verifyTimezoneUpgrade} from './verify-timezone-upgrade.ts';
import {tokenFingerprint,tokenCheckView,isTokenCheck} from '../src/whatsapp-token.ts';
import {senderFromEnvironment,senderTarget,senderPreflight,sameSender,switchedEnvironment,verifyWorkerSender} from './sender-switch.ts';
import type {SenderSwitchRecord} from './sender-switch.ts';
import {validSender} from './sender-switch.ts';
import {copyFromArgs,copyLayout,jioSiteId,copyLabel} from './pimi-copies.ts';
import * as ledgerLogic from './release-ledger.ts';
import type {Ledger} from './release-ledger.ts';
import {committedRuntime,createLocalTag,onGitHubMain,gitUser} from './git-release.ts';
import {bootstrapFreshHousehold,validFreshInput} from './fresh-household.ts';
import {createInternalCertificates} from './internal-certificates.ts';
import {mkdirSync} from 'node:fs';

process.umask(0o077);loadEnvironment();
const mode=process.argv[2],approved=process.argv.includes('--approved');
if(!['prepare','repair-config','publish','publish-upgrade','upgrade','verify-upgrade','maintain-owner','transfer','deploy','stop-worker','verify','verify-runtime','token-status','callback','repair-callback','backup','cloud-backup','verify-backup','smoke','smoke-result','phone-check','finalize','status','sender-check','switch-sender','create-fresh','hosting','mark-active','test-result','github-check','releases','release-baseline','publish-rollback','abandon-version'].includes(mode||''))throw Error('Choose an explicit live-cutover operation.');
if(!['verify','verify-runtime','token-status','smoke-result','phone-check','status','sender-check','releases'].includes(mode!)&&!approved)throw Error('Explicit --approved is required for live changes.');
const root=join(homedir(),'.config','gcloud','pimi-deploy'),config=JSON.parse(readFileSync(join(root,'bootstrap.json'),'utf8'));
const stage=JSON.parse(readFileSync(join(root,'staging-plan.json'),'utf8'));
// Two copies (owner rule, 5 November 2026): every command names its copy explicitly.
const copyName=copyFromArgs(process.argv),copy=copyLayout(copyName,root,{workerPool:stage.names.workerPool,gateway:stage.names.gateway}),file=copy.planFile;
if(copyName==='jio')mkdirSync(join(root,'copies','jio','evidence'),{recursive:true,mode:0o700});
const ev=(name:string)=>copyName==='test'?join(root,name):join(root,copy.evidencePrefix,name);
const testOnly=['repair-config','transfer','smoke','smoke-result','finalize','release-baseline','test-result','github-check','abandon-version'],jioOnly=['create-fresh','hosting','mark-active'];
if(copyName==='jio'&&testOnly.includes(mode!))throw Error(`${mode} is only for the Test copy.`);
if(copyName==='test'&&jioOnly.includes(mode!))throw Error(`${mode} is only for the Jio copy.`);
if(stage.projectId!==config.projectId||stage.region!==config.region||stage.estimatedMonthly>75||!stage.tlsVersions)throw Error('Approved cloud identity, cost and TLS pins required.');
const env={...process.env,CLOUDSDK_CONFIG:root,CLOUDSDK_PYTHON:join(root,'python','bin','python'),CLOUDSDK_PYTHON_SITEPACKAGES:'1',DOCKER_CONFIG:join(homedir(),'.colima','pimi-tools','docker')};
const save=()=>writeFileSync(file,JSON.stringify(plan,null,2)+'\n',{mode:0o600});
let plan:any=existsSync(file)?JSON.parse(readFileSync(file,'utf8')):undefined;
const jioMonthly=Math.ceil(Number(stage.quote?.worker||0)+Number(stage.quote?.gateway||0));
if(!plan&&copyName==='jio'&&mode==='prepare'){
  // Spending: the owner-approved total (recorded privately in bootstrap.json at Deploy approval) must cover both copies.
  if(!(Number(config.approvedMonthlyTotal)>=stage.estimatedMonthly+jioMonthly))throw Error(`Owner-approved monthly total of at least ${Math.ceil(stage.estimatedMonthly+jioMonthly)} USD is required for the Jio copy.`);
  const sender={phoneNumberId:process.argv[process.argv.indexOf('--phone-number-id')+1],wabaId:process.argv[process.argv.indexOf('--waba-id')+1]};
  if(!process.argv.includes('--phone-number-id')||!process.argv.includes('--waba-id')||!validSender(sender))throw Error('Exact Jio --phone-number-id and --waba-id are required.');
  const id=randomBytes(4).toString('hex');
  plan={id,copy:'jio',projectId:config.projectId,region:config.region,origin:`https://${jioSiteId(id)}.web.app`,siteId:jioSiteId(id),estimatedMonthly:jioMonthly,sender,
    database:`kitchen_live_${id}`,restore:`kitchen_restore_${id}`,role:`kitchen_live_${id}`,secretPrefix:`pimi-live-${id}`,mediaBucket:`${config.projectId}-live-media-${id}`,archiveBucket:`${config.projectId}-live-archive-${id}`,created:{},secretVersions:{},secretHashes:{},phase:'preparing',cutoverStarted:false};save();
}
if(!plan){if(mode!=='prepare'||copyName!=='test')throw Error(`Prepare the ${copyLabel(copyName)} copy first.`);const id=randomBytes(4).toString('hex');plan={id,projectId:config.projectId,region:config.region,origin:`https://${config.projectId}.web.app`,estimatedMonthly:stage.estimatedMonthly,
  database:`kitchen_live_${id}`,restore:`kitchen_restore_${id}`,role:`kitchen_live_${id}`,secretPrefix:`pimi-live-${id}`,mediaBucket:`${config.projectId}-live-media-${id}`,archiveBucket:`${config.projectId}-live-archive-${id}`,created:{},secretVersions:{},secretHashes:{},phase:'preparing',cutoverStarted:false};save();}
if(plan.projectId!==config.projectId||plan.region!==config.region||plan.estimatedMonthly>75)throw Error('Live plan identity or budget differs.');
if(copyName==='jio'&&(plan.copy!=='jio'||plan.estimatedMonthly>jioMonthly||plan.siteId!==jioSiteId(plan.id)))throw Error('Jio plan identity or budget differs.');
const copyRun=()=>copyName==='test'?stage.id:plan.id;
const tlsRef=(role:'worker'|'gateway')=>copyName==='test'?`${stage.names.prefix}-${role}-tls:${stage.tlsVersions[role]}`:`${plan.secretPrefix}-${role}-tls:${plan.tlsVersions?.[role]}`;
const testPlan=()=>copyName==='test'?plan:JSON.parse(readFileSync(join(root,'live-plan.json'),'utf8'));
assertLiveDestination(plan.database,plan.restore,plan.id);
const local=new Settings(privateDirectory()),worker=`${stage.names.workerSa}@${config.projectId}.iam.gserviceaccount.com`,gateway=`${stage.names.gatewaySa}@${config.projectId}.iam.gserviceaccount.com`;
function run(command:string,args:string[],timeout=600000):string{
  try{return execFileSync(command,args,{env,encoding:'utf8',stdio:['ignore','pipe','pipe'],timeout}).trim();}
  catch(error){const e=error as any;writeFileSync(ev(`live-${mode}-command-error.json`),JSON.stringify({command,args:args.slice(0,3),status:e.status,stdout:e.stdout,stderr:e.stderr}),{mode:0o600});throw Error('Live command failed; private diagnostic retained.');}
}
function gcloud(args:string[]){const result=run('gcloud',[...args,'--project',config.projectId,'--account',config.account,'--format=json','--quiet']);return result?JSON.parse(result):undefined;}
const docker=(args:string[])=>run(process.execPath,['scripts/container-runtime.ts','docker',...args]);
async function portOpen(port:number){return new Promise<boolean>(resolve=>{const socket=connect({host:'127.0.0.1',port});socket.setTimeout(700);socket.once('connect',()=>{socket.destroy();resolve(true);});socket.once('error',()=>resolve(false));socket.once('timeout',()=>{socket.destroy();resolve(false);});});}
async function localStopped(){if(await portOpen(3180)||await portOpen(3181))throw Error('Stop the original local application before this cutover operation.');}
async function cloudProxy(){
  const listener=createServer();await new Promise<void>(resolve=>listener.listen(0,'127.0.0.1',resolve));const port=(listener.address() as AddressInfo).port;await new Promise<void>(resolve=>listener.close(()=>resolve()));
  let diagnostic='';const proxy=spawn(join(root,'bin','cloud-sql-proxy'),['--address=127.0.0.1',`--port=${port}`,'--quiet','--credentials-file',join(root,'application_default_credentials.json'),`${config.projectId}:${config.region}:${stage.names.instance}`],{stdio:['ignore','ignore','pipe']});
  proxy.stderr.on('data',chunk=>{if(diagnostic.length<16384)diagnostic+=chunk.toString();});proxy.on('error',error=>{diagnostic+=String((error as any).code||'proxy_start_failed');});
  const stop=()=>{proxy.kill('SIGTERM');writeFileSync(ev(`live-${mode}-proxy-status.json`),JSON.stringify({at:new Date().toISOString(),authenticationRefreshRequired:/invalid_grant|invalid_rapt|reauth|refresh.*token/i.test(diagnostic),permissionDenied:/permission.denied|not.authorized|forbidden/i.test(diagnostic),networkProblem:/timeout|timed out|network is unreachable|connection refused/i.test(diagnostic),exitCode:proxy.exitCode}),{mode:0o600});};
  for(let i=0;i<60;i++){if(await portOpen(port))return {port,stop};if(proxy.exitCode!==null||proxy.signalCode)break;await delay(500);}stop();throw Error('Private Cloud SQL connection not ready.');
}
const cloudSecretFile=copy.secretsFile;
if(!existsSync(cloudSecretFile)){if(mode!=='prepare')throw Error('Private live secret bootstrap required.');writeFileSync(cloudSecretFile,JSON.stringify({app:randomBytes(24).toString('hex')}),{mode:0o600,flag:'wx'});}
const credentials=JSON.parse(readFileSync(cloudSecretFile,'utf8')),stageCredentials=JSON.parse(readFileSync(join(root,'staging-secrets.json'),'utf8'));
const connection=(port:number,database=plan.database,admin=false)=>`postgresql://${admin?'postgres':plan.role}:${admin?stageCredentials.admin:credentials.app}@127.0.0.1:${port}/${database}`;
process.env.GOOGLE_APPLICATION_CREDENTIALS=join(root,'application_default_credentials.json');process.env.GOOGLE_CLOUD_QUOTA_PROJECT=config.projectId;
const app=initializeApp({projectId:config.projectId,credential:applicationDefault()}),vault=new CloudSecrets(applicationDefault());
const archive=new CloudArchive(app,plan.mediaBucket,plan.archiveBucket),bin=dirname(postgresBin('pg_dump'));
const once=(key:string,args:string[])=>{if(!plan.created[key]){gcloud(args);plan.created[key]=true;save();}};
async function health(timeout=20000){const r=await fetch(`${plan.origin}/health`,{signal:AbortSignal.timeout(timeout)});if(!r.ok)throw Error('Hosted health unavailable.');return r.json() as Promise<any>;}
async function hostedSettings(reader:pg.Client){
  const env=JSON.parse(readFileSync(copy.workerEnvFile,'utf8'));
  const suffixes={verifyToken:'meta-verify',appSecret:'meta-app',accessToken:'meta-access',azureApiKey:'azure',elevenApiKey:'eleven'};
  const parents=Object.fromEntries(secretFields.map(field=>[field,`projects/${config.projectId}/secrets/${plan.secretPrefix}-${suffixes[field]}`])) as Record<typeof secretFields[number],string>;
  return CloudSettings.open({loadRuntimeSettings:async()=>{const row=(await reader.query("SELECT revision,payload FROM runtime_settings WHERE id='primary'")).rows[0];return row?{revision:Number(row.revision),document:row.payload}:undefined;},saveRuntimeSettings:async()=>{throw Error('Read-only settings inspection cannot initialize state.');}},vault,parents,connection(5433),env);
}
async function pausedWorkerStarted(){
  const proxy=await cloudProxy(),reader=new pg.Client({connectionString:connection(proxy.port),query_timeout:5000});await reader.connect();
  try{
    let previous='';for(let i=0;i<25;i++){
      const owners=(await reader.query("SELECT pid FROM pg_locks WHERE locktype='advisory' AND classid=1717103 AND objid=1 AND granted AND database=(SELECT oid FROM pg_database WHERE datname=current_database())")).rows;
      const starts=Number((await reader.query("SELECT count(*) AS n FROM capture_events WHERE kind='service_started' AND id>$1",[plan.source.maxEventId])).rows[0].n);
      const settings=(await reader.query("SELECT payload FROM runtime_settings WHERE id='primary'")).rows[0]?.payload;
      const key=owners.length===1&&starts>0&&settings?.metadata.processingPaused===true?`${owners[0].pid}:${starts}`:'';
      if(key&&key===previous)return;previous=key;await delay(2000);
    }throw Error('Live database owner did not reach stable paused application startup.');
  }finally{await reader.end();proxy.stop();}
}
function workerOwned(){const state=gcloud(['run','worker-pools','describe',copy.workerPool,'--region',config.region]);if(state.metadata?.labels?.run!==copyRun())throw Error('Worker ownership differs.');return state;}
// Jio copies the provider settings currently in use by the live Test copy (hosted, current),
// not the Mac's older local copy. Values stay in memory and go only to Secret Manager.
async function testProviderSettings(){
  const tp=JSON.parse(readFileSync(join(root,'live-plan.json'),'utf8')),tc=JSON.parse(readFileSync(join(root,'live-secrets.json'),'utf8'));
  const testEnv=JSON.parse(readFileSync(join(root,'live-worker-env.json'),'utf8'));
  const proxy=await cloudProxy(),client=new pg.Client({connectionString:`postgresql://${tp.role}:${tc.app}@127.0.0.1:${proxy.port}/${tp.database}`,connectionTimeoutMillis:10000,query_timeout:30000});
  let document:any;try{await client.connect();document=(await client.query("SELECT payload FROM runtime_settings WHERE id='primary'")).rows[0]?.payload;}finally{await client.end();proxy.stop();}
  if(!document?.secrets||!document.metadata)throw Error('Test hosted settings unreadable.');
  const read=(key:string)=>vault.read(document.secrets[key]);
  return {meta:{accessToken:await read('accessToken'),appSecret:await read('appSecret'),verifyToken:await read('verifyToken'),graphVersion:String(testEnv.WHATSAPP_GRAPH_VERSION||'v25.0')},
    azure:{apiKey:await read('azureApiKey'),endpoint:document.metadata.azureEndpoint,deployment:document.metadata.azureDeployment,enabled:document.metadata.azureEnabled},
    voice:{apiKey:await read('elevenApiKey'),voiceId:document.metadata.elevenVoiceId,voiceName:document.metadata.elevenVoiceName,enabled:document.metadata.voiceEnabled}};
}
async function syncSecrets(){
  const provider=copyName==='jio'?await testProviderSettings():undefined;
  const data=local.read(),meta:any=provider?{...local.config(),...provider.meta}:local.config(),azure:any=provider?provider.azure:local.azure(),voice:any=provider?provider.voice:local.voice();
  if(!meta.accessToken||!meta.appSecret||!azure.apiKey||!voice.apiKey||data.pendingCookPhone)throw Error('Complete existing provider configuration and settled participants required.');
  const values:Record<string,string>={'meta-verify':meta.verifyToken,'meta-app':meta.appSecret,'meta-access':meta.accessToken,azure:azure.apiKey,eleven:voice.apiKey,'db-url':connection(5433)};
  for(const [suffix,value] of Object.entries(values)){
    const name=`${plan.secretPrefix}-${suffix}`;once(`secret-${suffix}`,['secrets','create',name,'--replication-policy','automatic']);
    once(`secret-access-${suffix}`,['secrets','add-iam-policy-binding',name,'--member',`serviceAccount:${worker}`,'--role','roles/secretmanager.secretAccessor']);
    if(suffix!=='db-url')once(`secret-write-${suffix}`,['secrets','add-iam-policy-binding',name,'--member',`serviceAccount:${worker}`,'--role','roles/secretmanager.secretVersionAdder']);
    const hash=createHash('sha256').update(value).digest('hex');if(plan.secretHashes[suffix]!==hash){plan.secretVersions[suffix]=await vault.add(`projects/${config.projectId}/secrets/${name}`,value);plan.secretHashes[suffix]=hash;save();}
  }
  const ref=(suffix:string)=>plan.secretVersions[suffix];
  const allowedSenders=copyName==='jio'?plan.allowedSenders:meta.allowedSenders;
  if(copyName==='jio'&&(!Array.isArray(allowedSenders)||allowedSenders.length!==1))throw Error('Jio owner must be recorded by create-fresh first.');
  const document={metadata:{allowedSenders,publicBaseUrl:plan.origin,azureEndpoint:azure.endpoint,azureDeployment:azure.deployment,azureEnabled:azure.enabled,
    elevenVoiceId:voice.voiceId,elevenVoiceName:voice.voiceName,voiceEnabled:voice.enabled,processingPaused:true},secrets:{verifyToken:ref('meta-verify'),appSecret:ref('meta-app'),accessToken:ref('meta-access'),azureApiKey:ref('azure'),elevenApiKey:ref('eleven')}};
  // Jio starts from Test's shared project settings (operator sign-in, database server, private DNS) with its own names.
  const old=JSON.parse(readFileSync(copyName==='jio'?join(root,'live-worker-env.json'):join(root,'worker-env.json'),'utf8'));
  const jio=copyName==='jio'?{PIMI_WORKER_HOST:copy.workerHost,PIMI_PUBLIC_BASE_URL:plan.origin,PIMI_MEAL_HOUSEHOLDS:'home:initial',
    PIMI_HOUSEHOLD_TIMEZONE_APPROVALS:JSON.stringify([{approvalId:`jio-${plan.id}-india`,home:'home:initial',timezone:'Asia/Kolkata'}])}:{};
  const sender=copyName==='jio'?plan.sender:{phoneNumberId:meta.phoneNumberId,wabaId:meta.wabaId};
  const next={...old,PIMI_DEPLOYMENT_PURPOSE:'live',PIMI_MEDIA_BUCKET:plan.mediaBucket,PIMI_ARCHIVE_BUCKET:plan.archiveBucket,PIMI_SECRET_PREFIX:plan.secretPrefix,...jio,
    WHATSAPP_PHONE_NUMBER_ID:sender.phoneNumberId,WHATSAPP_WABA_ID:sender.wabaId,WHATSAPP_GRAPH_VERSION:meta.graphVersion,PIMI_BOOTSTRAP_SETTINGS:JSON.stringify(document)};
  if(copyName==='jio'){const gatewayEnv=JSON.parse(readFileSync(join(root,'gateway-env.json'),'utf8'));
    writeFileSync(copy.gatewayEnvFile,JSON.stringify({...gatewayEnv,PIMI_WORKER_HOST:copy.workerHost,PIMI_PUBLIC_BASE_URL:plan.origin},null,2),{mode:0o600});}
  writeFileSync(copy.workerEnvFile,JSON.stringify(next,null,2),{mode:0o600});
  plan.sourceConfigHash=createHash('sha256').update(JSON.stringify({meta,azure,voice})).digest('hex');save();
}
// Release ledger: authoritative private record in Test's archive bucket, shared by every machine.
const ledgerObject=()=>getStorage(app).bucket(testPlan().archiveBucket).file('releases/ledger.json');
async function readLedger():Promise<{ledger:Ledger;generation:string}|undefined>{
  const object=ledgerObject();const [exists]=await object.exists();if(!exists)return undefined;
  const [metadata]=await object.getMetadata();const [bytes]=await object.download();
  return {ledger:ledgerLogic.validate(JSON.parse(bytes.toString('utf8'))),generation:String(metadata.generation)};
}
async function writeLedger(ledger:Ledger,generation:string|undefined){
  ledgerLogic.validate(ledger);
  await ledgerObject().save(JSON.stringify(ledger,null,2),{contentType:'application/json',resumable:false,preconditionOpts:{ifGenerationMatch:generation===undefined?0:Number(generation)}});
}
async function changeLedger(change:(ledger:Ledger)=>Ledger){
  const current=await readLedger();if(!current)throw Error('Release ledger is missing; record the v1.00 baseline first.');
  const next=change(current.ledger);await writeLedger(next,current.generation);return next;
}
const argValue=(flag:string)=>{const i=process.argv.indexOf(flag);return i>=0?process.argv[i+1]:undefined;};
const versionArg=()=>{const v=argValue('--version');if(!v)throw Error('Exact --version vX.XX is required.');ledgerLogic.parseVersion(v);return v;};
const versionLabel=(v:string)=>`pimi-version=${v.replace('.','-')}`;
async function originHealthy(origin:string){try{const r=await fetch(`${origin}/health`,{signal:AbortSignal.timeout(20000)});const h=await r.json() as any;return r.ok&&h.storageReady!==false;}catch{return false;}}
async function healthyCopies(){const test=testPlan();return {testHealthy:await originHealthy(test.origin),jioHealthy:copyName==='jio'&&plan.phase!=='live'?true:await originHealthy(plan.origin)};}
function createLocalTagCheck(version:string){if(execFileSync('git',['tag','--list',version],{encoding:'utf8'}).trim())throw Error(`Git tag ${version} already exists; versions are never reused.`);}
// After an installed upgrade: record the version on its copy (or the rollback) in the shared ledger.
async function recordInstalled(){
  const u=plan.upgrade,at=u.completedAt;if(!u.version&&!u.rollbackTo)return {};
  const ledger=await changeLedger(l=>u.rollbackTo?ledgerLogic.recordRollback(l,copyName,u.rollbackTo,at):copyName==='test'?ledgerLogic.markTestDeployed(l,u.version,at):ledgerLogic.markJioDeployed(l,u.version,at));
  plan.version=ledger.current[copyName];save();return {versionOnCopy:plan.version,copy:copyLabel(copyName)};
}
const normalizeIdentity=(v:string)=>v.replace(/[+\s()-]/g,'');
function rememberUpgrade(){if(plan.upgrade)plan.upgradeHistory=[...(plan.upgradeHistory||[]),plan.upgrade];}
try{
  if(mode==='repair-config'){
    await localStopped();if(plan.phase!=='copied')throw Error('Configuration repair is limited to the paused pre-activation cutover.');
    const project=gcloud(['projects','describe',config.projectId]);
    for(const [suffix,ref] of Object.entries(plan.secretVersions) as [string,string][]){
      const parts=ref.split('/');if(![config.projectId,String(project.projectNumber)].includes(parts[1])||parts[3]!==`${plan.secretPrefix}-${suffix}`||!/^\d+$/.test(parts[5]))throw Error('Secret reference identity differs.');
      const canonical=`projects/${config.projectId}/secrets/${parts[3]}/versions/${parts[5]}`;
      if(createHash('sha256').update(await vault.read(canonical)).digest('hex')!==plan.secretHashes[suffix])throw Error('Pinned secret readback differs.');
      plan.secretVersions[suffix]=canonical;
    }
    save();await syncSecrets();console.log(JSON.stringify({canonicalSecretReferencesVerified:true,processingEnabled:false}));
  }
  if(mode==='prepare'){
    if(plan.cutoverStarted)throw Error('Live cutover already started; do not re-bootstrap.');if(copyName==='test')workerOwned();
    for(const key of ['mediaBucket','archiveBucket']){
      once(key,['storage','buckets','create',`gs://${plan[key]}`,'--location',config.region,'--uniform-bucket-level-access','--public-access-prevention']);
      for(const role of ['roles/storage.objectCreator','roles/storage.objectViewer'])once(`${key}-${role}`,['storage','buckets','add-iam-policy-binding',`gs://${plan[key]}`,'--member',`serviceAccount:${worker}`,'--role',role]);
    }
    if(copyName==='test')await syncSecrets();
    else{
      // Jio's own private worker identity: separate TLS pair for worker-jio.pimi.internal.
      const tls=join(root,'copies','jio',`tls-${plan.id}`);
      if(!existsSync(join(tls,'worker.json')))createInternalCertificates(tls,copy.workerHost,existsSync('/opt/homebrew/opt/openssl@3/bin/openssl')?'/opt/homebrew/opt/openssl@3/bin/openssl':'openssl');
      plan.tlsVersions=plan.tlsVersions||{};
      for(const role of ['worker','gateway'] as const){
        const name=`${plan.secretPrefix}-${role}-tls`;once(`secret-${role}-tls`,['secrets','create',name,'--replication-policy','automatic']);
        once(`secret-access-${role}-tls`,['secrets','add-iam-policy-binding',name,'--member',`serviceAccount:${role==='worker'?worker:gateway}`,'--role','roles/secretmanager.secretAccessor']);
        if(!plan.tlsVersions[role]){const version=await vault.add(`projects/${config.projectId}/secrets/${name}`,readFileSync(join(tls,`${role}.json`),'utf8'));plan.tlsVersions[role]=String(version).split('/').at(-1);save();}
      }
    }
    const proxy=await cloudProxy(),admin=new pg.Client({connectionString:connection(proxy.port,'postgres',true)});
    try{await admin.connect();if(!plan.created.role){if((await admin.query('SELECT 1 FROM pg_roles WHERE rolname=$1',[plan.role])).rowCount)throw Error('Unrecorded live database role exists.');await admin.query(`CREATE ROLE ${plan.role} LOGIN PASSWORD '${credentials.app}' NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION`);plan.created.role=true;save();}}
    finally{await admin.end();proxy.stop();}plan.phase='prepared';save();console.log(JSON.stringify({liveDestinationPrepared:true,processingEnabled:false,estimatedMonthlyBeforeAllowances:plan.estimatedMonthly}));
  }
  if(mode==='publish'||mode==='publish-upgrade'){
    const upgrading=mode==='publish-upgrade';
    if(upgrading){if(plan.phase!=='live'||plan.upgrade&&!plan.upgrade.completedAt)throw Error('A live deployment with no unfinished upgrade is required.');}
    else if(plan.phase==='live'||plan.phase==='callback_applied')throw Error('Use a separately reviewed upgrade after live activation.');
    if(copyName==='jio'){
      // Deploy to Jio: never builds. Only Test's exact passed, GitHub-saved image of this version.
      const version=versionArg(),current=await readLedger();if(!current)throw Error('Release ledger is missing.');
      const release=ledgerLogic.find(current.ledger,version),test=testPlan();
      const blockers=ledgerLogic.jioBlockers(current.ledger,version,{testImage:test.image,...await healthyCopies(),jioUnfinished:!!(plan.upgrade&&!plan.upgrade.completedAt),onGitHubMain:onGitHubMain(version,release.commit)});
      if(!upgrading&&plan.image)blockers.push('Jio already has an image; use publish-upgrade.');
      if(blockers.length){console.log(JSON.stringify({deployToJioRefused:true,version,blockers}));throw Error('Deploy to Jio refused; nothing was changed.');}
      if(upgrading){rememberUpgrade();plan.upgrade={id:randomBytes(4).toString('hex'),image:release.image,previousImage:plan.image,publishedAt:new Date().toISOString(),version};}
      else {plan.image=release.image;plan.version=version;}
      save();console.log(JSON.stringify({jioCandidateReady:true,version:ledgerLogic.label(release),sameImageAsTest:true,next:upgrading?'verified backup, pause, upgrade --copy jio':'deploy --copy jio'}));
    } else {
    // Deploy to Test: committed code only; the version number is reserved before installation.
    const commit=upgrading?committedRuntime():undefined,name=argValue('--name')||'',major=process.argv.includes('--major');
    let reserved:{ledger:Ledger;generation:string;version:string}|undefined;
    if(upgrading){const current=await readLedger();if(!current)throw Error('Release ledger is missing; record the v1.00 baseline first.');
      const version=ledgerLogic.nextVersion(current.ledger,major);createLocalTagCheck(version);
      // Fail early (before building/pushing) on a bad name or an untested version still on Test.
      ledgerLogic.allocateTestRelease(current.ledger,{name,major,commit:commit!,image:`precheck@sha256:${'0'.repeat(64)}`,deployedBy:gitUser(),at:new Date().toISOString(),replaceUntested:process.argv.includes('--replace-untested')});
      reserved={...current,version};}
    run(process.execPath,['scripts/audit-runtime-image.ts','pimi-runtime:firebase']);
    const upgradeId=randomBytes(4).toString('hex');
    const image=`${config.region}-docker.pkg.dev/${config.projectId}/${stage.names.repository}/pimi:${upgrading?'upgrade-'+upgradeId:'live-'+plan.id}`;
    gcloud(['auth','configure-docker',`${config.region}-docker.pkg.dev`]);docker(['tag','pimi-runtime:firebase',image]);docker(['push',image]);
    const digest=gcloud(['artifacts','docker','images','describe',image]).image_summary?.digest;if(!/^sha256:[a-f0-9]{64}$/.test(digest||''))throw Error('Private image digest unavailable.');
    const pinned=`${image.slice(0,image.lastIndexOf(':'))}@${digest}`,localId=docker(['image','inspect','pimi-runtime:firebase','--format','{{.Id}}']);
    let versionInfo:any={};
    if(upgrading&&reserved){
      const allocated=ledgerLogic.allocateTestRelease(reserved.ledger,{name,major,commit:commit!,image:pinned,deployedBy:gitUser(),at:new Date().toISOString(),replaceUntested:process.argv.includes('--replace-untested')});
      if(allocated.release.version!==reserved.version)throw Error('Version changed while publishing; inspect the ledger.');
      await writeLedger(allocated.ledger,reserved.generation);createLocalTag(allocated.release.version,allocated.release.name,commit!);
      versionInfo={version:ledgerLogic.label(allocated.release),commit:commit!.slice(0,7),localTag:allocated.release.version};
    }
    if(upgrading){rememberUpgrade();plan.upgrade={id:upgradeId,image:pinned,imageLocalId:localId,previousImage:plan.image,publishedAt:new Date().toISOString(),...reserved?{version:reserved.version}:{}};}
    else {if(plan.image)plan.previousImage=plan.image;plan.image=pinned;plan.imageLocalId=localId;}
    save();console.log(JSON.stringify({latestPrivateImagePublished:true,upgradeCandidate:upgrading,...versionInfo}));
    }
  }
  if(mode==='upgrade'){
    await localStopped();if(plan.phase!=='live'||!plan.upgrade?.image||plan.upgrade.completedAt)throw Error('An approved published upgrade candidate is required.');
    if((await health()).processingPaused!==true)throw Error('Pause new processing before the upgrade.');
    if(copyName==='jio'&&!(Date.parse(plan.latestBackupAt||'')>Date.parse(plan.upgrade.publishedAt)))throw Error('Jio needs a verified backup (backup --copy jio) after this candidate was prepared.');
    const releaseLabel=plan.upgrade.version||plan.upgrade.rollbackTo?['--update-labels',versionLabel(plan.upgrade.version||plan.upgrade.rollbackTo)]:[];
    const existingWorker=workerOwned(),existingGateway=gcloud(['run','services','describe',copy.gateway,'--region',config.region]);
    if(existingWorker.spec?.template?.spec?.containers?.[0]?.image!==plan.upgrade.previousImage||existingGateway.spec?.template?.spec?.containers?.[0]?.image!==plan.upgrade.previousImage||existingGateway.metadata?.labels?.run!==copyRun())throw Error('Cloud revision changed since upgrade planning; inspect before replacing it.');
    const proxy=await cloudProxy(),reader=new pg.Client({connectionString:connection(proxy.port),query_timeout:60000});await reader.connect();
    try{
      const busy=(await reader.query("SELECT count(*)::int n FROM model_runs WHERE status='attempted' AND started_at>now()-interval '5 minutes'")).rows[0].n;
      if(busy)throw Error('Wait for active model work before upgrading.');
      const events=(await reader.query('SELECT payload FROM capture_events ORDER BY id')).rows.map(r=>r.payload);if(pendingMessages(events).length)throw Error('Pending input must be reconciled before upgrading.');
      const unfinished=(await reader.query("SELECT count(*)::int n FROM coordination_outbox o WHERE NOT EXISTS(SELECT 1 FROM capture_events e WHERE e.kind='coordination_delivery' AND e.event_key=o.id)")).rows[0].n;
      if(unfinished)throw Error('Unfinished outgoing work must be reconciled before upgrading.');
      const before=await cutoverSnapshot(reader);plan.upgrade.before=before;save();
      const migrationsBefore=(await reader.query('SELECT version,sha256 FROM schema_migrations ORDER BY version')).rows;
      const mealFlag=process.argv.indexOf('--meal-households');const selected=mealFlag>=0?process.argv[mealFlag+1]:undefined;
      if(mealFlag>=0&&!selected)throw Error('Exact meal household selection required.');
      const selectedHomes=selected?[...mealHouseholds({PIMI_MEAL_HOUSEHOLDS:selected})]:[];
      for(const home of selectedHomes)if(!(await reader.query('SELECT 1 FROM households WHERE id=$1',[home])).rowCount)throw Error('Selected meal household is not provisioned.');
      const timezoneFlag=process.argv.indexOf('--timezone-approvals');
      const timezoneApprovals=timezoneFlag>=0?JSON.parse(process.argv[timezoneFlag+1]||'null'):[];
      if(!Array.isArray(timezoneApprovals)||timezoneApprovals.length>20)throw Error('Exact timezone approvals required.');
      for(const a of timezoneApprovals){
        if(!a||Object.keys(a).sort().join('|')!=='approvalId|home|timezone'||!selectedHomes.includes(a.home)||typeof a.timezone!=='string'||typeof a.approvalId!=='string'||!/^[-a-zA-Z0-9_]{1,80}$/.test(a.approvalId))throw Error('Timezone approval is outside this release.');
        new Intl.DateTimeFormat('en',{timeZone:a.timezone});
        const profile=(await reader.query("SELECT records->'profile' AS profile FROM meal_outcome_state WHERE household_id=$1",[a.home])).rows[0]?.profile;
        if(!profile||profile.timezoneConfirmed&&profile.timezone!==a.timezone)throw Error('Household timezone changed; reconcile before release.');
      }
      plan.upgrade.timezoneApprovals=timezoneApprovals;plan.upgrade.mealHouseholds=selectedHomes;save();
      const updatedEnvironment=[...(selected?[`PIMI_MEAL_HOUSEHOLDS=${selected}`]:[]),...(timezoneApprovals.length?[`PIMI_HOUSEHOLD_TIMEZONE_APPROVALS=${JSON.stringify(timezoneApprovals)}`]:[])];
      gcloud(['run','worker-pools','update',copy.workerPool,'--region',config.region,'--instances','0']);
      let released=false;for(let i=0;i<30;i++){const locks=(await reader.query("SELECT count(*)::int n FROM pg_locks WHERE locktype='advisory' AND classid=1717103 AND objid=1 AND granted AND database=(SELECT oid FROM pg_database WHERE datname=current_database())")).rows[0].n;if(locks===0){released=true;break;}await delay(1000);}if(!released)throw Error('Previous database owner has not released its lock.');
      await migrateDatabase(connection(proxy.port));
      const migrationsAfter=(await reader.query('SELECT version,sha256 FROM schema_migrations ORDER BY version')).rows;
      verifyMigrationExtension(migrationsBefore,migrationsAfter,['013_meal_outcome']);
      gcloud(['run','worker-pools','update',copy.workerPool,'--region',config.region,'--image',plan.upgrade.image,'--instances','1',...releaseLabel,...(updatedEnvironment.length?['--update-env-vars',`^;^${updatedEnvironment.join(';')}`]:[])]);await pausedWorkerStarted();
      const gatewayState=gcloud(['run','services','describe',copy.gateway,'--region',config.region]);if(gatewayState.metadata?.labels?.run!==copyRun())throw Error('Gateway ownership differs.');
      gcloud(['run','services','update',copy.gateway,'--region',config.region,'--image',plan.upgrade.image,...releaseLabel]);
      if((await health()).processingPaused!==true)throw Error('Upgraded worker did not remain paused.');
      const snapshotAfter=await cutoverSnapshot(reader,before.maxEventId);
      const preserved=timezoneApprovals.length?await verifyTimezoneUpgrade(reader,before,snapshotAfter,timezoneApprovals):verifyCutoverSnapshot(before,snapshotAfter,true,migrationsAfter.length!==migrationsBefore.length);
      plan.upgrade.mealHouseholds=selectedHomes;plan.upgrade.migrationsAdded=migrationsAfter.filter((a:any)=>!migrationsBefore.some((b:any)=>b.version===a.version)).map((r:any)=>r.version);
      plan.previousImage=plan.image;plan.image=plan.upgrade.image;plan.imageLocalId=plan.upgrade.imageLocalId;plan.upgrade.completedAt=new Date().toISOString();save();
      const recorded=await recordInstalled();
      writeFileSync(ev(`live-upgrade-${plan.upgrade.id}.json`),JSON.stringify({at:new Date().toISOString(),...preserved,processingPaused:true,settingsBootstrapReused:false,...recorded}),{mode:0o600});
      console.log(JSON.stringify({cloudCodeUpdated:true,...preserved,processingPaused:true,settingsBootstrapReused:false}));
    }finally{await reader.end();proxy.stop();}
  }
  if(mode==='verify-upgrade'){
    if(plan.phase!=='live'||!plan.upgrade?.before||!plan.upgrade.image||plan.upgrade.completedAt||(await health()).processingPaused!==true)throw Error('An installed paused pending upgrade is required.');
    const worker=workerOwned(),gateway=gcloud(['run','services','describe',copy.gateway,'--region',config.region]);
    if(worker.spec?.template?.spec?.containers?.[0]?.image!==plan.upgrade.image||gateway.spec?.template?.spec?.containers?.[0]?.image!==plan.upgrade.image||gateway.metadata?.labels?.run!==copyRun())throw Error('Installed candidate differs from approved upgrade.');
    const proxy=await cloudProxy(),reader=new pg.Client({connectionString:connection(proxy.port),query_timeout:30000});await reader.connect();
    try{
      const after=await cutoverSnapshot(reader,plan.upgrade.before.maxEventId),approvals=plan.upgrade.timezoneApprovals||[];
      const preserved=await verifyTimezoneUpgrade(reader,plan.upgrade.before,after,approvals);
      plan.upgrade.mealHouseholds=plan.upgrade.mealHouseholds||approvals.map((a:any)=>a.home);plan.previousImage=plan.image;plan.image=plan.upgrade.image;plan.imageLocalId=plan.upgrade.imageLocalId;plan.upgrade.completedAt=new Date().toISOString();save();const recorded=await recordInstalled();
      writeFileSync(ev(`live-upgrade-${plan.upgrade.id}.json`),JSON.stringify({at:new Date().toISOString(),...preserved,processingPaused:true,verificationResumed:true,...recorded}),{mode:0o600});console.log(JSON.stringify({installedUpgradeVerified:true,...preserved,processingPaused:true}));
    }finally{await reader.end();proxy.stop();}
  }
  if(mode==='sender-check'||mode==='switch-sender'){
    // Owner-approved sender change: only the worker's two Meta IDs change; the image, gateway, token and data stay.
    if(plan.phase!=='live'||plan.upgrade&&!plan.upgrade.completedAt)throw Error('A live deployment with no unfinished upgrade is required.');
    const envFile=copy.workerEnvFile,workerEnv=JSON.parse(readFileSync(envFile,'utf8')),current=senderFromEnvironment(workerEnv);
    const history:SenderSwitchRecord[]=plan.senderSwitches||[],{target,rollback}=senderTarget(process.argv,history);
    if(sameSender(current,target))throw Error('The live worker already uses this sender.');
    const proxy=await cloudProxy(),reader=new pg.Client({connectionString:connection(proxy.port),connectionTimeoutMillis:10000,query_timeout:60000});await reader.connect();
    try{
      const meta=(await hostedSettings(reader)).config(),base=`https://graph.facebook.com/${meta.graphVersion}`;
      const request=async(path:string,token:string)=>{const r=await fetch(`${base}/${path}`,{headers:{Authorization:`Bearer ${token}`},signal:AbortSignal.timeout(15000)});const body=await r.json() as any;if(!r.ok)throw Error(`Meta request failed HTTP ${r.status}, code ${Number(body.error?.code||0)}.`);return body;};
      const preflight=await senderPreflight(request,meta.accessToken,target);
      writeFileSync(ev(`live-sender-check-${Date.now()}.json`),JSON.stringify({at:new Date().toISOString(),current,rollback,...preflight},null,2),{mode:0o600});
      if(mode==='sender-check')console.log(JSON.stringify({current,rollback,...preflight,changed:false}));
      else{
        if(!preflight.ready){console.log(JSON.stringify(preflight));throw Error('New sender is not ready; nothing was changed.');}
        await localStopped();if((await health()).processingPaused!==true)throw Error('Pause new processing before switching the sender.');
        verifyWorkerSender(workerOwned().spec?.template?.spec?.containers?.[0],current,plan.image);
        const busy=(await reader.query("SELECT count(*)::int n FROM model_runs WHERE status='attempted' AND started_at>now()-interval '5 minutes'")).rows[0].n;
        if(busy)throw Error('Wait for active model work before switching the sender.');
        const events=(await reader.query('SELECT payload FROM capture_events ORDER BY id')).rows.map(r=>r.payload);if(pendingMessages(events).length)throw Error('Pending input must be reconciled before switching the sender.');
        const unfinished=(await reader.query("SELECT count(*)::int n FROM coordination_outbox o WHERE NOT EXISTS(SELECT 1 FROM capture_events e WHERE e.kind='coordination_delivery' AND e.event_key=o.id)")).rows[0].n;
        if(unfinished)throw Error('Unfinished outgoing work must be reconciled before switching the sender.');
        const before=await cutoverSnapshot(reader);
        const record:SenderSwitchRecord={id:randomBytes(4).toString('hex'),from:current,to:target,rollback,startedAt:new Date().toISOString()};
        plan.senderSwitches=[...history,record];save();
        gcloud(['run','worker-pools','update',copy.workerPool,'--region',config.region,'--instances','0']);
        let released=false;for(let i=0;i<30;i++){const locks=(await reader.query("SELECT count(*)::int n FROM pg_locks WHERE locktype='advisory' AND classid=1717103 AND objid=1 AND granted AND database=(SELECT oid FROM pg_database WHERE datname=current_database())")).rows[0].n;if(locks===0){released=true;break;}await delay(1000);}if(!released)throw Error('Previous database owner has not released its lock.');
        gcloud(['run','worker-pools','update',copy.workerPool,'--region',config.region,'--instances','1','--update-env-vars',`^;^WHATSAPP_PHONE_NUMBER_ID=${target.phoneNumberId};WHATSAPP_WABA_ID=${target.wabaId}`]);
        await pausedWorkerStarted();
        verifyWorkerSender(workerOwned().spec?.template?.spec?.containers?.[0],target,plan.image);
        writeFileSync(envFile,JSON.stringify(switchedEnvironment(workerEnv,target),null,2),{mode:0o600});
        if((await health()).processingPaused!==true)throw Error('Worker did not remain paused after the sender switch.');
        const preserved=verifyCutoverSnapshot(before,await cutoverSnapshot(reader,before.maxEventId),true);
        record.completedAt=new Date().toISOString();save();
        const evidence={at:record.completedAt,switchId:record.id,from:current,to:target,rollback,...preserved,processingPaused:true,imageUnchanged:true,gatewayUnchanged:true};
        writeFileSync(ev(`live-sender-switch-${record.id}.json`),JSON.stringify(evidence,null,2),{mode:0o600});console.log(JSON.stringify(evidence));
      }
    }finally{await reader.end();proxy.stop();}
  }
  if(mode==='maintain-owner'){
    const flag=process.argv.indexOf('--owner-config');if(flag<0||!process.argv[flag+1])throw Error('Private owner maintenance input required.');
    const input=JSON.parse(readFileSync(process.argv[flag+1],'utf8'));
    if(plan.phase!=='live'||!plan.upgrade?.completedAt||(await health()).processingPaused!==true)throw Error('Install the checked build and pause before owner maintenance.');
    const workerState=workerOwned();if(workerState.spec?.template?.spec?.containers?.[0]?.image!==plan.image)throw Error('Worker image differs from the checked release.');
    const proxy=await cloudProxy(),reader=new pg.Client({connectionString:connection(proxy.port),query_timeout:30000});await reader.connect();
    try{
      const settings=await hostedSettings(reader);if(settings.read().processingPaused!==true)throw Error('Owner maintenance requires paused processing.');
      const before=await cutoverSnapshot(reader);
      const expectedCook=(await reader.query("SELECT binding_key FROM household_memberships WHERE household_id=$1 AND role='cook' AND active",[input.home])).rows[0]?.binding_key;
      if(!expectedCook)throw Error('Retained cook unavailable.');
      gcloud(['run','worker-pools','update',copy.workerPool,'--region',config.region,'--instances','0']);
      let released=false;for(let i=0;i<30;i++){const locks=(await reader.query("SELECT count(*)::int n FROM pg_locks WHERE locktype='advisory' AND classid=1717103 AND objid=1 AND granted AND database=(SELECT oid FROM pg_database WHERE datname=current_database())")).rows[0].n;if(!locks){released=true;break;}await delay(1000);}if(!released)throw Error('Worker has not released storage.');
      const store=await PostgresStore.open(connection(proxy.port));
      try{await applyOwnerMaintenance(store,new ParticipantRoles(store,()=>settings.config()),input,true);}finally{await store.close();}
      const after=await cutoverSnapshot(reader,before.maxEventId);
      const omitOperational=(s:typeof before)=>({...s,tables:Object.fromEntries(Object.entries(s.tables).filter(([k])=>!['participants','household_memberships'].includes(k)))});
      const preservation=verifyCutoverSnapshot(omitOperational(before),omitOperational(after),true);
      const active=(await reader.query('SELECT m.household_id,m.binding_key,m.role,p.channel_identity FROM household_memberships m JOIN participants p ON p.id=m.participant_id WHERE m.active')).rows;
      if(active.length!==2||!active.some(r=>r.household_id===input.home&&r.role==='owner'&&r.binding_key===input.ownerBinding&&r.channel_identity===(input.replacementOwner||input.expectedOwner).replace(/[+\s()-]/g,''))||!active.some(r=>r.household_id===input.home&&r.role==='cook'&&r.binding_key===expectedCook)||before.tables.household_memberships.count!==after.tables.household_memberships.count)throw Error('Owner maintenance readback differs.');
      writeFileSync(ev(`owner-maintenance-${input.approvalId}.json`),JSON.stringify({at:new Date().toISOString(),before,after,preservation,activeBindings:active.length,approvalId:input.approvalId}),{mode:0o600});
      gcloud(['run','worker-pools','update',copy.workerPool,'--region',config.region,'--instances','1']);await pausedWorkerStarted();
      if((await health()).processingPaused!==true)throw Error('Maintenance did not remain paused.');
      console.log(JSON.stringify({ownerMaintenanceVerified:true,activeOwners:1,activeCooks:1,processingPaused:true,...preservation}));
    }finally{await reader.end();proxy.stop();}
  }
  if(mode==='transfer'){
    await localStopped();if(!plan.image||plan.cutoverStarted||plan.created.restored)throw Error('Fresh prepared destination and published image required.');
    const source=new pg.Client({connectionString:local.databaseUrl()});await source.connect();
    try{
      const events=(await source.query('SELECT payload FROM capture_events ORDER BY id')).rows.map(r=>r.payload);
      if(pendingMessages(events).length)throw Error('Source has pending input; reconcile before snapshot.');
      const pending=(await source.query("SELECT count(*)::int n FROM coordination_outbox o WHERE NOT EXISTS(SELECT 1 FROM capture_events e WHERE e.kind='coordination_delivery' AND e.event_key=o.id)")).rows[0].n;
      if(pending)throw Error('Source has unfinished outgoing work.');
      plan.source=await cutoverSnapshot(source);plan.originalBase=local.read().publicBaseUrl;save();
      const media=new CloudMedia(app,plan.mediaBucket),directory=mediaDirectory();let count=0;
      for(const storageKey of readdirSync(directory).filter(n=>/^[a-f0-9]{64}\.(source|mp3|ogg)$/.test(n))){const bytes=readFileSync(join(directory,storageKey)),sha256=createHash('sha256').update(bytes).digest('hex');if(!storageKey.startsWith(sha256+'.'))throw Error('Original media checksum mismatch.');
        await media.put({storageKey,sha256,sizeBytes:bytes.length,durationSeconds:(await probeAudio(join(directory,storageKey))).durationSeconds,mimeType:storageKey.endsWith('.ogg')?'audio/ogg':storageKey.endsWith('.mp3')?'audio/mpeg':'application/octet-stream'},bytes);count++;}
      plan.mediaFiles=count;save();
      const manifest=await createCloudBackup(local.databaseUrl(),bin,archive);plan.sourceManifest=`${manifest.database.object}.json`;save();
      const proxy=await cloudProxy(),admin=new pg.Client({connectionString:connection(proxy.port,'postgres',true)});
      try{
        await admin.connect();if((await admin.query('SELECT 1 FROM pg_database WHERE datname=ANY($1::text[])',[[plan.database,plan.restore]])).rowCount)throw Error('Live or transfer database already exists; inspect instead of overwriting.');
        await admin.query(`CREATE DATABASE ${plan.restore}`);plan.created.restoreDatabase=true;save();await admin.query(`GRANT CONNECT ON DATABASE ${plan.restore} TO ${plan.role}`);
        const schemaAdmin=new pg.Client({connectionString:connection(proxy.port,plan.restore,true)});await schemaAdmin.connect();try{await schemaAdmin.query(`GRANT USAGE,CREATE ON SCHEMA public TO ${plan.role}`);}finally{await schemaAdmin.end();}
        const verified=await verifyCloudBackup(plan.sourceManifest,connection(proxy.port,plan.restore),bin,archive);if(verified.mediaFiles!==count)throw Error('Source media coverage differs.');
        const target=new pg.Client({connectionString:connection(proxy.port,plan.restore)});await target.connect();try{verifyCutoverSnapshot(plan.source,await cutoverSnapshot(target,plan.source.maxEventId));}finally{await target.end();}
        await admin.query(`ALTER DATABASE ${plan.restore} RENAME TO ${plan.database}`);plan.created.restored=true;plan.phase='copied';save();
      }finally{await admin.end();proxy.stop();}
      await syncSecrets();console.log(JSON.stringify({allSourceDataRestored:true,originalTables:Object.keys(plan.source.tables).length,mediaFiles:count,revision:plan.source.revision,messages:plan.source.messages,processingPaused:true}));
    }finally{await source.end();}
  }
  if(mode==='deploy'){
    await localStopped();if(!(plan.created.restored||plan.created.fresh)||!plan.image||plan.phase!=='copied')throw Error('Verified original-data transfer (Test) or fresh household (Jio) required.');
    if(copyName==='test'){workerOwned();plan.cutoverStarted=true;save();gcloud(['run','worker-pools','update',copy.workerPool,'--region',config.region,'--instances','0']);await delay(12000);}
    else{if(gcloud(['run','worker-pools','list','--region',config.region]).some((w:any)=>String(w.metadata?.name||w.name).split('/').at(-1)===copy.workerPool))throw Error('A Jio worker already exists; inspect instead of redeploying.');plan.cutoverStarted=true;save();}
    const dbVersion=plan.secretVersions['db-url'].split('/').at(-1);
    gcloud(['run','worker-pools','deploy',copy.workerPool,'--image',plan.image,'--region',config.region,'--instances','1','--cpu','1','--memory','1Gi','--service-account',worker,
      '--network',stage.names.network,'--subnet',stage.names.workerSubnet,'--labels',`app=pimi,purpose=live,run=${copyRun()}${plan.version?','+versionLabel(plan.version):''}`,'--env-vars-file',copy.workerEnvFile,
      '--set-secrets',`PIMI_DATABASE_URL=${plan.secretPrefix}-db-url:${dbVersion},PIMI_TLS_BUNDLE=${tlsRef('worker')}`]);
    await pausedWorkerStarted();
    gcloud(['run','deploy',copy.gateway,'--image',plan.image,'--region',config.region,'--cpu','1','--memory','512Mi','--concurrency','80','--min-instances','1','--max-instances','1','--timeout','60','--cpu-throttling','--allow-unauthenticated','--service-account',gateway,
      '--network',stage.names.network,'--subnet',stage.names.gatewaySubnet,'--vpc-egress','private-ranges-only','--labels',`app=pimi,purpose=live,run=${copyRun()}${plan.version?','+versionLabel(plan.version):''}`,
      '--env-vars-file',copy.gatewayEnvFile,'--set-secrets',`PIMI_TLS_BUNDLE=${tlsRef('gateway')}`,
      '--startup-probe','httpGet.path=/health,httpGet.port=8080,periodSeconds=10,timeoutSeconds=5,failureThreshold=24','--liveness-probe','httpGet.path=/health,httpGet.port=8080,periodSeconds=30,timeoutSeconds=5,failureThreshold=3']);
    plan.phase='deployed_paused';save();
    if(copyName==='jio'&&plan.version)await changeLedger(l=>ledgerLogic.markJioDeployed(l,plan.version,new Date().toISOString()));
    console.log(JSON.stringify({realCloudWorkerDeployed:true,processingActivationPending:true,copy:copyLabel(copyName),...plan.version?{version:plan.version}:{}}));
  }
  if(mode==='create-fresh'){
    // Jio only: new empty database, migrations, one fresh owner + cook household. Nothing copied from Test.
    await localStopped();if(plan.phase!=='prepared'||plan.created.fresh)throw Error('Prepared Jio destination without a household required.');
    const inputFile=argValue('--fresh-input');if(!inputFile||!inputFile.startsWith(root+'/'))throw Error('Private --fresh-input file inside the deployment folder required.');
    const input=validFreshInput(JSON.parse(readFileSync(inputFile,'utf8')));
    if(input.owner===normalizeIdentity(local.config().allowedSenders[0]||''))console.log(JSON.stringify({note:'Jio owner is the same person as the Test owner; the copies stay separate.'}));
    // Provider access check with the token that will be copied: the Jio sender must be ready.
    const meta=(await testProviderSettings()).meta,base=`https://graph.facebook.com/${meta.graphVersion}`;
    const request=async(path:string,token:string)=>{const r=await fetch(`${base}/${path}`,{headers:{Authorization:`Bearer ${token}`},signal:AbortSignal.timeout(15000)});const body=await r.json() as any;if(!r.ok)throw Error(`Meta request failed HTTP ${r.status}, code ${Number(body.error?.code||0)}.`);return body;};
    const preflight=await senderPreflight(request,meta.accessToken,plan.sender);writeFileSync(ev(`jio-sender-check-${Date.now()}.json`),JSON.stringify({at:new Date().toISOString(),...preflight},null,2),{mode:0o600});
    if(!preflight.ready){console.log(JSON.stringify(preflight));throw Error('Jio sender is not ready with the configured token; nothing was created.');}
    const proxy=await cloudProxy(),admin=new pg.Client({connectionString:connection(proxy.port,'postgres',true)});
    try{
      await admin.connect();
      if(!plan.created.database){if((await admin.query('SELECT 1 FROM pg_database WHERE datname=$1',[plan.database])).rowCount)throw Error('Jio database already exists; inspect instead of overwriting.');
        await admin.query(`CREATE DATABASE ${plan.database}`);await admin.query(`GRANT CONNECT ON DATABASE ${plan.database} TO ${plan.role}`);
        const schemaAdmin=new pg.Client({connectionString:connection(proxy.port,plan.database,true)});await schemaAdmin.connect();try{await schemaAdmin.query(`GRANT USAGE,CREATE ON SCHEMA public TO ${plan.role}`);}finally{await schemaAdmin.end();}
        plan.created.database=true;save();}
      await migrateDatabase(connection(proxy.port));
      const store=await PostgresStore.open(connection(proxy.port));let result;
      try{result=await bootstrapFreshHousehold(store,input);}finally{await store.close();}
      const reader=new pg.Client({connectionString:connection(proxy.port)});await reader.connect();
      try{plan.source=await cutoverSnapshot(reader);}finally{await reader.end();}
      plan.allowedSenders=[input.owner];plan.freshApprovalId=input.approvalId;plan.created.fresh=true;plan.phase='copied';save();
      await syncSecrets();
      console.log(JSON.stringify({jioFreshHouseholdCreated:true,activeMembers:result.activeMembers,messages:plan.source.messages,processingPaused:true}));
    }finally{await admin.end();proxy.stop();}
  }
  if(mode==='hosting'){
    // Jio only: its own Firebase Hosting site (same project) forwarding everything to the Jio gateway, plus operator sign-in domain.
    if(plan.phase!=='deployed_paused')throw Error('Deploy the paused Jio worker and gateway first.');
    const token=run('gcloud',['auth','print-access-token','--account',config.account]);
    const api=async(url:string,method='GET',body?:unknown)=>{const r=await fetch(url,{method,headers:{Authorization:`Bearer ${token}`,'Content-Type':'application/json','X-Goog-User-Project':config.projectId},body:body?JSON.stringify(body):undefined,signal:AbortSignal.timeout(30000)});const b=await r.json().catch(()=>({})) as any;if(!r.ok)throw Error(`Google API failed HTTP ${r.status}.`);return b;};
    const hosting='https://firebasehosting.googleapis.com/v1beta1';
    if(!plan.created.site){const sites=await api(`${hosting}/projects/${config.projectId}/sites`);if(!(sites.sites||[]).some((x:any)=>String(x.name).endsWith(`/sites/${plan.siteId}`)))await api(`${hosting}/projects/${config.projectId}/sites?siteId=${plan.siteId}`,'POST',{});plan.created.site=true;save();}
    if(!plan.created.siteRelease){
      const version=await api(`${hosting}/sites/${plan.siteId}/versions`,'POST',{config:{rewrites:[{glob:'**',run:{serviceId:copy.gateway,region:config.region}}]}});
      await api(`${hosting}/${version.name}?update_mask=status`,'PATCH',{status:'FINALIZED'});
      await api(`${hosting}/sites/${plan.siteId}/releases?versionName=${encodeURIComponent(version.name)}`,'POST',{message:'Jio copy gateway'});plan.created.siteRelease=true;save();}
    const domain=new URL(plan.origin).hostname,identity=`https://identitytoolkit.googleapis.com/admin/v2/projects/${config.projectId}/config`;
    const current=await api(identity);const domains:string[]=current.authorizedDomains||[];
    if(!domains.includes(domain))await api(`${identity}?updateMask=authorizedDomains`,'PATCH',{authorizedDomains:[...domains,domain]});
    const check=await api(identity),healthNow=await health(30000);
    if(!(check.authorizedDomains||[]).includes(domain)||healthNow.processingPaused!==true)throw Error('Jio hosting or sign-in domain readback failed.');
    plan.created.hosting=true;save();console.log(JSON.stringify({jioHostingReady:true,origin:plan.origin,operatorSignInDomainAuthorized:true,processingPaused:true}));
  }
  if(mode==='mark-active'){
    // Jio only: after the owner resumed processing on the Jio operator page.
    if(plan.phase!=='callback_applied')throw Error('Apply the Jio webhook routing first.');
    const h=await health();if(h.processingPaused!==false)throw Error('Resume processing on the Jio operator page first.');
    plan.phase='live';plan.activatedAt=new Date().toISOString();save();console.log(JSON.stringify({jioActive:true,origin:plan.origin}));
  }
  if(mode==='release-baseline'){
    // One-time: v1.00 is the code on Test when versioning began (main 1a3ec18, image recorded in the Test plan).
    if(await readLedger())throw Error('Release ledger already exists.');
    const commit=execFileSync('git',['rev-parse','1a3ec18^{commit}'],{encoding:'utf8'}).trim();
    const ledger=ledgerLogic.baselineLedger({image:plan.image,commit,deployedAt:plan.upgrade?.completedAt||plan.activatedAt,githubAt:'2026-11-04T18:34:00Z'});
    await writeLedger(ledger,undefined);if(!execFileSync('git',['tag','--list','v1.00'],{encoding:'utf8'}).trim())createLocalTag('v1.00','Baseline before versioning',commit);
    plan.version='v1.00';save();console.log(JSON.stringify({releaseLedgerCreated:true,test:'v1.00',jio:null}));
  }
  if(mode==='test-result'){
    // Records the owner's own answer to "Have you done the human testing on vX.XX, and did it pass?"
    const version=versionArg(),passed=process.argv.includes('--passed'),failed=process.argv.includes('--failed');
    if(passed===failed)throw Error('Give exactly one of --passed or --failed (the owner\'s answer).');
    const ledger=await changeLedger(l=>ledgerLogic.recordResult(l,version,passed,new Date().toISOString()));
    console.log(JSON.stringify({humanTestRecorded:true,version:ledgerLogic.label(ledgerLogic.find(ledger,version)),passed}));
  }
  if(mode==='github-check'){
    const version=versionArg(),current=await readLedger();if(!current)throw Error('Release ledger is missing.');const release=ledgerLogic.find(current.ledger,version);
    if(!onGitHubMain(version,release.commit))throw Error(`${version} (tag and commit) is not on GitHub main yet.`);
    await writeLedger(ledgerLogic.recordGitHub(current.ledger,version,new Date().toISOString()),current.generation);console.log(JSON.stringify({savedOnGitHub:true,version}));
  }
  if(mode==='releases'){
    const current=await readLedger();if(!current)throw Error('Release ledger is missing.');
    if(process.argv.includes('--write'))writeFileSync('RELEASES.md',ledgerLogic.renderReleases(current.ledger));
    console.log(JSON.stringify({test:current.ledger.current.test,jio:current.ledger.current.jio,releases:current.ledger.releases.length,written:process.argv.includes('--write')}));
  }
  if(mode==='publish-rollback'){
    if(plan.phase!=='live'||!plan.upgrade?.completedAt)throw Error('A live copy with a completed upgrade is required.');
    if(plan.upgrade.migrationsAdded?.length)throw Error('The database structure changed in the current version; agree a recovery plan instead of rolling back.');
    const current=await readLedger();if(!current)throw Error('Release ledger is missing.');
    const target=ledgerLogic.rollbackTarget(current.ledger,copyName,plan.previousImage);
    rememberUpgrade();plan.upgrade={id:randomBytes(4).toString('hex'),image:plan.previousImage,previousImage:plan.image,publishedAt:new Date().toISOString(),rollbackTo:target};save();
    console.log(JSON.stringify({rollbackCandidateReady:true,copy:copyLabel(copyName),from:current.ledger.current[copyName],to:target,next:`pause, upgrade --copy ${copyName}`}));
  }
  if(mode==='abandon-version'){
    // A Test version that was prepared but never installed keeps its number (never reused).
    const version=versionArg();if(!plan.upgrade||plan.upgrade.completedAt||plan.upgrade.version!==version)throw Error('Only the prepared, not-installed Test candidate can be abandoned.');
    await changeLedger(l=>ledgerLogic.abandonPrepared(l,version));
    const history=plan.upgradeHistory||[];plan.abandonedUpgrades=[...(plan.abandonedUpgrades||[]),plan.upgrade];plan.upgrade=history.pop();plan.upgradeHistory=history;save();
    console.log(JSON.stringify({abandoned:version,numberNotReused:true}));
  }
  if(mode==='stop-worker'){workerOwned();gcloud(['run','worker-pools','update',copy.workerPool,'--region',config.region,'--instances','0']);console.log(JSON.stringify({cloudWorkerStopped:true,originalDataRetained:true}));}
  if(mode==='verify'||mode==='verify-runtime'){
    const first=await health();await delay(2200);const second=await health();const privateResponse=await fetch(`${plan.origin}/review`,{redirect:'manual',signal:AbortSignal.timeout(15000)});
    const proxy=await cloudProxy(),reader=new pg.Client({connectionString:connection(proxy.port),connectionTimeoutMillis:10000,query_timeout:30000});
    try{
      await reader.connect();
      const snapshot=await cutoverSnapshot(reader,plan.source.maxEventId);// Jio started empty: its own first-start records are expected, so only the setup prefix must be preserved.
      const preserved=plan.phase==='live'||copyName==='jio'?{eventPrefixPreserved:snapshot.eventPrefix===plan.source.eventPrefix}:verifyCutoverSnapshot(plan.source,snapshot,true);
      const locks=(await reader.query("SELECT count(*)::int n FROM pg_locks WHERE locktype='advisory' AND classid=1717103 AND objid=1 AND granted AND database=(SELECT oid FROM pg_database WHERE datname=current_database())")).rows[0].n;
      const document=(await reader.query("SELECT payload FROM runtime_settings WHERE id='primary'")).rows[0]?.payload;
      const secretValues:Record<string,string>={};for(const key of secretFields)secretValues[key]=await vault.read(document.secrets[key]);
      const azureFlag=process.argv.indexOf('--azure-config'),azureFile=azureFlag>=0?process.argv[azureFlag+1]:undefined;
      if(azureFlag>=0&&(!azureFile||dirname(azureFile)!==root))throw Error('Expected Azure configuration must be a private deployment file.');
      const provider=copyName==='jio'?await testProviderSettings():undefined;
      const expected:any=provider?{...local.config(),...provider.meta,allowedSenders:plan.allowedSenders}:local.config(),azure:any=provider?provider.azure:azureFile?JSON.parse(readFileSync(azureFile,'utf8')):local.azure(),voice:any=provider?provider.voice:local.voice();
      const configMatches=secretValues.appSecret===expected.appSecret&&secretValues.verifyToken===expected.verifyToken&&secretValues.azureApiKey===azure.apiKey&&secretValues.elevenApiKey===voice.apiKey&&document.metadata.azureDeployment===azure.deployment&&(!azureFile||document.metadata.azureEndpoint===azure.endpoint&&document.metadata.azureEnabled===azure.enabled)&&document.metadata.elevenVoiceId===voice.voiceId&&JSON.stringify(document.metadata.allowedSenders)===JSON.stringify(copyName==='jio'?plan.allowedSenders:expected.allowedSenders);
      let metaReadiness:any={};
      if(plan.phase==='live'&&mode==='verify'){
        const meta=(await hostedSettings(reader)).config(),base=`https://graph.facebook.com/${meta.graphVersion}`;
        const request=async(path:string,token:string)=>{const r=await fetch(`${base}/${path}`,{headers:{Authorization:`Bearer ${token}`},signal:AbortSignal.timeout(15000)});const body=await r.json() as any;if(!r.ok)throw Error(`Hosted Meta readiness failed: HTTP ${r.status}, code ${Number(body.error?.code||0)}, subcode ${Number(body.error?.error_subcode||0)}.`);return body;};
        const debug=await request(`debug_token?${new URLSearchParams({input_token:meta.accessToken})}`,meta.accessToken);
        if(!debug.data?.is_valid)throw Error('Hosted Meta token is invalid.');
        const targets=debug.data.granular_scopes?.find((s:any)=>s.scope==='whatsapp_business_messaging')?.target_ids;
        const access={messagingPermission:Array.isArray(debug.data.scopes)&&debug.data.scopes.includes('whatsapp_business_messaging'),managementPermission:Array.isArray(debug.data.scopes)&&debug.data.scopes.includes('whatsapp_business_management'),messagingAssetAssignment:Array.isArray(targets)?targets.some((id:string)=>[meta.wabaId,meta.phoneNumberId].includes(String(id)))?'configured_asset_listed':'other_targets_listed':'not_returned'};
        writeFileSync(ev(`live-meta-access-${Date.now()}.json`),JSON.stringify({at:new Date().toISOString(),...access}),{mode:0o600});
        const sender=await request(`${meta.phoneNumberId}?fields=id`,meta.accessToken);
        if(String(sender.id)!==meta.phoneNumberId)throw Error('Configured sender readback differs.');
        let sendHealth:unknown;
        if(process.argv.includes('--send-health')){
          const result=await request(`${meta.phoneNumberId}?fields=health_status`,meta.accessToken);
          writeFileSync(ev(`live-meta-send-health-${Date.now()}.json`),JSON.stringify({at:new Date().toISOString(),health:result.health_status},null,2),{mode:0o600});
          sendHealth={canSendMessage:result.health_status?.can_send_message??null,entities:(result.health_status?.entities||[]).map((e:any)=>({type:e.entity_type,canSendMessage:e.can_send_message,errorCodes:(e.errors||[]).map((v:any)=>v.error_code??v.code)}))};
        }
        const subscriptions=await request(`${debug.data.app_id}/subscriptions`,`${debug.data.app_id}|${meta.appSecret}`),sub=subscriptions.data?.find((s:any)=>s.object==='whatsapp_business_account');
        const account=await request(`${meta.wabaId}/subscribed_apps`,meta.accessToken);
        metaReadiness={metaAccessValid:true,...access,configuredSenderReadable:true,...sendHealth?{sendHealth}:{},stableCallbackMatches:copyName==='jio'?account.data.some((a:any)=>String(a.whatsapp_business_api_data?.id)===String(debug.data.app_id)&&a.override_callback_uri===`${plan.origin}/webhook`):sub?.active===true&&sub.callback_url===`${plan.origin}/webhook`&&sub.fields.some((f:any)=>f.name==='messages')&&account.data.some((a:any)=>String(a.whatsapp_business_api_data?.id)===String(debug.data.app_id)),metaTokenExpiresAt:debug.data.expires_at?new Date(debug.data.expires_at*1000).toISOString():null};
        if(!metaReadiness.stableCallbackMatches){
          const diagnosis={at:new Date().toISOString(),tokenValid:true,callbackActive:sub?.active===true,callbackUrlMatches:sub?.callback_url===`${plan.origin}/webhook`,messagesFieldSubscribed:sub?.fields?.some((f:any)=>f.name==='messages')===true,accountSubscribedToTokenApp:account.data.some((a:any)=>String(a.whatsapp_business_api_data?.id)===String(debug.data.app_id))};
          writeFileSync(ev('live-meta-callback-diagnosis.json'),JSON.stringify(diagnosis),{mode:0o600});console.log(JSON.stringify(diagnosis));throw Error('Hosted Meta callback/subscription mismatch.');
        }plan.metaTokenExpiresAt=metaReadiness.metaTokenExpiresAt;save();
      }
      const evidence={at:new Date().toISOString(),...preserved,...metaReadiness,revision:snapshot.revision,messages:snapshot.messages,oneDatabaseOwner:locks===1,configurationEquivalent:configMatches,accessTokenMatchesOriginal:secretValues.accessToken===expected.accessToken,publicHealth:true,storageReady:second.storageReady,processingPaused:second.processingPaused===true,backgroundTicks:second.workerTicks>first.workerTicks,privateRoutesProtected:privateResponse.status===303,localAppStopped:!await portOpen(3180)};
      writeFileSync(ev(`live-verification-${Date.now()}.json`),JSON.stringify(evidence,null,2),{mode:0o600});console.log(JSON.stringify(evidence));
      if(!configMatches||locks!==1||!evidence.backgroundTicks||!evidence.privateRoutesProtected||!evidence.eventPrefixPreserved||!evidence.localAppStopped)throw Error('Live readiness check failed.');
    }finally{await reader.end();proxy.stop();}
  }
  if(mode==='callback'||mode==='repair-callback'){
    await localStopped();if(mode==='repair-callback'?plan.phase!=='live':plan.phase!=='deployed_paused'&&plan.phase!=='callback_applied')throw Error('Verified paused live deployment required.');if((await health()).processingPaused!==true)throw Error('Pause cloud processing before callback cutover.');
    if(copyName==='jio'&&(mode!=='callback'||!plan.created.hosting))throw Error('Jio needs its hosting site first and uses callback (not repair-callback).');
    const proxy=await cloudProxy(),reader=new pg.Client({connectionString:connection(proxy.port)});await reader.connect();
    let meta;try{meta=(await hostedSettings(reader)).config();}finally{await reader.end();proxy.stop();}
    const base=`https://graph.facebook.com/${meta.graphVersion}`;
    const request=async(path:string,token:string,body?:URLSearchParams)=>{const r=await fetch(`${base}/${path}`,{method:body?'POST':'GET',headers:{Authorization:`Bearer ${token}`},body,signal:AbortSignal.timeout(15000)}),b=await r.json() as any;if(!r.ok)throw Error(`Meta request failed HTTP ${r.status}, code ${Number(b.error?.code||0)}.`);return b;};
    const debug=await request(`debug_token?${new URLSearchParams({input_token:meta.accessToken})}`,meta.accessToken);if(!debug.data?.is_valid)throw Error('Renew saved Meta access before cutover.');
    if(copyName==='jio'){
      // Jio: route only Pimi's own WhatsApp account to the Jio address; Test's app-level callback is untouched.
      const target=`${plan.origin}/webhook`;
      await request(`${meta.wabaId}/subscribed_apps`,meta.accessToken,new URLSearchParams({override_callback_uri:target,verify_token:meta.verifyToken}));
      const readback=await request(`${meta.wabaId}/subscribed_apps`,meta.accessToken);
      const entry=(readback.data||[]).find((a:any)=>String(a.whatsapp_business_api_data?.id)===String(debug.data.app_id));
      if(entry?.override_callback_uri!==target)throw Error('Jio webhook routing readback failed.');
      plan.phase='callback_applied';plan.callbackAppliedAt=new Date().toISOString();save();
      console.log(JSON.stringify({jioWebhookRoutingVerified:true,testCallbackUnchanged:true,processingPaused:true}));
    } else {
    const appToken=`${debug.data.app_id}|${meta.appSecret}`,existing=await request(`${debug.data.app_id}/subscriptions`,appToken);const sub=existing.data?.find((r:any)=>r.object==='whatsapp_business_account');
    await request(`${debug.data.app_id}/subscriptions`,appToken,new URLSearchParams({object:'whatsapp_business_account',callback_url:`${plan.origin}/webhook`,verify_token:meta.verifyToken,fields:[...new Set(['messages',...(sub?.fields||[]).map((f:any)=>f.name)])].join(',')}));
    const check=await request(`${debug.data.app_id}/subscriptions`,appToken),current=check.data?.find((r:any)=>r.object==='whatsapp_business_account');
    if(!current?.active||current.callback_url!==`${plan.origin}/webhook`||!current.fields.some((f:any)=>f.name==='messages'))throw Error('Stable Meta callback readback failed.');
    if(mode==='callback')plan.phase='callback_applied';else plan.callbackRepairedAt=new Date().toISOString();save();console.log(JSON.stringify({stableFirebaseCallbackVerified:true,tokenExpiresAt:debug.data.expires_at?new Date(debug.data.expires_at*1000).toISOString():null,cloudActivationPending:true}));
    }
  }
  if(mode==='backup'||mode==='verify-backup'){
    if(!plan.cutoverStarted)throw Error('Deploy the live environment first.');const proxy=await cloudProxy(),admin=new pg.Client({connectionString:connection(proxy.port,'postgres',true)});await admin.connect();const scratch=`kitchen_restore_${randomBytes(12).toString('hex')}`;let made=false;
    try{
      const manifest=mode==='verify-backup'?await archive.latestManifest():await createCloudBackup(connection(proxy.port),bin,archive);if(!manifest)throw Error('Cloud backup manifest missing.');await admin.query(`CREATE DATABASE ${scratch}`);made=true;await admin.query(`GRANT CONNECT ON DATABASE ${scratch} TO ${plan.role}`);
      const a=new pg.Client({connectionString:connection(proxy.port,scratch,true)});await a.connect();try{await a.query(`GRANT USAGE,CREATE ON SCHEMA public TO ${plan.role}`);}finally{await a.end();}
      const verified=await verifyCloudBackup(`${manifest.database.object}.json`,connection(proxy.port,scratch),bin,archive);plan.latestBackup=`${manifest.database.object}.json`;plan.latestBackupAt=new Date().toISOString();save();
      console.log(JSON.stringify({cloudBackupRestoreVerified:verified.verified,tables:Object.keys(verified.tableCounts).length,mediaFiles:verified.mediaFiles}));
    }finally{if(made)await admin.query(`DROP DATABASE ${scratch} WITH (FORCE)`);await admin.end();proxy.stop();}
  }
  if(mode==='cloud-backup'){
    if(plan.phase!=='live')throw Error('Activate and verify the live environment first.');const job=`pimi-live-backup-${plan.id}`,jobFile=ev('live-backup-job-env.json');
    writeFileSync(jobFile,JSON.stringify({...JSON.parse(readFileSync(copy.workerEnvFile,'utf8')),PIMI_RUNTIME:'backup'}),{mode:0o600});
    gcloud(['run','jobs','deploy',job,'--image',plan.image,'--region',config.region,'--cpu','1','--memory','1Gi','--tasks','1','--max-retries','0','--task-timeout','600s','--service-account',worker,'--labels',`app=pimi,purpose=live-backup,run=${plan.id}`,
      '--env-vars-file',jobFile,'--set-secrets',`PIMI_DATABASE_URL=${plan.secretPrefix}-db-url:${plan.secretVersions['db-url'].split('/').at(-1)}`]);
    const execution=gcloud(['run','jobs','execute',job,'--region',config.region,'--wait']);writeFileSync(ev('live-cloud-backup-execution.json'),JSON.stringify(execution),{mode:0o600});plan.backupJob=job;save();console.log(JSON.stringify({cloudOriginBackupJobCompleted:true}));
  }
  if(mode==='phone-check'){
    const proxy=await cloudProxy(),reader=new pg.Client({connectionString:connection(proxy.port),connectionTimeoutMillis:10000,query_timeout:30000});
    try{
      await reader.connect();const sinceFlag=process.argv.indexOf('--since'),since=sinceFlag>=0?process.argv[sinceFlag+1]:plan.upgrade?.completedAt||plan.activatedAt;if(!since||!Number.isFinite(Date.parse(since)))throw Error('Valid activation/check timestamp required.');
      const messages=(await reader.query('SELECT id,direction,participant_role,message_type,recorded_at FROM messages WHERE recorded_at>=$1 ORDER BY recorded_at',[since])).rows;
      const result=[];for(const m of messages){const receipts=(await reader.query('SELECT event_type FROM message_events WHERE message_id=$1 ORDER BY recorded_at',[m.id])).rows.map(r=>r.event_type);
        const operations=(await reader.query('SELECT status,http_status,error_code FROM outbound_operations WHERE message_id=$1',[m.id])).rows;
        result.push({direction:m.direction,role:m.participant_role,type:m.message_type,at:m.recorded_at,receipts,operations});}
      const calls=(await reader.query("SELECT kind,payload->>'stage' AS stage,count(*)::int AS count FROM capture_events WHERE recorded_at>=$1 AND kind=ANY($2::text[]) GROUP BY kind,payload->>'stage'",[since,['model_attempt','voice_stage_attempt','coordination_send_attempt']])).rows;
      const failures=(await reader.query("SELECT kind,payload->>'reason' AS reason,recorded_at FROM capture_events WHERE recorded_at>=$1 AND kind=ANY($2::text[]) ORDER BY id",[since,['coordination_failure','meal_turn_failure','reply_skipped']])).rows;
      const outgoing=(await reader.query("SELECT recorded_at,payload->>'participantRole' AS role,payload->>'part' AS part,length(payload->>'text') AS text_characters,jsonb_array_length(coalesce(payload->'buttons','[]'::jsonb)) AS choices FROM capture_events WHERE recorded_at>=$1 AND kind='coordination_send_attempt' ORDER BY id",[since])).rows;
      let mealPolicySummary:unknown[]=[];
      if((await reader.query("SELECT to_regclass('public.meal_outcome_state') AS relation")).rows[0].relation){
        const rows=(await reader.query('SELECT household_id,revision,records FROM meal_outcome_state WHERE household_id=ANY($1::text[])',[plan.upgrade?.mealHouseholds||[]])).rows;
        if(process.argv.includes('--private-meal-review')){
          const sourceKeys=rows.flatMap(row=>Object.values(row.records as Record<string,any>).filter(r=>r.kind==='outgoing'&&r.role==='owner'&&Date.parse(r.updatedAt)>=Date.parse(since)).map(r=>r.source));
          const conversationReview=process.argv.includes('--private-conversation-review');
          const privateRoles=process.argv.includes('--include-cook')?['owner','cook']:['owner'];
          const inputs=conversationReview?(await reader.query("SELECT event_key,recorded_at,payload->>'householdId' AS household_id,payload->>'participantRole' AS role,payload->'message'->>'type' AS type,payload->'message'->'text'->>'body' AS text FROM capture_events WHERE kind='message_received' AND payload->>'householdId'=ANY($1::text[]) AND payload->>'participantRole'=ANY($3::text[]) AND recorded_at>=$2 ORDER BY id DESC LIMIT 50",[plan.upgrade?.mealHouseholds||[],since,privateRoles])).rows.reverse():(await reader.query("SELECT event_key,recorded_at,payload->'message'->>'type' AS type,payload->'message'->'text'->>'body' AS text FROM capture_events WHERE kind='message_received' AND event_key=ANY($1::text[])",[sourceKeys])).rows;
          const attempts=(await reader.query("SELECT event_key,payload->>'sourceMessageId' AS source,payload->>'purpose' AS purpose,payload->'request'->'input'->0->'content' AS content FROM capture_events WHERE kind='model_attempt' AND recorded_at>=$2 AND payload->>'sourceMessageId'=ANY($1::text[]) ORDER BY id",[inputs.map(i=>`in:${i.event_key}`),since])).rows;
          const modelResults=(await reader.query("SELECT event_key,payload FROM capture_events WHERE kind='model_result' AND event_key=ANY($1::text[]) ORDER BY id",[attempts.map(a=>a.event_key)])).rows;
          const outgoingIds=rows.flatMap(row=>Object.values(row.records as Record<string,any>).filter(r=>r.kind==='outgoing'&&Date.parse(r.updatedAt)>=Date.parse(since)).map(r=>r.id));
          const terminals=(await reader.query("SELECT kind,event_key,recorded_at,payload FROM capture_events WHERE kind=ANY($1::text[]) AND event_key=ANY($2::text[]) ORDER BY id",[['meal_delivery','reply_complete','reply_skipped','meal_turn_failure'],[...outgoingIds,...inputs.map(i=>i.event_key)]])).rows;
          const sendAttempts=(await reader.query("SELECT event_key,recorded_at,payload->>'part' AS part,payload->>'text' AS text,payload->>'feedbackReason' AS feedback_reason FROM capture_events WHERE kind='coordination_send_attempt' AND event_key=ANY($1::text[]) ORDER BY id",[outgoingIds.flatMap(id=>['text','audio','reaction'].map(part=>`${id}:${part}`))])).rows;
          const trace=(source:string)=>attempts.filter(a=>a.source===`in:${source}`).map(a=>{const result=modelResults.find(r=>r.event_key===a.event_key)?.payload;let feedback;try{const body=typeof a.content==='string'?a.content:a.content?.find((c:any)=>c.type==='input_text')?.text;feedback=JSON.parse(body||'{}').feedback;}catch{}return {purpose:a.purpose,feedback,status:result?.status,reason:result?.reason,durationMs:result?.durationMs,text:result?.outputText||result?.text,tools:(result?.agentOutput||result?.output||[]).filter((o:any)=>o.type==='function_call').map((o:any)=>({name:o.name,arguments:o.arguments}))};});
          const review=rows.map(row=>{
            const records=row.records as Record<string,any>,recent=Object.values(records).filter(r=>Date.parse(r.updatedAt)>=Date.parse(since)).sort((a,b)=>Date.parse(a.updatedAt)-Date.parse(b.updatedAt));
            const reply=recent.filter(r=>r.kind==='outgoing'&&r.role==='owner').at(-1);
            const meals=recent.filter(r=>r.kind==='meal'),referenced=records[reply?.mealId];
            if(referenced?.kind==='meal'&&!meals.some(m=>m.id===referenced.id))meals.push(referenced);
            const dishIds=[...new Set(meals.flatMap(m=>m.dishIds))];
            const input=inputs.find(i=>i.event_key===reply?.source);
            const modelTrace=trace(reply?.source);
            const conversationTurns=conversationReview?inputs.filter(i=>i.household_id===row.household_id).map(i=>({input:{role:i.role,type:i.type,text:i.text,at:i.recorded_at},modelTrace:trace(i.event_key),terminal:terminals.filter(t=>t.event_key===i.event_key).map(t=>({kind:t.kind,status:t.payload.status,reason:t.payload.reason,superseded:!!t.payload.supersededBy})),outgoing:recent.filter(o=>o.kind==='outgoing'&&o.source===i.event_key).map(o=>{const attempt=sendAttempts.find(a=>a.event_key===`${o.id}:text`);return {role:o.role,topic:o.topic,mealDate:records[o.mealId]?.date,renderDate:o.renderDate,text:attempt?.text??o.text,speech:o.speech,attemptedParts:sendAttempts.filter(a=>a.event_key.startsWith(`${o.id}:`)).map(a=>({part:a.part,at:a.recorded_at})),...attempt?.feedback_reason?{proposedText:o.text,feedbackReason:attempt.feedback_reason}:{},delivery:terminals.filter(t=>t.kind==='meal_delivery'&&t.event_key===o.id).map(t=>({status:t.payload.status,reason:t.payload.reason,feedbackReason:t.payload.feedbackReason,at:t.recorded_at}))};})})):undefined;
            const attempt=reply&&sendAttempts.find(a=>a.event_key===`${reply.id}:text`),terminal=reply&&terminals.find(t=>t.kind==='meal_delivery'&&t.event_key===reply.id);
            return {revision:Number(row.revision),latestReplyInput:input?{type:input.type,text:input.text,at:input.recorded_at}:null,modelTrace,conversationTurns,meals,dishes:dishIds.map(id=>records[id]),latestReply:reply?{text:attempt?.text??reply.text,choices:attempt?.feedback_reason?[]:reply.choices,reaction:reply.reaction,deliveryStatus:terminal?.payload.status,feedbackReason:attempt?.feedback_reason,updatedAt:reply.updatedAt}:null};
          });
          const path=ev(`live-phone-private-meal-review-${Date.now()}.json`);
          writeFileSync(path,JSON.stringify(review,null,2),{mode:0o600,flag:'wx'});
          console.log(JSON.stringify({privateMealReviewPath:path}));
        }
        const tap=(await reader.query("SELECT payload->'message'->'interactive' AS selection FROM capture_events WHERE kind='message_received' AND recorded_at>=$1 AND payload->'message'->>'type'='interactive' ORDER BY id DESC LIMIT 1",[since])).rows[0]?.selection;
        const choiceId=tap?.button_reply?.id||tap?.list_reply?.id;
        mealPolicySummary=rows.map(row=>{
          const records=row.records as Record<string,any>,recent=Object.values(records).filter(r=>Date.parse(r.updatedAt)>=Date.parse(since)).sort((a,b)=>Date.parse(a.updatedAt)-Date.parse(b.updatedAt));
          const selected=Object.values(records).filter(r=>r.kind==='outgoing').flatMap(r=>r.choices||[]).find(c=>c.id===choiceId),meals=recent.filter(r=>r.kind==='meal');
          return {revision:Number(row.revision),householdSize:records.profile?.householdSize??null,profileUpdatedAt:records.profile?.updatedAt||null,standingChecker:records.profile?.stockChecker||null,occasionCheckers:records.profile?.checkerByOccasion||{},
            latestSelection:choiceId?{knownChoice:!!selected,isDishChoice:!!selected?.dishId,matchesSavedMeal:selected?.dishId?meals.some(m=>m.dishIds.includes(selected.dishId)):null}:null,
            meals:meals.slice(-5).map(m=>({date:m.date,occasion:m.occasion,headcount:m.headcount,needed:m.needed,readiness:m.readiness,cooking:m.cooking,stockChecker:m.stockChecker,stockCheckerBasis:m.stockCheckerBasis,selectedDishCount:m.dishIds.length})),
            choices:recent.filter(r=>r.kind==='outgoing'&&r.choices?.length).slice(-5).map(o=>({role:o.role,count:o.choices.length,offersOwnerCook:o.choices.some((c:any)=>c.value==='owner')&&o.choices.some((c:any)=>c.value==='cook'),allReferenceActiveSavedDishes:o.choices.every((c:any)=>c.dishId&&records[c.dishId]?.kind==='dish'&&records[c.dishId]?.status==='active')}))};
        });
      }
      const evidence={at:new Date().toISOString(),since,messages:result,applicationCalls:calls,outgoing,mealPolicySummary,failures};writeFileSync(ev(`live-phone-check-${Date.now()}.json`),JSON.stringify(evidence,null,2),{mode:0o600});console.log(JSON.stringify(evidence));
    }finally{await reader.end();proxy.stop();}
  }
  if(mode==='token-status'){
    const proxy=await cloudProxy(),reader=new pg.Client({connectionString:connection(proxy.port),connectionTimeoutMillis:10000,query_timeout:30000});
    try{
      await reader.connect();
      const settings=await hostedSettings(reader),check=settings.read().whatsappTokenCheck;
      const revision=(await reader.query("SELECT revision FROM runtime_settings WHERE id='primary'")).rows[0]?.revision;
      console.log(JSON.stringify({at:new Date().toISOString(),settingsRevision:revision,selectedTokenMatchesCheck:isTokenCheck(check)&&check.binding===tokenFingerprint(settings.config()),...tokenCheckView(settings.config(),check,'Asia/Kolkata'),reportedExpiry:check?.expiresAt||null}));
    }finally{await reader.end();proxy.stop();}
  }
  if(mode==='finalize'){
    if(plan.phase!=='live'||!plan.backupJob||!plan.latestBackup)throw Error('Live processing and verified cloud-origin recovery are required.');
    for(const port of [3180,3181,5432])if(await portOpen(port))throw Error('Original laptop service is still listening.');
    const state=await health();if(state.processingPaused!==false||!state.storageReady)throw Error('Hosted service is not active and healthy.');
    const proxy=await cloudProxy(),reader=new pg.Client({connectionString:connection(proxy.port)});await reader.connect();
    try{
      const received=(await reader.query(`SELECT m.participant_role AS role,m.message_type AS type,count(*)::int AS count FROM messages m WHERE m.direction='out' AND m.recorded_at>=$1 AND EXISTS(SELECT 1 FROM message_events e WHERE e.message_id=m.id AND e.event_type IN ('delivered','read','played')) GROUP BY m.participant_role,m.message_type`,[plan.activatedAt])).rows;
      for(const [role,type] of [['owner','text'],['cook','text'],['cook','audio']])if(!received.some(r=>r.role===role&&r.type===type&&r.count>=1))throw Error('Basic hosted phone delivery evidence is incomplete.');
      plan.basicVerifiedAt=new Date().toISOString();plan.localRuntimeStopped=true;plan.basicDeliveries=received;save();console.log(JSON.stringify({fullCutoverComplete:true,basicHostedDeliveryVerified:true,laptopRuntimeStopped:true,origin:plan.origin,metaTokenExpiresAt:plan.metaTokenExpiresAt}));
    }finally{await reader.end();proxy.stop();}
  }
  if(mode==='smoke'){
    await localStopped();if(plan.phase!=='live'||plan.smokeStarted)throw Error('An active live cutover and unused smoke reservation are required.');
    const job=`pimi-live-smoke-${plan.id}`,jobFile=ev('live-smoke-env.json'),workerEnv=JSON.parse(readFileSync(copy.workerEnvFile,'utf8'));
    writeFileSync(jobFile,JSON.stringify({...workerEnv,PIMI_RUNTIME:'live-smoke',PIMI_SMOKE_ID:`live-${plan.id}`}),{mode:0o600});
    gcloud(['run','jobs','deploy',job,'--image',plan.image,'--region',config.region,'--cpu','1','--memory','1Gi','--tasks','1','--max-retries','0','--task-timeout','300s','--service-account',worker,'--labels',`app=pimi,purpose=live-smoke,run=${plan.id}`,
      '--env-vars-file',jobFile,'--set-secrets',`PIMI_DATABASE_URL=${plan.secretPrefix}-db-url:${plan.secretVersions['db-url'].split('/').at(-1)}`]);
    plan.smokeStarted=true;plan.smokeJob=job;save();const execution=gcloud(['run','jobs','execute',job,'--region',config.region,'--wait']);
    writeFileSync(ev('live-smoke-execution.json'),JSON.stringify(execution),{mode:0o600});console.log(JSON.stringify({cloudSmokeJobCompleted:true}));
  }
  if(mode==='smoke-result'){
    const [bytes]=await getStorage(app).bucket(plan.archiveBucket).file(`verification/live-${plan.id}-result.json`).download();const result=JSON.parse(bytes.toString('utf8'));
    writeFileSync(ev('live-smoke-result.json'),JSON.stringify(result,null,2),{mode:0o600});
    const proxy=await cloudProxy(),reader=new pg.Client({connectionString:connection(proxy.port)});await reader.connect();
    try{
      const sends=[];for(const send of result.sends){const statuses=send.messageId?(await reader.query("SELECT payload->'status'->>'status' AS status FROM capture_events WHERE kind='message_status' AND payload->'status'->>'id'=$1 ORDER BY id",[send.messageId])).rows.map(r=>r.status):[];
        sends.push({role:send.role,part:send.part,status:send.status,delivery:statuses});}
      console.log(JSON.stringify({modelCompleted:result.modelCompleted,voiceEncoded:result.voiceEncoded,transcriptionNonempty:result.transcriptionNonempty,modelCalls:result.modelCalls,ttsCalls:result.ttsCalls,sttCalls:result.sttCalls,sends,failure:result.failure}));
    }finally{await reader.end();proxy.stop();}
  }
  if(mode==='status')console.log(JSON.stringify({phase:plan.phase,estimatedMonthly:plan.estimatedMonthly,originalDataCopied:!!plan.created.restored,cutoverStarted:plan.cutoverStarted,origin:plan.origin}));
}catch(error){const e=error as any;writeFileSync(ev(`live-${mode}-error.json`),JSON.stringify({at:new Date().toISOString(),mode,message:e.message,code:e.code,detail:e.detail}),{mode:0o600});console.error(`Live ${mode} did not complete; private evidence retained.`);process.exitCode=1;}
finally{await deleteApp(app);}
