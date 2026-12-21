// Bounded staging setup; credentials and resource inventories stay private.
import {execFileSync,spawn} from 'node:child_process';
import {readFileSync,writeFileSync,existsSync,mkdirSync,chmodSync} from 'node:fs';
import {randomBytes,createHash} from 'node:crypto';
import {createServer,connect} from 'node:net';
import type {AddressInfo} from 'node:net';
import {setTimeout as delay} from 'node:timers/promises';
import pg from 'pg';
import {createInternalCertificates} from './internal-certificates.ts';
import {migrateDatabase} from '../src/postgres.ts';
import {homedir} from 'node:os';
import {join} from 'node:path';

const root=join(homedir(),'.config','gcloud','pimi-deploy');
const config=JSON.parse(readFileSync(join(root,'bootstrap.json'),'utf8')) as {account:string;projectId:string;region:string};
const env={...process.env,CLOUDSDK_CONFIG:root,CLOUDSDK_PYTHON:join(root,'python','bin','python'),CLOUDSDK_PYTHON_SITEPACKAGES:'1',DOCKER_CONFIG:join(homedir(),'.colima','pimi-tools','docker')};
function gcloud(args:string[]):any {
  try {
    const predefinedRole=args[0]==='iam'&&args[1]==='roles'&&args[2]==='describe'&&args[3]?.startsWith('roles/');
    const result=execFileSync('gcloud',[...args,...(predefinedRole?[]:['--project',config.projectId]),'--account',config.account,'--format=json','--quiet'],{env,encoding:'utf8',stdio:['ignore','pipe','pipe'],timeout:args[0]==='run'&&args.includes('deploy')?600000:180000});
    return result.trim()?JSON.parse(result):undefined;
  } catch(error) {
    const failure=error as {stdout?:string;stderr?:string;status?:number};
    writeFileSync(join(root,'staging-command-error.json'),JSON.stringify({operation:args.slice(0,3),exitStatus:failure.status,stdout:failure.stdout,stderr:failure.stderr}),{mode:0o600});
    throw Error(`Staging command failed: ${args.slice(0,3).join(' ')}. Private diagnostics retained.`);
  }
}
const mode=process.argv[2];
const livePlan=join(root,'live-plan.json');
if(existsSync(livePlan)&&JSON.parse(readFileSync(livePlan,'utf8')).cutoverStarted&&!['status','open-login'].includes(mode||''))throw Error('Live cutover has started; use live operations, not synthetic staging tooling.');
if(!['preflight','plan','create-base','configure','deploy','hosting','verify','check-job','open-login','status'].includes(mode||''))throw Error('Choose preflight, plan, create-base, configure, deploy, hosting, verify, check-job, open-login or status.');
const planPath=join(root,'staging-plan.json');
type Plan={id:string;region:string;projectId:string;pricedAt:string;estimatedMonthly:number;quote:Record<string,number>;names:Record<string,string>;created:Record<string,boolean>;sqlOperation?:string;image?:string;imageLocalId?:string;tlsVersions?:{worker:string;gateway:string}};
const save=(plan:Plan)=>writeFileSync(planPath,JSON.stringify(plan,null,2)+'\n',{mode:0o600});
if(mode==='plan') {
  const prices=JSON.parse(readFileSync(join(root,'regional-price-candidates.json'),'utf8'));
  if(prices.region!==config.region||prices.currency!=='USD')throw Error('A matching regional price lookup is required.');
  const find=(service:string,description:string)=>{
    const matches=prices[service].filter((row:any)=>row.description===description);
    if(matches.length!==1||matches[0].rates.length!==1)throw Error('Ambiguous regional price.');return matches[0];
  };
  const seconds=730*3600;
  const worker=seconds*(find('Cloud Run','Worker Pools CPU in asia-south1').rates[0].price+find('Cloud Run','Worker Pools Memory in asia-south1').rates[0].price);
  const gateway=seconds*(find('Cloud Run','Services Min Instance CPU (Request-based billing)').rates[0].price+.5*find('Cloud Run','Services Min Instance Memory (Request-based billing)').rates[0].price)+12100*(.000024-.0000025);
  const sqlCompute=730*find('Cloud SQL','Cloud SQL for PostgreSQL: Zonal - Micro instance in Mumbai').rates[0].price;
  const storage=find('Cloud SQL','Cloud SQL for PostgreSQL: Zonal - Standard storage in Mumbai');
  const sqlStorage=10*seconds*storage.rates[0].price/(storage.baseUnitConversionFactor/2**30);
  const quote={worker,gateway,sqlCompute,sqlStorage,otherServicesReserve:15};const total=Object.values(quote).reduce((sum,value)=>sum+value,0);
  if(!Number.isFinite(total)||total<=0||total>75)throw Error('Quoted configuration exceeds the approved monthly ceiling or is invalid.');
  if(!existsSync(planPath)) {
    const id=randomBytes(4).toString('hex'),prefix=`pimi-stage-${id}`;
    const plan:Plan={id,projectId:config.projectId,region:config.region,pricedAt:prices.at,estimatedMonthly:+total.toFixed(2),quote,created:{},names:{
      prefix,instance:prefix,network:prefix,workerSubnet:`pimi-worker-${id}`,gatewaySubnet:`pimi-gateway-${id}`,zone:prefix,
      workerSa:`pimi-w-${id}`,gatewaySa:`pimi-g-${id}`,maintainerSa:`pimi-m-${id}`,
      mediaBucket:`${config.projectId}-media-${id}`,archiveBucket:`${config.projectId}-archive-${id}`,repository:`pimi-stage-${id}`,
      workerPool:'pimi-worker',gateway:'pimi-gateway'}};
    save(plan);
  }
  console.log(JSON.stringify({stagingPlanReady:true,region:config.region,estimatedMonthlyBeforeFreeAllowances:+total.toFixed(2),
    normalSharedRunAllowancePotential:5.22,otherServicesReserve:15,approvedCeiling:75,taxAndExternalProvidersExcluded:true,quote},null,2));
} else if(['create-base','configure','deploy','hosting','verify','check-job','open-login','status'].includes(mode||'')) {
  const plan=JSON.parse(readFileSync(planPath,'utf8')) as Plan;
  if(plan.projectId!==config.projectId||plan.region!==config.region||plan.estimatedMonthly>75)throw Error('Staging plan does not match the approved setup.');
  if(mode==='create-base'&&(!Number.isFinite(Date.parse(plan.pricedAt))||Date.now()-Date.parse(plan.pricedAt)>86400000))throw Error('Refresh the regional quote before provisioning.');
  const token=execFileSync('gcloud',['auth','print-access-token','--account',config.account,'--quiet'],{env,encoding:'utf8',stdio:['ignore','pipe','pipe']}).trim();
  const api=async(url:string,method='GET',body?:object)=>{
    const response=await fetch(url,{method,headers:{Authorization:`Bearer ${token}`,'Content-Type':'application/json','x-goog-user-project':config.projectId},
      body:body?JSON.stringify(body):undefined,signal:AbortSignal.timeout(60000)});
    const result=await response.json() as any;
    if(!response.ok){writeFileSync(join(root,'staging-api-error.json'),JSON.stringify({http:response.status,status:result.error?.status,message:result.error?.message}),{mode:0o600});throw Error(`Staging API request failed with HTTP ${response.status}.`);}
    return result;
  };
  const once=(key:string,args:string[])=>{if(!plan.created[key]){gcloud(args);plan.created[key]=true;save(plan);}};
  if(mode==='create-base') {
    if(!plan.created.instance) {
      const result=await api(`https://sqladmin.googleapis.com/sql/v1beta4/projects/${config.projectId}/instances`,'POST',{
        name:plan.names.instance,region:config.region,databaseVersion:'POSTGRES_18',settings:{tier:'db-f1-micro',edition:'ENTERPRISE',availabilityType:'ZONAL',
          dataDiskType:'PD_SSD',dataDiskSizeGb:'10',storageAutoResize:false,userLabels:{app:'pimi',purpose:'synthetic',run:plan.id},
          ipConfiguration:{ipv4Enabled:true,authorizedNetworks:[],sslMode:'ENCRYPTED_ONLY'},
          backupConfiguration:{enabled:true,startTime:'03:00'},databaseFlags:[{name:'log_statement',value:'none'},{name:'log_min_error_statement',value:'panic'},
            {name:'log_parameter_max_length_on_error',value:'0'},{name:'log_error_verbosity',value:'terse'}]}});
      plan.created.instance=true;plan.sqlOperation=result.name;save(plan);
    }
    once('network',['compute','networks','create',plan.names.network,'--subnet-mode','custom']);
    once('workerSubnet',['compute','networks','subnets','create',plan.names.workerSubnet,'--network',plan.names.network,'--region',config.region,'--range','10.42.0.0/26']);
    once('gatewaySubnet',['compute','networks','subnets','create',plan.names.gatewaySubnet,'--network',plan.names.network,'--region',config.region,'--range','10.42.1.0/26']);
    once('firewall',['compute','firewall-rules','create',`${plan.names.prefix}-gateway`,'--network',plan.names.network,'--direction','INGRESS','--action','ALLOW','--rules','tcp:8443','--source-ranges','10.42.1.0/26']);
    once('zone',['dns','managed-zones','create',plan.names.zone,'--dns-name','pimi.internal.','--visibility','private','--networks',plan.names.network,'--description','Pimi synthetic worker discovery']);
    for(const key of ['mediaBucket','archiveBucket'])once(key,['storage','buckets','create',`gs://${plan.names[key]}`,'--location',config.region,'--uniform-bucket-level-access','--public-access-prevention']);
    once('repository',['artifacts','repositories','create',plan.names.repository,'--repository-format','docker','--location',config.region,'--description','Pimi private staging image']);
    for(const key of ['workerSa','gatewaySa','maintainerSa'])once(key,['iam','service-accounts','create',plan.names[key],'--display-name',`Pimi staging ${key}`]);
  }
  if(mode==='configure') {
    const worker=`${plan.names.workerSa}@${config.projectId}.iam.gserviceaccount.com`,gateway=`${plan.names.gatewaySa}@${config.projectId}.iam.gserviceaccount.com`;
    const authRole=`pimiStageAuth${plan.id}`,dnsRole=`pimiStageDns${plan.id}`;
    once('authRole',['iam','roles','create',authRole,'--title','Pimi operator sessions','--permissions','firebaseauth.users.get,firebaseauth.users.update,firebaseauth.users.createSession','--stage','GA']);
    once('dnsRole',['iam','roles','create',dnsRole,'--title','Pimi worker discovery','--permissions','dns.resourceRecordSets.list,dns.resourceRecordSets.create,dns.resourceRecordSets.delete,dns.resourceRecordSets.update,dns.changes.create,dns.changes.get','--stage','GA']);
    for(const [key,role] of [['workerSql','roles/cloudsql.client'],['workerAuth',`projects/${config.projectId}/roles/${authRole}`]])once(key,
      ['projects','add-iam-policy-binding',config.projectId,'--member',`serviceAccount:${worker}`,'--role',role,'--condition=None']);
    if(!plan.created.workerDns) {
      const policy=gcloud(['dns','managed-zones','get-iam-policy',plan.names.zone]);
      const role=`projects/${config.projectId}/roles/${dnsRole}`;
      policy.bindings=policy.bindings||[];let binding=policy.bindings.find((item:any)=>item.role===role);
      if(!binding){binding={role,members:[]};policy.bindings.push(binding);}
      if(!binding.members.includes(`serviceAccount:${worker}`))binding.members.push(`serviceAccount:${worker}`);
      const file=join(root,'stage-dns-policy.json');writeFileSync(file,JSON.stringify(policy),{mode:0o600});
      gcloud(['dns','managed-zones','set-iam-policy',plan.names.zone,'--policy-file',file]);plan.created.workerDns=true;save(plan);
    }
    for(const bucket of ['mediaBucket','archiveBucket'])for(const role of ['roles/storage.objectCreator','roles/storage.objectViewer'])once(`${bucket}-${role}`,
      ['storage','buckets','add-iam-policy-binding',`gs://${plan.names[bucket]}`,'--member',`serviceAccount:${worker}`,'--role',role]);
    const secretsPath=join(root,'staging-secrets.json');
    if(!existsSync(secretsPath))writeFileSync(secretsPath,JSON.stringify({admin:randomBytes(24).toString('hex'),app:randomBytes(24).toString('hex'),verify:randomBytes(32).toString('hex'),meta:randomBytes(32).toString('hex')}),{mode:0o600,flag:'wx'});
    const secrets=JSON.parse(readFileSync(secretsPath,'utf8')) as Record<string,string>;
    const tls=join(root,`stage-tls-${plan.id}`);if(!existsSync(tls))createInternalCertificates(tls,'worker.pimi.internal','/opt/homebrew/opt/openssl@3/bin/openssl');
    const payloads:Record<string,string>={
      'meta-verify':secrets.verify,'meta-app':secrets.meta,'meta-access':'synthetic-no-provider-access',azure:'synthetic-no-provider-access',eleven:'synthetic-no-provider-access',
      'db-url':`postgresql://kitchen_stage_app:${secrets.app}@127.0.0.1:5433/kitchen_staging`,
      'worker-tls':readFileSync(join(tls,'worker.json'),'utf8'),'gateway-tls':readFileSync(join(tls,'gateway.json'),'utf8'),
    };
    for(const [suffix,value] of Object.entries(payloads)) {
      const name=`${plan.names.prefix}-${suffix}`;
      once(`secret-${suffix}`,['secrets','create',name,'--replication-policy','automatic']);
      if(!plan.created[`version-${suffix}`]){await api(`https://secretmanager.googleapis.com/v1/projects/${config.projectId}/secrets/${name}:addVersion`,'POST',{payload:{data:Buffer.from(value).toString('base64')}});plan.created[`version-${suffix}`]=true;save(plan);}
      const member=suffix==='gateway-tls'?gateway:worker;
      once(`access-${suffix}`,['secrets','add-iam-policy-binding',name,'--member',`serviceAccount:${member}`,'--role','roles/secretmanager.secretAccessor']);
      if(['meta-verify','meta-app','meta-access','azure','eleven'].includes(suffix))once(`rotate-${suffix}`,
        ['secrets','add-iam-policy-binding',name,'--member',`serviceAccount:${worker}`,'--role','roles/secretmanager.secretVersionAdder']);
    }
    const sqlBase=`https://sqladmin.googleapis.com/sql/v1beta4/projects/${config.projectId}`;
    for(let i=0;i<60;i++){const current=await api(`${sqlBase}/instances/${plan.names.instance}`);if(current.state==='RUNNABLE')break;if(i===59)throw Error('Cloud SQL provisioning is still incomplete.');await delay(10000);}
    const wait=async(operation:any)=>{for(let i=0;i<90;i++){const result=await api(`${sqlBase}/operations/${operation.name}`);if(result.status==='DONE'){if(result.error)throw Error('Cloud SQL operation failed.');return;}await delay(2000);}throw Error('Cloud SQL operation did not finish.');};
    if(!plan.created.adminPassword){await wait(await api(`${sqlBase}/instances/${plan.names.instance}/users?name=postgres`,'PUT',{password:secrets.admin}));plan.created.adminPassword=true;save(plan);}
    if(!plan.created.database){await wait(await api(`${sqlBase}/instances/${plan.names.instance}/databases`,'POST',{name:'kitchen_staging'}));plan.created.database=true;save(plan);}
    if(!plan.created.schema) {
      const binaryDir=join(root,'bin');mkdirSync(binaryDir,{recursive:true,mode:0o700});const binary=join(binaryDir,'cloud-sql-proxy');
      const expected='47c56cc88acd3250ac90b7ad063532cc22a8cca9dd0896012a2a60d1eab4c159';
      if(!existsSync(binary)){const response=await fetch('https://storage.googleapis.com/cloud-sql-connectors/cloud-sql-proxy/v2.26.0/cloud-sql-proxy.darwin.arm64');if(!response.ok)throw Error('Proxy download failed.');const bytes=Buffer.from(await response.arrayBuffer());if(createHash('sha256').update(bytes).digest('hex')!==expected)throw Error('Proxy checksum mismatch.');writeFileSync(binary,bytes,{mode:0o700,flag:'wx'});}
      if(createHash('sha256').update(readFileSync(binary)).digest('hex')!==expected)throw Error('Unexpected existing proxy binary.');chmodSync(binary,0o700);
      const listener=createServer();await new Promise<void>(resolve=>listener.listen(0,'127.0.0.1',resolve));const port=(listener.address() as AddressInfo).port;await new Promise<void>(resolve=>listener.close(()=>resolve()));
      const proxy=spawn(binary,['--address=127.0.0.1',`--port=${port}`,'--quiet','--credentials-file',join(root,'application_default_credentials.json'),`${config.projectId}:${config.region}:${plan.names.instance}`],{stdio:'ignore'});
      try {
        for(let i=0;i<60;i++){const ready=await new Promise<boolean>(resolve=>{const socket=connect({host:'127.0.0.1',port});socket.once('connect',()=>{socket.destroy();resolve(true);});socket.once('error',()=>resolve(false));});if(ready)break;await delay(500);}
        const connection=`postgresql://postgres:${secrets.admin}@127.0.0.1:${port}/kitchen_staging`;
        await migrateDatabase(connection);const client=new pg.Client({connectionString:connection});await client.connect();
        try {
          const role=await client.query("SELECT 1 FROM pg_roles WHERE rolname='kitchen_stage_app'");
          if(!role.rowCount)await client.query(`CREATE ROLE kitchen_stage_app LOGIN PASSWORD '${secrets.app}' NOSUPERUSER NOCREATEDB NOCREATEROLE`);
          await client.query('GRANT CONNECT ON DATABASE kitchen_staging TO kitchen_stage_app');
          await client.query('GRANT USAGE ON SCHEMA public TO kitchen_stage_app');
          await client.query('GRANT SELECT,INSERT,UPDATE ON ALL TABLES IN SCHEMA public TO kitchen_stage_app');
          await client.query('GRANT USAGE,SELECT ON ALL SEQUENCES IN SCHEMA public TO kitchen_stage_app');
          await client.query('REVOKE INSERT,UPDATE ON schema_migrations FROM kitchen_stage_app');
        } finally {await client.end();}
        plan.created.schema=true;save(plan);
      } finally {proxy.kill('SIGTERM');}
    }
    const web=JSON.parse(readFileSync(join(root,'operator-web-config.json'),'utf8')),operator=JSON.parse(readFileSync(join(root,'operator-identity.json'),'utf8'));
    const secret=(suffix:string)=>`projects/${config.projectId}/secrets/${plan.names.prefix}-${suffix}/versions/1`;
    const common={PIMI_PROJECT_ID:config.projectId,PIMI_WORKER_HOST:'worker.pimi.internal',PIMI_INTERNAL_PORT:'8443',PIMI_PUBLIC_BASE_URL:`https://${config.projectId}.web.app`};
    const workerEnv={...common,PIMI_RUNTIME:'worker',PIMI_DEPLOYMENT_PURPOSE:'synthetic',PIMI_CLOUD_SQL_INSTANCE:`${config.projectId}:${config.region}:${plan.names.instance}`,
      PIMI_MEDIA_BUCKET:plan.names.mediaBucket,PIMI_ARCHIVE_BUCKET:plan.names.archiveBucket,PIMI_DNS_ZONE:plan.names.zone,PIMI_SECRET_PREFIX:plan.names.prefix,
      PIMI_PUBLIC_BASE_URL:`https://${config.projectId}.web.app`,PIMI_OPERATOR_UIDS:operator.uid,PIMI_OPERATOR_WEB_CONFIG:JSON.stringify(web),
      WHATSAPP_PHONE_NUMBER_ID:'10001',WHATSAPP_WABA_ID:'10002',PIMI_BOOTSTRAP_SETTINGS:JSON.stringify({metadata:{allowedSenders:['10000000001'],pendingCookPhone:'10000000002',pendingCookIsTest:true,processingPaused:true},
        secrets:{verifyToken:secret('meta-verify'),appSecret:secret('meta-app'),accessToken:secret('meta-access'),azureApiKey:secret('azure'),elevenApiKey:secret('eleven')}})};
    writeFileSync(join(root,'worker-env.json'),JSON.stringify(workerEnv,null,2),{mode:0o600});
    writeFileSync(join(root,'gateway-env.json'),JSON.stringify({...common,PIMI_RUNTIME:'gateway'},null,2),{mode:0o600});
    plan.created.configuration=true;save(plan);
  }
  if(mode==='deploy') {
    if(!plan.created.configuration)throw Error('Complete staging configuration first.');
    const image=`${config.region}-docker.pkg.dev/${config.projectId}/${plan.names.repository}/pimi:staging`;
    const docker=(args:string[])=>{
      try {return execFileSync(process.execPath,['scripts/container-runtime.ts','docker',...args],{env,encoding:'utf8',stdio:['ignore','pipe','pipe'],timeout:600000});}
      catch(error){const failure=error as {stdout?:string;stderr?:string};writeFileSync(join(root,'staging-image-error.json'),JSON.stringify({stdout:failure.stdout,stderr:failure.stderr}),{mode:0o600});throw Error('Private staging image operation failed.');}
    };
    const localImageId=docker(['image','inspect','pimi-runtime:firebase','--format','{{.Id}}']).trim();
    if(!plan.created.image||plan.imageLocalId!==localImageId) {
      // Recheck the exact local image before its first private publication.
      execFileSync(process.execPath,['scripts/audit-runtime-image.ts','pimi-runtime:firebase'],{env,stdio:'inherit',timeout:120000});
      gcloud(['auth','configure-docker',`${config.region}-docker.pkg.dev`]);
      docker(['tag','pimi-runtime:firebase',image]);docker(['push',image]);
      const described=gcloud(['artifacts','docker','images','describe',image]);
      const digest=described.image_summary?.digest;
      if(typeof digest!=='string'||!/^sha256:[a-f0-9]{64}$/.test(digest))throw Error('Private image digest could not be verified.');
      if(plan.created.workerPool){
        const existing=gcloud(['run','worker-pools','describe',plan.names.workerPool,'--region',config.region]);
        if(existing.metadata?.labels?.run!==plan.id)throw Error('Worker ownership changed before rollout.');
        gcloud(['run','worker-pools','update',plan.names.workerPool,'--region',config.region,'--instances','0']);await delay(12000);
      }
      plan.image=`${image.slice(0,image.lastIndexOf(':'))}@${digest}`;plan.imageLocalId=localImageId;plan.created.image=true;
      plan.created.workerPool=false;plan.created.gateway=false;save(plan);
    }
    if(!plan.image)throw Error('A verified private image is required.');
    const tlsVersions=plan.tlsVersions||{worker:'1',gateway:'1'};
    if(!/^\d+$/.test(tlsVersions.worker)||!/^\d+$/.test(tlsVersions.gateway))throw Error('Pinned TLS secret versions required.');
    const worker=`${plan.names.workerSa}@${config.projectId}.iam.gserviceaccount.com`,gateway=`${plan.names.gatewaySa}@${config.projectId}.iam.gserviceaccount.com`;
    const owned=(resource:any)=>String(resource?.metadata?.labels?.run||resource?.labels?.run||'')===plan.id;
    if(!plan.created.workerPool) {
      const existing=gcloud(['run','worker-pools','list','--region',config.region]).find((item:any)=>String(item.metadata?.name||item.name).split('/').at(-1)===plan.names.workerPool);
      if(existing&&!owned(existing))throw Error('An unrecognized worker pool already uses the selected name.');
      gcloud(['run','worker-pools','deploy',plan.names.workerPool,'--image',plan.image,'--region',config.region,'--instances','1','--cpu','1','--memory','1Gi',
        '--service-account',worker,'--network',plan.names.network,'--subnet',plan.names.workerSubnet,'--labels',`app=pimi,purpose=synthetic,run=${plan.id}`,
        '--env-vars-file',join(root,'worker-env.json'),'--set-secrets',`PIMI_DATABASE_URL=${plan.names.prefix}-db-url:1,PIMI_TLS_BUNDLE=${plan.names.prefix}-worker-tls:${tlsVersions.worker}`]);
      plan.created.workerPool=true;save(plan);
    }
    if(!plan.created.gateway) {
      const existing=gcloud(['run','services','list','--region',config.region]).find((item:any)=>String(item.metadata?.name||item.name).split('/').at(-1)===plan.names.gateway);
      if(existing&&!owned(existing))throw Error('An unrecognized gateway already uses the selected name.');
      gcloud(['run','deploy',plan.names.gateway,'--image',plan.image,'--region',config.region,'--cpu','1','--memory','512Mi','--concurrency','80',
        '--min-instances','1','--max-instances','1','--timeout','60','--cpu-throttling','--allow-unauthenticated','--service-account',gateway,
        '--network',plan.names.network,'--subnet',plan.names.gatewaySubnet,'--vpc-egress','private-ranges-only','--labels',`app=pimi,purpose=synthetic,run=${plan.id}`,
        '--env-vars-file',join(root,'gateway-env.json'),'--set-secrets',`PIMI_TLS_BUNDLE=${plan.names.prefix}-gateway-tls:${tlsVersions.gateway}`,
        '--startup-probe','httpGet.path=/health,httpGet.port=8080,periodSeconds=10,timeoutSeconds=5,failureThreshold=24',
        '--liveness-probe','httpGet.path=/health,httpGet.port=8080,periodSeconds=30,timeoutSeconds=5,failureThreshold=3']);
      plan.created.gateway=true;save(plan);
    }
    console.log(JSON.stringify({stagingWorkerAndGatewayDeployed:true,processingRemainsPaused:true,liveCallbackChanged:false}));
  }
  if(mode==='open-login') {
    if(!plan.created.hosting)throw Error('Hosting must be deployed first.');
    execFileSync('open',[`https://${config.projectId}.web.app/auth/login`],{stdio:'ignore',timeout:10000});
    console.log(JSON.stringify({operatorLoginOpened:true,browserAcceptance:'pending'}));
  }
  if(mode==='check-job') {
    if(!plan.created.workerPool||!plan.image)throw Error('Deploy the staging worker first.');
    const name=plan.names.checkJob||`${plan.names.prefix}-check`;plan.names.checkJob=name;save(plan);
    const existing=gcloud(['run','jobs','list','--region',config.region]).find((item:any)=>String(item.metadata?.name||item.name).split('/').at(-1)===name);
    if(existing&&existing.metadata?.labels?.run!==plan.id)throw Error('An unrecognized maintenance job uses the selected name.');
    const jobEnv={...JSON.parse(readFileSync(join(root,'worker-env.json'),'utf8')),PIMI_RUNTIME:'synthetic-check'};
    const file=join(root,'check-job-env.json');writeFileSync(file,JSON.stringify(jobEnv),{mode:0o600});
    gcloud(['run','jobs','deploy',name,'--image',plan.image,'--region',config.region,'--cpu','1','--memory','1Gi','--tasks','1','--max-retries','0','--task-timeout','300s',
      '--service-account',`${plan.names.workerSa}@${config.projectId}.iam.gserviceaccount.com`,'--labels',`app=pimi,purpose=synthetic,run=${plan.id}`,
      '--env-vars-file',file,'--set-secrets',`PIMI_DATABASE_URL=${plan.names.prefix}-db-url:1`]);
    plan.created.checkJob=true;save(plan);
    const execution=gcloud(['run','jobs','execute',name,'--region',config.region,'--wait']);
    writeFileSync(join(root,'staging-check-execution.json'),JSON.stringify(execution),{mode:0o600});
    console.log(JSON.stringify({syntheticCloudCheckJobCompleted:true}));
  }
  if(mode==='hosting') {
    if(!plan.created.gateway)throw Error('Deploy the staging gateway before Hosting.');
    const releases=await api(`https://firebasehosting.googleapis.com/v1beta1/sites/${config.projectId}/releases?pageSize=1`);
    if(releases.releases?.length&&!plan.created.hosting)throw Error('An existing Hosting release needs review before replacement.');
    const firebaseEnv:NodeJS.ProcessEnv={...env,GOOGLE_APPLICATION_CREDENTIALS:join(root,'application_default_credentials.json'),
      GOOGLE_CLOUD_QUOTA_PROJECT:config.projectId,XDG_CONFIG_HOME:join(root,'firebase-config')};delete firebaseEnv.FIREBASE_TOKEN;
    try {
      execFileSync('firebase',['deploy','--only','hosting','--project',config.projectId,'--config',join(process.cwd(),'firebase.json'),'--json','--non-interactive'],
        {env:firebaseEnv,cwd:root,encoding:'utf8',stdio:['ignore','pipe','pipe'],timeout:180000});
    } catch(error){const failure=error as {stdout?:string;stderr?:string};writeFileSync(join(root,'staging-hosting-error.json'),JSON.stringify({stdout:failure.stdout,stderr:failure.stderr}),{mode:0o600});throw Error('Hosting deployment did not complete; private diagnostics retained.');}
    plan.created.hosting=true;save(plan);console.log(JSON.stringify({firebaseHostingDeployed:true}));
  }
  if(mode==='verify') {
    const worker=gcloud(['run','worker-pools','describe',plan.names.workerPool,'--region',config.region]);
    const gateway=gcloud(['run','services','describe',plan.names.gateway,'--region',config.region]);
    const dns=gcloud(['dns','record-sets','list','--zone',plan.names.zone,'--name','worker.pimi.internal.','--type','A']);
    writeFileSync(join(root,'staging-runtime-state.json'),JSON.stringify({worker,gateway,dns}),{mode:0o600});
    const bases=[gateway.status?.url,...(plan.created.hosting?[`https://${config.projectId}.web.app`]:[])];
    const results=[];
    for(const base of bases) {
      if(typeof base!=='string'||!base.startsWith('https://'))throw Error('Gateway address is unavailable.');
      const request=(path:string,headers?:Record<string,string>)=>fetch(`${base}${path}`,{headers,redirect:'manual',signal:AbortSignal.timeout(60000)});
      const first=await request('/health'),before=await first.json() as any;await delay(2100);
      const second=await request('/health'),after=await second.json() as any;
      const privatePage=await request('/review'),forged=await request('/review',{cookie:'__session=invalid'}),login=await request('/auth/login');
      const result={surface:base===gateway.status?.url?'direct_gateway':'firebase_hosting',health:first.status,storage:after.storage,
        processingPaused:after.processingPaused===true,idleTicksAdvance:after.workerTicks>before.workerTicks,
        privateRouteStatus:privatePage.status,forgedSessionStatus:forged.status,loginStatus:login.status,
        secureLoginCookie:!!login.headers.get('set-cookie')?.includes('__session=login.')&&!!login.headers.get('set-cookie')?.includes('Secure')};
      results.push(result);
    }
    const result={at:new Date().toISOString(),privateDnsPublished:dns.length===1&&dns[0].rrdatas?.length===1,results};
    writeFileSync(join(root,'staging-verification.json'),JSON.stringify(result,null,2),{mode:0o600});console.log(JSON.stringify(result,null,2));
    if(!result.privateDnsPublished||results.some(row=>row.health!==200||!row.processingPaused||!row.idleTicksAdvance||row.privateRouteStatus!==(row.surface==='firebase_hosting'?303:403)||row.forgedSessionStatus!==(row.surface==='firebase_hosting'?303:403)||
      (row.surface==='firebase_hosting'&&(row.loginStatus!==200||!row.secureLoginCookie))))throw Error('Staging runtime verification failed.');
  }
  const instance=plan.created.instance?await api(`https://sqladmin.googleapis.com/sql/v1beta4/projects/${config.projectId}/instances/${plan.names.instance}`):undefined;
  console.log(JSON.stringify({stagingBase:plan.created,sqlState:instance?.state,databaseVersion:instance?.databaseVersion,tier:instance?.settings?.tier,
    estimatedMonthlyBeforeFreeAllowances:plan.estimatedMonthly,applicationDeploymentStarted:!!(plan.created.workerPool||plan.created.gateway)},null,2));
} else {
gcloud(['services','enable','run.googleapis.com','sqladmin.googleapis.com','storage.googleapis.com','secretmanager.googleapis.com',
  'compute.googleapis.com','dns.googleapis.com','artifactregistry.googleapis.com','cloudbuild.googleapis.com']);
const tiers=gcloud(['sql','tiers','list']);
const roles:Record<string,string[]>={};
for(const role of ['roles/secretmanager.secretAccessor','roles/secretmanager.secretVersionAdder','roles/storage.objectCreator',
  'roles/storage.objectViewer','roles/firebaseauth.admin','roles/cloudsql.client','roles/dns.admin']) {
  roles[role]=gcloud(['iam','roles','describe',role]).includedPermissions;
}
const inventory={sql:gcloud(['sql','instances','list']),workers:gcloud(['run','worker-pools','list','--region',config.region]),
  services:gcloud(['run','services','list','--region',config.region]),buckets:gcloud(['storage','buckets','list']),
  networks:gcloud(['compute','networks','list']),zones:gcloud(['dns','managed-zones','list'])};
const micro=tiers.find((tier:any)=>tier.tier==='db-f1-micro');
writeFileSync(join(root,'staging-preflight.json'),JSON.stringify({at:new Date().toISOString(),region:config.region,micro,roles,inventory},null,2)+'\n',{mode:0o600});
console.log(JSON.stringify({preflightCompleted:true,region:config.region,microTierAvailable:!!micro,
  existingSqlInstances:inventory.sql.length,existingWorkers:inventory.workers.length,existingRunServices:inventory.services.length,
  existingBuckets:inventory.buckets.length,roleDefinitionsVerified:Object.keys(roles).length},null,2));
}
