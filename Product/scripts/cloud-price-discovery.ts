// Read public regional SKU prices using the approved isolated Google profile.
// No resource provisioning or account identifiers in the printed output.
import {execFileSync} from 'node:child_process';
import {readFileSync,writeFileSync,existsSync,mkdirSync,statSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {join} from 'node:path';
import {homedir} from 'node:os';

const root=join(homedir(),'.config','gcloud','pimi-deploy');
const cache=join(root,'public-price-cache');mkdirSync(cache,{recursive:true,mode:0o700});
const config=JSON.parse(readFileSync(join(root,'bootstrap.json'),'utf8')) as {account:string;projectId:string;region:string};
function gcloud(args:string[]):string {
  try {return execFileSync('gcloud',args,{env:{...process.env,CLOUDSDK_CONFIG:root},encoding:'utf8',stdio:['ignore','pipe','pipe'],timeout:120000}).trim();}
  catch {throw Error('Google pricing setup command did not complete.');}
}
const token=gcloud(['auth','print-access-token','--account',config.account,'--quiet']);
let enabledPricingApi=false;
let operation='service discovery';
async function get(path:string):Promise<any> {
  const cached=join(cache,`${createHash('sha256').update(path).digest('hex')}.json`);
  if(existsSync(cached)&&Date.now()-statSync(cached).mtimeMs<3600000)return JSON.parse(readFileSync(cached,'utf8'));
  let response:Response|undefined;
  let body:any;
  for(let attempt=0;attempt<2;attempt++) {
    try {response=await fetch(`https://cloudbilling.googleapis.com/v1/${path}`,{headers:{Authorization:`Bearer ${token}`,'x-goog-user-project':config.projectId},signal:AbortSignal.timeout(60000)});body=await response.json();break;}
    catch {if(attempt)throw Error(`Public pricing request timed out during ${operation}.`);}
  }
  if(!response)throw Error('Pricing response unavailable.');
  if(!response.ok) {
    const disabled=body.error?.details?.some((detail:any)=>detail.reason==='SERVICE_DISABLED'&&detail.metadata?.service==='cloudbilling.googleapis.com');
    if(disabled&&!enabledPricingApi) {
      enabledPricingApi=true;gcloud(['services','enable','cloudbilling.googleapis.com','--project',config.projectId,'--account',config.account,'--quiet']);return get(path);
    }
    throw Error(`Public price lookup failed with HTTP ${response.status}; reasons: ${(body.error?.details||[]).map((detail:any)=>detail.reason).filter(Boolean).join(',')||'unspecified'}.`);
  }
  writeFileSync(cached,JSON.stringify(body),{mode:0o600});return body;
}
const services: {name:string;displayName:string}[]=[];let page='';
do {const response=await get(`services?${new URLSearchParams({pageSize:'1000',pageToken:page,fields:'services(name,displayName),nextPageToken'})}`);services.push(...response.services);page=response.nextPageToken||'';}while(page);
const selected=services.filter(service=>['Cloud Run','Cloud SQL'].includes(service.displayName));
if(selected.length!==2)throw Error('Expected public services were not found.');
const output:Record<string,unknown>={at:new Date().toISOString(),region:config.region,currency:'USD',basis:'Public regional on-demand prices, excluding credits, tax and negotiated rates.'};
for(const service of selected) {
  const candidates:unknown[]=[];let page='',pageNumber=0;
  do {
    operation=`${service.displayName} page ${++pageNumber}`;
    const response=await get(`${service.name}/skus?${new URLSearchParams({currencyCode:'USD',pageSize:'1000',pageToken:page,
      fields:'skus(skuId,description,serviceRegions,category,pricingInfo),nextPageToken'})}`);
    for(const sku of response.skus||[]) {
      if(sku.category?.usageType!=='OnDemand'||!(sku.serviceRegions?.some((region:string)=>region===config.region||region==='global')||/Mumbai/i.test(sku.description)))continue;
      const relevant=service.displayName==='Cloud Run'?/CPU|Memory/i.test(sku.description):/^Cloud SQL for PostgreSQL: Zonal - (Micro|Small) instance in Mumbai$|storage|capacity|SSD|backup/i.test(sku.description);
      if(!relevant)continue;
      const price=[...sku.pricingInfo||[]].filter(p=>Date.parse(p.effectiveTime)<=Date.now()).sort((a,b)=>Date.parse(b.effectiveTime)-Date.parse(a.effectiveTime))[0];
      if(!price)continue;
      candidates.push({description:sku.description,skuId:sku.skuId,regions:sku.serviceRegions,category:sku.category,
        effectiveTime:price.effectiveTime,unit:price.pricingExpression.usageUnit,baseUnit:price.pricingExpression.baseUnit,
        baseUnitConversionFactor:price.pricingExpression.baseUnitConversionFactor,
        rates:price.pricingExpression.tieredRates.map((rate:any)=>({start:rate.startUsageAmount,price:Number(rate.unitPrice.units||0)+Number(rate.unitPrice.nanos||0)/1e9}))});
    }
    page=response.nextPageToken||'';
  }while(page);
  output[service.displayName]=candidates;
}
writeFileSync(join(root,'regional-price-candidates.json'),JSON.stringify(output,null,2)+'\n',{mode:0o600});
console.log(JSON.stringify(output,null,2));
