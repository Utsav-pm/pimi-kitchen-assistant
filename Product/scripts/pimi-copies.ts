// The two Pimi copies (owner rule, 5 November 2026). Test keeps every existing
// private file and cloud resource name; Jio has its own folder and resources.
import {join} from 'node:path';
import type {CopyName} from './release-ledger.ts';

export type CopyLayout={
  name:CopyName;planFile:string;workerEnvFile:string;gatewayEnvFile:string;secretsFile:string;evidencePrefix:string;
  workerPool:string;gateway:string;workerHost:string;
};

export function copyFromArgs(argv:string[]):CopyName{
  const i=argv.indexOf('--copy'),value=i>=0?argv[i+1]:undefined;
  if(value!=='test'&&value!=='jio')throw Error('Choose the copy explicitly: --copy test or --copy jio.');
  if(argv.filter(a=>a==='--copy').length!==1)throw Error('Give --copy exactly once.');
  return value;
}

export function copyLayout(name:CopyName,root:string,stage:{workerPool:string;gateway:string}):CopyLayout{
  if(name==='test')return {name,planFile:join(root,'live-plan.json'),workerEnvFile:join(root,'live-worker-env.json'),gatewayEnvFile:join(root,'gateway-env.json'),
    secretsFile:join(root,'live-secrets.json'),evidencePrefix:'live',workerPool:stage.workerPool,gateway:stage.gateway,workerHost:'worker.pimi.internal'};
  const dir=join(root,'copies','jio');
  return {name,planFile:join(dir,'plan.json'),workerEnvFile:join(dir,'worker-env.json'),gatewayEnvFile:join(dir,'gateway-env.json'),
    secretsFile:join(dir,'secrets.json'),evidencePrefix:join('copies','jio','evidence'),workerPool:'pimi-worker-jio',gateway:'pimi-gateway-jio',workerHost:'worker-jio.pimi.internal'};
}

// Firebase Hosting site IDs are global; tie Jio's to its private plan ID.
export function jioSiteId(planId:string){if(!/^[a-f0-9]{8}$/.test(planId))throw Error('Invalid Jio plan ID.');return `pimi-jio-${planId}`;}
export const copyLabel=(name:CopyName)=>name==='test'?'Test':'Jio';
