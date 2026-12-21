import {createServer} from 'node:http';
import {connect} from 'node:net';
import {spawn} from 'node:child_process';
import {setTimeout as delay} from 'node:timers/promises';
import {readInternalTls,parseInternalTls} from './internal-tls.ts';
import {CloudGateway} from './cloud-gateway.ts';

function required(name:string):string {const value=process.env[name];if(!value)throw Error(`Missing required cloud setting: ${name}`);return value;}
function port(name:string,fallback:number):number {const value=Number(process.env[name]||fallback);if(!Number.isInteger(value)||value<1||value>65535)throw Error('Invalid cloud port.');return value;}
function runtimeTls(){return process.env.PIMI_TLS_BUNDLE?parseInternalTls(process.env.PIMI_TLS_BUNDLE):readInternalTls(required('PIMI_TLS_BUNDLE_FILE'));}
async function startProxy(connectionName:string,listenPort:number):Promise<()=>Promise<void>> {
  if(!/^[a-z][a-z0-9-]{4,62}:[a-z]+-[a-z]+\d+:[a-z][a-z0-9-]{0,62}$/.test(connectionName))throw Error('Invalid Cloud SQL instance connection.');
  let stopping=false,exited=false;
  const child=spawn(process.env.PIMI_SQL_PROXY_BIN||'/usr/local/bin/cloud-sql-proxy',[
    '--address=127.0.0.1',`--port=${listenPort}`,'--quiet',connectionName],{detached:true,stdio:'ignore'});
  child.once('error',()=>{exited=true;});
  child.once('exit',()=>{exited=true;if(!stopping){console.error('Cloud database connection helper stopped.');process.exit(1);}});
  for(let i=0;i<60&&!exited;i++) {
    const ready=await new Promise<boolean>(resolve=>{
      const socket=connect({host:'127.0.0.1',port:listenPort});
      socket.setTimeout(500);socket.once('connect',()=>{socket.destroy();resolve(true);});
      socket.once('error',()=>{socket.destroy();resolve(false);});socket.once('timeout',()=>{socket.destroy();resolve(false);});
    });
    if(ready)return async()=>{stopping=true;child.kill('SIGTERM');for(let j=0;j<20&&!exited;j++)await delay(100);if(!exited)child.kill('SIGKILL');};
    await delay(500);
  }
  stopping=true;child.kill('SIGTERM');throw Error('Cloud SQL proxy startup did not complete.');
}

