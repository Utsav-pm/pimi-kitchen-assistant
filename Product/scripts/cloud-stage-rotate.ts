// Rehearse pinned private-CA/server/client rotation on owned synthetic staging.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {readFileSync,writeFileSync,existsSync} from 'node:fs';
import {homedir} from 'node:os';
import {join} from 'node:path';
import {randomBytes,X509Certificate} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {createInternalCertificates} from './internal-certificates.ts';

const root=join(homedir(),'.config','gcloud','pimi-deploy'),path=join(root,'staging-plan.json');
if(existsSync(join(root,'live-plan.json'))&&JSON.parse(readFileSync(join(root,'live-plan.json'),'utf8')).cutoverStarted)throw Error('Synthetic rotation cannot act on the live worker.');
const config=JSON.parse(readFileSync(join(root,'bootstrap.json'),'utf8')),plan=JSON.parse(readFileSync(path,'utf8'));
const workerEnv=JSON.parse(readFileSync(join(root,'worker-env.json'),'utf8'));
if(config.projectId!==plan.projectId||workerEnv.PIMI_DEPLOYMENT_PURPOSE!=='synthetic'||!plan.created.workerPool||!plan.created.gateway)throw Error('Owned, deployed synthetic staging required.');
const env={...process.env,CLOUDSDK_CONFIG:root,CLOUDSDK_PYTHON:join(root,'python','bin','python'),CLOUDSDK_PYTHON_SITEPACKAGES:'1'};
function gcloud(args:string[]):any {
  try {return JSON.parse(execFileSync('gcloud',[...args,'--region',config.region,'--project',config.projectId,'--account',config.account,'--format=json','--quiet'],
    {env,encoding:'utf8',stdio:['ignore','pipe','pipe'],timeout:600000})||'null');}
  catch(error){const failure=error as {stdout?:string;stderr?:string};writeFileSync(join(root,'staging-rotation-command-error.json'),JSON.stringify({operation:args.slice(0,3),stdout:failure.stdout,stderr:failure.stderr}),{mode:0o600});throw Error('Staging rotation command failed.');}
}
const worker=gcloud(['run','worker-pools','describe',plan.names.workerPool]),gateway=gcloud(['run','services','describe',plan.names.gateway]);
if(worker.metadata?.labels?.run!==plan.id||gateway.metadata?.labels?.run!==plan.id)throw Error('Resource ownership changed.');
const previous=plan.tlsVersions||{worker:'1',gateway:'1'};
const current=(resource:any)=>resource.spec.template.spec.containers[0].env.find((item:any)=>item.name==='PIMI_TLS_BUNDLE')?.valueFrom?.secretKeyRef?.key;
assert.equal(current(worker),previous.worker);assert.equal(current(gateway),previous.gateway);
const health=async()=>{const response=await fetch(`${workerEnv.PIMI_PUBLIC_BASE_URL}/health`,{signal:AbortSignal.timeout(15000)});if(response.status!==200)throw Error('Staging worker unavailable.');return response.json() as Promise<any>;};
assert.equal((await health()).processingPaused,true);
const token=execFileSync('gcloud',['auth','print-access-token','--account',config.account,'--quiet'],{env,encoding:'utf8',stdio:['ignore','pipe','pipe']}).trim();
const directory=join(root,`stage-rotation-${randomBytes(8).toString('hex')}`),files=createInternalCertificates(directory,'worker.pimi.internal','/opt/homebrew/opt/openssl@3/bin/openssl');
const versions:Record<string,string>={};
for(const role of ['worker','gateway'] as const) {
  const data=readFileSync(files[role]);
  const response=await fetch(`https://secretmanager.googleapis.com/v1/projects/${config.projectId}/secrets/${plan.names.prefix}-${role}-tls:addVersion`,{
    method:'POST',headers:{Authorization:`Bearer ${token}`,'Content-Type':'application/json'},body:JSON.stringify({payload:{data:data.toString('base64')}}),signal:AbortSignal.timeout(60000)});
  const result=await response.json() as any;if(!response.ok)throw Error('New TLS secret version could not be saved.');
  const version=String(result.name).split('/').at(-1)!;if(!/^\d+$/.test(version))throw Error('New TLS version is invalid.');versions[role]=version;
}
writeFileSync(join(root,'staging-rotation-pending.json'),JSON.stringify({previous,versions,directory,complete:false}),{mode:0o600});
const setWorker=(version:string)=>gcloud(['run','worker-pools','update',plan.names.workerPool,'--instances','1','--update-secrets',`PIMI_TLS_BUNDLE=${plan.names.prefix}-worker-tls:${version}`]);
const setGateway=(version:string)=>gcloud(['run','services','update',plan.names.gateway,'--update-secrets',`PIMI_TLS_BUNDLE=${plan.names.prefix}-gateway-tls:${version}`]);
let changed=false;
try {
  changed=true;gcloud(['run','worker-pools','update',plan.names.workerPool,'--instances','0']);await delay(12000);
  setWorker(versions.worker);await delay(12000);
  let transitionStatus:number|null=null;
  try {transitionStatus=(await fetch(`${workerEnv.PIMI_PUBLIC_BASE_URL}/health`,{signal:AbortSignal.timeout(15000)})).status;}catch{}
  setGateway(versions.gateway);
  const after=await health();assert.equal(after.processingPaused,true);
  assert.equal(current(gcloud(['run','worker-pools','describe',plan.names.workerPool])),versions.worker);
  assert.equal(current(gcloud(['run','services','describe',plan.names.gateway])),versions.gateway);
  const old=JSON.parse(readFileSync(join(root,`stage-tls-${plan.id}`,'worker.json'),'utf8')),next=JSON.parse(readFileSync(files.worker,'utf8'));
  assert.equal(new X509Certificate(next.cert).verify(new X509Certificate(old.ca).publicKey),false);
  plan.tlsVersions=versions;writeFileSync(path,JSON.stringify(plan,null,2)+'\n',{mode:0o600});
  const result={at:new Date().toISOString(),tlsRotationVerified:true,newPinnedVersionsReadBack:true,oldCaDoesNotValidateNewCertificate:true,
    transitionHealthStatus:transitionStatus,postRotationHealth:200,processingPaused:true,oldVersionsRetainedForRollback:true};
  writeFileSync(join(root,'staging-rotation-verification.json'),JSON.stringify(result,null,2),{mode:0o600});
  writeFileSync(join(root,'staging-rotation-pending.json'),JSON.stringify({previous,versions,directory,complete:true}),{mode:0o600});console.log(JSON.stringify(result,null,2));
} catch(error) {
  writeFileSync(join(root,'staging-rotation-error.json'),JSON.stringify({message:(error as Error).message}),{mode:0o600});
  if(changed){try{gcloud(['run','worker-pools','update',plan.names.workerPool,'--instances','0']);await delay(12000);setWorker(previous.worker);setGateway(previous.gateway);}catch{console.error('Staging TLS rollback needs operator review.');}}
  console.error('Staging TLS rotation did not complete; previous versions retained and private diagnostics saved.');process.exitCode=1;
}
