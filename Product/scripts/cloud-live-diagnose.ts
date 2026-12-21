// Content-free deployment diagnostics; detailed provider responses stay private.
import {execFileSync} from 'node:child_process';
import {readFileSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {homedir} from 'node:os';
const root=join(homedir(),'.config','gcloud','pimi-deploy'),config=JSON.parse(readFileSync(join(root,'bootstrap.json'),'utf8'));
const env={...process.env,CLOUDSDK_CONFIG:root,CLOUDSDK_PYTHON:join(root,'python','bin','python'),CLOUDSDK_PYTHON_SITEPACKAGES:'1'};
const safe=(s:string)=>s.replace(/\u001b\[[0-9;]*m/g,'').replaceAll(config.projectId,'[project]').replaceAll(config.account,'[account]').replace(/https?:\/\/[^\s]+/g,'[url]').replace(/\b\d{9,}\b/g,'[reference]');
const failure=JSON.parse(readFileSync(join(root,'live-deploy-command-error.json'),'utf8'));
const workerEnv=JSON.parse(readFileSync(join(root,'live-worker-env.json'),'utf8')),document=JSON.parse(workerEnv.PIMI_BOOTSTRAP_SETTINGS);
console.log(JSON.stringify({bootstrapReferences:Object.entries(document.secrets).map(([field,value])=>({field,projectMatches:String(value).split('/')[1]===config.projectId,numericProject:/^\d+$/.test(String(value).split('/')[1]),versionPinned:/\/versions\/[1-9][0-9]*$/.test(String(value))}))}));
console.log(JSON.stringify({operation:failure.args,error:safe(String(failure.stderr).slice(-3000))}));
for(const [label,args] of [['worker',['run','worker-pools','describe','pimi-worker','--region',config.region]],['gateway',['run','services','describe','pimi-gateway','--region',config.region]],['logs',['logging','read','(resource.labels.worker_pool_name="pimi-worker" OR resource.labels.service_name="pimi-gateway")','--freshness','30m','--limit','40']]] as [string,string[]][]){
  const result=JSON.parse(execFileSync('gcloud',[...args,'--project',config.projectId,'--account',config.account,'--format=json','--quiet'],{env,encoding:'utf8',stdio:['ignore','pipe','pipe'],timeout:90000}));
  writeFileSync(join(root,`live-diagnostic-${label}.json`),JSON.stringify(result,null,2),{mode:0o600});
  console.log(JSON.stringify(label==='logs'?{logs:result.filter((r:any)=>r.textPayload||r.jsonPayload?.cloudStartupFailed).map((r:any)=>({at:r.timestamp,...r.textPayload?{message:safe(r.textPayload).slice(0,1400)}:{startupFailed:true,step:r.jsonPayload.step,code:r.jsonPayload.code}}))}:{resource:label,conditions:result.status?.conditions,latestReady:!!result.status?.latestReadyRevisionName}));
}