process.umask(0o077);
let cleanupOnFailure:(()=>Promise<void>)|undefined;
let startupStep='configuration';
try {
  const mode=required('PIMI_RUNTIME');
  if(mode==='gateway') {
    const bundle=runtimeTls();
    const host=required('PIMI_WORKER_HOST'),internal=port('PIMI_INTERNAL_PORT',8443);
    if(host!==bundle.serverName)throw Error('Worker endpoint does not match its TLS identity.');
    const gateway=new CloudGateway(`https://${host}:${internal}`,bundle,required('PIMI_PUBLIC_BASE_URL')),server=createServer((req,res)=>gateway.handle(req,res));
    server.headersTimeout=15000;server.requestTimeout=60000;
    await new Promise<void>((resolve,reject)=>{server.once('error',reject);server.listen(port('PORT',8080),'0.0.0.0',resolve);});
    console.log('Gateway ready; private worker authentication enabled.');
    let stopping=false;
    const stop=()=>{if(stopping)return;stopping=true;const timer=setTimeout(()=>process.exit(1),8000);server.close(()=>{gateway.close();clearTimeout(timer);process.exit(0);});server.closeIdleConnections();};
    process.on('SIGTERM',stop);process.on('SIGINT',stop);
  } else if(['worker','migrate','backup','verify-backup','synthetic-check','live-smoke'].includes(mode)) {
    const project=required('PIMI_PROJECT_ID');if(!/^[a-z][a-z0-9-]{4,62}$/.test(project))throw Error('Invalid cloud project.');
    const connection=required('PIMI_DATABASE_URL');
    const {backupTarget,createCloudBackup,verifyCloudBackup,cloudBackupIfDue}=await import('./cloud-backup.ts');
    const target=backupTarget(connection).url,proxyPort=port('PIMI_SQL_PROXY_PORT',5433);
    if(Number(target.port||5432)!==proxyPort)throw Error('Database URL does not use the configured proxy.');
    const instance=required('PIMI_CLOUD_SQL_INSTANCE');if(!instance.startsWith(`${project}:`))throw Error('Cloud SQL must belong to the selected project.');
    startupStep='sql_proxy';
    const stopProxy=await startProxy(instance,proxyPort);
    cleanupOnFailure=stopProxy;
    const {initializeApp,applicationDefault}=await import('firebase-admin/app');
    const credential=applicationDefault(),app=initializeApp({projectId:project,credential});
    if(mode==='live-smoke'){const {liveCloudSmoke}=await import('./cloud-live-smoke.ts');const result=await liveCloudSmoke(app,connection);await stopProxy();console.log(JSON.stringify(result));process.exit(0);}
    const {PostgresStore,migrateDatabase}=await import('./postgres.ts');
    if(mode==='migrate') {await migrateDatabase(connection);await stopProxy();console.log('Database migrations verified.');process.exit(0);}
    const {CloudArchive}=await import('./cloud-archive.ts');
    const archive=new CloudArchive(app,required('PIMI_MEDIA_BUCKET'),required('PIMI_ARCHIVE_BUCKET'));
    const bin=process.env.PIMI_POSTGRES_BIN||'/usr/lib/postgresql/18/bin';
    if(mode==='synthetic-check'){const {checkSyntheticCloud}=await import('./cloud-check.ts');const result=await checkSyntheticCloud(app,connection,bin,required('PIMI_MEDIA_BUCKET'),required('PIMI_ARCHIVE_BUCKET'));await stopProxy();console.log(JSON.stringify(result));process.exit(0);}
    if(mode==='backup') {const manifest=await createCloudBackup(connection,bin,archive);await stopProxy();console.log(JSON.stringify({backupCreated:true,tables:Object.keys(manifest.tableCounts).length,mediaFiles:manifest.media.length}));process.exit(0);}
    if(mode==='verify-backup') {const result=await verifyCloudBackup(required('PIMI_BACKUP_MANIFEST'),connection,bin,archive);await stopProxy();console.log(JSON.stringify(result));process.exit(0);}
    startupStep='database_open';const store=await PostgresStore.open(connection);
    const {CloudSettings}=await import('./cloud-settings.ts');
    const {CloudSecrets}=await import('./cloud-secrets.ts');
    const prefix=required('PIMI_SECRET_PREFIX');if(!/^[a-z][a-z0-9-]{0,40}$/.test(prefix))throw Error('Invalid cloud secret namespace.');
    const parents={verifyToken:`projects/${project}/secrets/${prefix}-meta-verify`,appSecret:`projects/${project}/secrets/${prefix}-meta-app`,
      accessToken:`projects/${project}/secrets/${prefix}-meta-access`,azureApiKey:`projects/${project}/secrets/${prefix}-azure`,elevenApiKey:`projects/${project}/secrets/${prefix}-eleven`};
    startupStep='hosted_settings';const settings=await CloudSettings.open(store,new CloudSecrets(credential),parents,connection,process.env,
      process.env.PIMI_BOOTSTRAP_SETTINGS?JSON.parse(process.env.PIMI_BOOTSTRAP_SETTINGS):undefined);
    if(typeof settings.read().processingPaused!=='boolean')throw Error('Hosted processing must be explicitly paused or enabled.');
    startupStep='operator_configuration';const origin=required('PIMI_PUBLIC_BASE_URL');
    if(settings.read().publicBaseUrl!==origin)await settings.update({publicBaseUrl:origin});
    const {getAuth}=await import('firebase-admin/auth');const {OperatorAuth}=await import('./operator-auth.ts');
    const web=JSON.parse(required('PIMI_OPERATOR_WEB_CONFIG'));
    if(web.projectId!==project)throw Error('Operator login must use the selected project.');
    const operator=new OperatorAuth(getAuth(app),origin,required('PIMI_OPERATOR_UIDS').split(',').map(value=>value.trim()).filter(Boolean),web);
    const {configureDurableMedia,mediaDirectory}=await import('./media.ts');const {CloudMedia}=await import('./cloud-media.ts');
    configureDurableMedia(mediaDirectory(),new CloudMedia(app,required('PIMI_MEDIA_BUCKET')));
    startupStep='worker_tls';const bundle=runtimeTls();
    if(bundle.serverName!==required('PIMI_WORKER_HOST'))throw Error('Worker TLS identity differs from discovery.');
    const {installHostedContext}=await import('./hosted-context.ts');const {registerWorkerEndpoint}=await import('./cloud-discovery.ts');
    installHostedContext({settings,store,operator,tls:bundle,
      allowEmptyHousehold:process.env.PIMI_DEPLOYMENT_PURPOSE==='synthetic'&&target.pathname==='/kitchen_staging',
      backup:async()=>{const backup=await cloudBackupIfDue(connection,bin,archive);return backup?{file:backup.database.object,eventCount:backup.tableCounts.capture_events}:undefined;},
      onReady:()=>registerWorkerEndpoint(credential,project,required('PIMI_DNS_ZONE'),bundle.serverName),onStop:stopProxy});
    startupStep='application_start';await import('./main.ts');
  } else throw Error('Unsupported cloud runtime mode.');
} catch(error) {
  const code=(error as {code?:string}).code;
  console.error(JSON.stringify({cloudStartupFailed:true,step:startupStep,...typeof code==='string'&&/^[A-Z0-9_]{1,32}$/.test(code)?{code}:{}}));
  await cleanupOnFailure?.().catch(()=>{});
  process.exit(1);
}
