// Project-scoped spend alerts and read-only staging operations verification.
import {execFileSync} from 'node:child_process';
import {readFileSync,writeFileSync} from 'node:fs';
import {homedir} from 'node:os';
import {join} from 'node:path';
import {initializeApp,applicationDefault,deleteApp} from 'firebase-admin/app';
import {getAuth} from 'firebase-admin/auth';

const root=join(homedir(),'.config','gcloud','pimi-deploy');
const config=JSON.parse(readFileSync(join(root,'bootstrap.json'),'utf8'));
const plan=JSON.parse(readFileSync(join(root,'staging-plan.json'),'utf8'));
if(plan.projectId!==config.projectId||plan.region!==config.region)throw Error('Approved staging profile required.');
const env={...process.env,CLOUDSDK_CONFIG:root,CLOUDSDK_PYTHON:join(root,'python','bin','python'),CLOUDSDK_PYTHON_SITEPACKAGES:'1'};
function gcloud(args:string[]):any {
  try {const value=execFileSync('gcloud',[...args,'--project',config.projectId,'--account',config.account,'--format=json','--quiet'],{env,encoding:'utf8',stdio:['ignore','pipe','pipe'],timeout:120000});return value.trim()?JSON.parse(value):undefined;}
  catch(error){const failure=error as {stdout?:string;stderr?:string};writeFileSync(join(root,'staging-operations-command-error.json'),JSON.stringify({operation:args.slice(0,3),stdout:failure.stdout,stderr:failure.stderr}),{mode:0o600});throw Error('Operations command failed; private diagnostics retained.');}
}
const token=execFileSync('gcloud',['auth','print-access-token','--account',config.account,'--quiet'],{env,encoding:'utf8',stdio:['ignore','pipe','pipe'],timeout:30000}).trim();
async function api(url:string,method='GET',body?:object) {
  const response=await fetch(url,{method,headers:{Authorization:`Bearer ${token}`,'x-goog-user-project':config.projectId,'Content-Type':'application/json'},
    body:body?JSON.stringify(body):undefined,signal:AbortSignal.timeout(60000)});
  const result=await response.json() as any;return {status:response.status,ok:response.ok,result};
}
let step='budget_api';
try {
  gcloud(['services','enable','billingbudgets.googleapis.com']);
  const linked=gcloud(['billing','projects','describe',config.projectId]);
  if(!linked.billingEnabled||!/^billingAccounts\/[A-Z0-9-]+$/.test(linked.billingAccountName))throw Error('Active linked billing required.');
  const account=gcloud(['billing','accounts','describe',linked.billingAccountName.slice('billingAccounts/'.length)]);
  const project=gcloud(['projects','describe',config.projectId]),projectResource=`projects/${project.projectNumber}`;
  console.log(JSON.stringify({billingCurrency:account.currencyCode||'not exposed'}));
  const budgetBase=`https://billingbudgets.googleapis.com/v1/${linked.billingAccountName}/budgets`;
  const budgets:any[]=[];let page='';
  do {const listed=await api(`${budgetBase}?${new URLSearchParams({pageSize:'100',pageToken:page})}`);if(!listed.ok)throw Error(`Budget listing failed with HTTP ${listed.status}.`);budgets.push(...listed.result.budgets||[]);page=listed.result.nextPageToken||'';}while(page);
  const displayName=`Pimi staging allocation ${plan.id}`,existing=budgets.filter(item=>item.displayName===displayName);
  if(existing.length>1)throw Error('Ambiguous staging budget.');
  let budget=existing[0],conversion=1,currency='USD',amount=75;
  if(!budget) {
    const payload=(currencyCode:string,value:number)=>({displayName,budgetFilter:{projects:[projectResource],calendarPeriod:'MONTH',creditTypesTreatment:'EXCLUDE_ALL_CREDITS'},
      amount:{specifiedAmount:{currencyCode,units:String(Math.floor(value)),nanos:Math.round((value%1)*1e9)}},notificationsRule:{disableDefaultIamRecipients:false,enableProjectLevelRecipients:true},thresholdRules:[{thresholdPercent:.5},{thresholdPercent:.8},{thresholdPercent:1},{thresholdPercent:1,spendBasis:'FORECASTED_SPEND'}]});
    let created=await api(budgetBase,'POST',payload(currency,amount));
    if(!created.ok&&created.status===400&&(account.currencyCode==='INR'||/INR/.test(String(created.result.error?.message)))) {
      currency='INR';step='billing_currency_conversion';
      const services=await api('https://cloudbilling.googleapis.com/v1/services?pageSize=1000&fields=services(name,displayName)');
      if(!services.ok)throw Error('Public pricing service discovery failed.');
      const service=services.result.services?.find((item:any)=>item.displayName==='Cloud Run');if(!service)throw Error('Cloud Run tariff source unavailable.');
      const rates=await api(`https://cloudbilling.googleapis.com/v1/${service.name}/skus?currencyCode=INR&pageSize=1&fields=skus(pricingInfo(currencyConversionRate,effectiveTime))`);
      const rate=rates.result.skus?.[0]?.pricingInfo?.filter((item:any)=>Date.parse(item.effectiveTime)<=Date.now()).at(-1);
      conversion=Number(rate?.currencyConversionRate);if(!rates.ok||!Number.isFinite(conversion)||conversion<=0||conversion>1000)throw Error('Verified billing-currency conversion unavailable.');
      amount=Math.floor(75*conversion*100)/100;created=await api(budgetBase,'POST',payload(currency,amount));
    }
    if(!created.ok){writeFileSync(join(root,'staging-budget-error.json'),JSON.stringify(created),{mode:0o600});throw Error(`Budget creation failed with HTTP ${created.status}.`);}
    budget=created.result;
    writeFileSync(join(root,'staging-budget.json'),JSON.stringify({budget,conversion,currency,amount,usdAuthorization:75}),{mode:0o600});
  }
  const readback=await api(`https://billingbudgets.googleapis.com/v1/${budget.name}`);if(!readback.ok)throw Error('Budget readback failed.');budget=readback.result;
  if(budget.budgetFilter?.projects?.length!==1||![projectResource,`projects/${config.projectId}`].includes(budget.budgetFilter.projects[0])||budget.budgetFilter.creditTypesTreatment!=='EXCLUDE_ALL_CREDITS'||budget.notificationsRule?.disableDefaultIamRecipients===true||budget.notificationsRule?.enableProjectLevelRecipients!==true)throw Error('Budget scope or notification settings differ.');
  step='operations_inventory';
  const worker=gcloud(['run','worker-pools','describe',plan.names.workerPool,'--region',config.region]);
  const gateway=gcloud(['run','services','describe',plan.names.gateway,'--region',config.region]);
  const sql=gcloud(['sql','instances','describe',plan.names.instance]);
  const buckets=[];
  for(const name of [plan.names.mediaBucket,plan.names.archiveBucket]){
    const description=gcloud(['storage','buckets','describe',`gs://${name}`]);
    const policy=gcloud(['storage','buckets','get-iam-policy',`gs://${name}`]);
    buckets.push({description,policy});
  }
  const logs=gcloud(['logging','read',`resource.type="cloud_run_job" AND resource.labels.job_name="${plan.names.checkJob}"`,'--freshness','30d','--limit','50']);
  const summaries=logs.map((entry:any)=>{if(entry.jsonPayload?.syntheticCloudCheck)return entry.jsonPayload;try{return JSON.parse(entry.textPayload||'null');}catch{return undefined;}}).filter((item:any)=>item?.syntheticCloudCheck===true);
  const allowed=['syntheticCloudCheck','restrictedDatabaseRole','exclusiveWorkerOwnership','coldMediaHashVerified','duplicateUploadPreserved','monoOpusVerified','archiveRepeatVerified','backupTables','backupMedia'];
  const check=summaries[0]?Object.fromEntries(allowed.map(key=>[key,summaries[0][key]])):undefined;
  if(!check||Object.values(check).some(value=>typeof value!=='boolean'&&typeof value!=='number'))throw Error('Completed cloud check result was not found.');
  writeFileSync(join(root,'staging-operations-inventory.json'),JSON.stringify({worker,gateway,sql,buckets,logs}),{mode:0o600});
  const publicPrincipalsAbsent=buckets.every(({policy})=>!(policy.bindings||[]).some((binding:any)=>binding.members?.some((member:string)=>['allUsers','allAuthenticatedUsers'].includes(member))));
  const bucketControls=buckets.every(({description})=>description.public_access_prevention==='enforced'&&description.uniform_bucket_level_access===true);
  const workerLimits=worker.spec?.template?.spec?.containers?.[0]?.resources?.limits,gatewayLimits=gateway.spec?.template?.spec?.containers?.[0]?.resources?.limits;
  console.log(JSON.stringify({bucketControls,workerLimits,gatewayLimits,workerScaling:worker.spec?.manualInstanceCount,
    gatewayMin:gateway.spec?.template?.metadata?.annotations?.['autoscaling.knative.dev/minScale'],gatewayMax:gateway.spec?.template?.metadata?.annotations?.['autoscaling.knative.dev/maxScale']}));
  if(!bucketControls)throw Error('Bucket prevention or uniform access could not be verified.');
  if(!publicPrincipalsAbsent||sql.settings.tier!=='db-f1-micro'||sql.settings.dataDiskSizeGb!=='10'||sql.settings.ipConfiguration.authorizedNetworks?.length)throw Error('Staging storage allocation or privacy differs.');
  process.env.GOOGLE_APPLICATION_CREDENTIALS=join(root,'application_default_credentials.json');process.env.GOOGLE_CLOUD_QUOTA_PROJECT=config.projectId;
  const app=initializeApp({projectId:config.projectId,credential:applicationDefault()});let googleIdentityLinked=false;
  try {const identity=JSON.parse(readFileSync(join(root,'operator-identity.json'),'utf8'));const user=await getAuth(app).getUser(identity.uid);googleIdentityLinked=user.emailVerified&&user.providerData.some(provider=>provider.providerId==='google.com');}finally {await deleteApp(app);}
  const requests=gcloud(['logging','read',`resource.type="cloud_run_revision" AND resource.labels.service_name="${plan.names.gateway}" AND httpRequest.requestUrl:* AND NOT httpRequest.requestUrl:"/health"`,'--freshness','24h','--limit','100']);
  const routes=requests.flatMap((entry:any)=>{try{const path=new URL(entry.httpRequest.requestUrl).pathname;if(!['/','/auth/session','/review','/coordination'].includes(path))return [];return [{path,status:entry.httpRequest.status,method:entry.httpRequest.requestMethod,at:entry.timestamp}];}catch{return [];}});
  const session=routes.find((entry:any)=>entry.path==='/auth/session'&&entry.status===204);
  const consoleAccepted=!!session&&routes.some((entry:any)=>entry.path==='/'&&entry.status===200&&Date.parse(entry.at)>=Date.parse(session.at));
  writeFileSync(join(root,'operator-browser-verification.json'),JSON.stringify({at:new Date().toISOString(),googleIdentityLinked,sessionCreated:!!session,consoleAccepted,routes},null,2),{mode:0o600});
  const amountRead=budget.amount.specifiedAmount;
  const result={at:new Date().toISOString(),monthlyBudget:{currency:amountRead.currencyCode,amount:Number(amountRead.units||0)+Number(amountRead.nanos||0)/1e9,
    thresholds:budget.thresholdRules.map((rule:any)=>({fraction:rule.thresholdPercent,basis:rule.spendBasis||'CURRENT_SPEND'})),grossBeforeCredits:true,defaultBillingRecipients:true,hardSpendingCap:false},
    privateBuckets:true,bucketControls,workerLimits,gatewayLimits,sqlTier:sql.settings.tier,sqlStorageGiB:Number(sql.settings.dataDiskSizeGb),sqlEncryptedOnly:sql.settings.ipConfiguration.sslMode==='ENCRYPTED_ONLY',
    sqlAutomatedBackup:sql.settings.backupConfiguration.enabled===true,syntheticCheck:check,googleOperatorIdentityLinked:googleIdentityLinked,
    browserSessionCreated:!!session,authenticatedConsoleResponseVerified:consoleAccepted};
  writeFileSync(join(root,'staging-operations-verification.json'),JSON.stringify(result,null,2),{mode:0o600});console.log(JSON.stringify(result,null,2));
} catch(error) {
  writeFileSync(join(root,'staging-operations-error.json'),JSON.stringify({step,message:(error as Error).message}),{mode:0o600});
  console.error(`Staging operations verification incomplete during ${step}; private diagnostics retained.`);process.exitCode=1;
}
