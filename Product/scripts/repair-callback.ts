import { loadEnvironment,privateDirectory,Settings } from '../src/config.ts';
import { Resolver } from 'node:dns/promises';
import { get } from 'node:https';
import { serviceName } from '../src/identity.ts';
loadEnvironment();
if (process.argv[2]!=='--apply-current-tunnel') throw new Error('Explicit --apply-current-tunnel required.');
const settings=new Settings(privateDirectory()),config=settings.config(),base=settings.read().publicBaseUrl;
const root=`https://graph.facebook.com/${config.graphVersion}`;
async function publicHealth(url: string): Promise<boolean> {
  try {
    const response=await fetch(`${url}/health`,{signal:AbortSignal.timeout(12000)});
    return response.ok && (await response.json() as {service:string}).service===serviceName;
  } catch {
    // macOS may cache an earlier NXDOMAIN after a new quick tunnel registers.
    // Resolve directly, but retain the original Host/SNI and normal TLS certificate verification.
    const resolver=new Resolver();resolver.setServers(['1.1.1.1']);
    const hostname=new URL(url).hostname,address=(await resolver.resolve4(hostname))[0];
    return new Promise((resolve,reject)=>{
      const request=get({hostname:address,servername:hostname,headers:{Host:hostname},path:'/health',port:443},response=>{
        let body='';response.on('data',chunk=>{body+=String(chunk);if(body.length>4096)request.destroy(new Error('Invalid health response.'));});
        response.on('end',()=>{try {resolve(response.statusCode===200 && JSON.parse(body).service===serviceName);}catch{resolve(false);}});
      });
      request.on('error',reject);request.setTimeout(12000,()=>request.destroy(new Error('Health timeout.')));
    });
  }
}
async function call(path:string,token:string,form?:URLSearchParams) {
  const response=await fetch(`${root}/${path}`,{method:form?'POST':'GET',headers:{Authorization:`Bearer ${token}`},body:form,signal:AbortSignal.timeout(15000)});
  const body=await response.json() as Record<string,any>;
  if (!response.ok) throw new Error(`Provider request failed: HTTP ${response.status}, code ${Number(body.error?.code || 0)}.`);
  return body;
}
try {
  if (!base || !/^https:\/\/[a-z0-9-]+\.trycloudflare\.com$/.test(base)) throw new Error('Current temporary tunnel missing.');
  if (!await publicHealth(base)) throw new Error('Public receiver health failed.');
  const debug=await call(`debug_token?${new URLSearchParams({input_token:config.accessToken})}`,config.accessToken);
  if (!debug.data?.is_valid || !debug.data.app_id) throw new Error('Access token invalid.');
  const app=String(debug.data.app_id),appToken=`${app}|${config.appSecret}`;
  const existing=await call(`${app}/subscriptions`,appToken);
  const subscription=existing.data?.find((r:any)=>r.object==='whatsapp_business_account');
  const fields=[...new Set(['messages',...(subscription?.fields || []).map((f:any)=>String(f.name))])];
  await call(`${app}/subscriptions`,appToken,new URLSearchParams({object:'whatsapp_business_account',callback_url:`${base}/webhook`,verify_token:config.verifyToken,fields:fields.join(',')}));
  const account=await call(`${config.wabaId}/subscribed_apps`,config.accessToken);
  if (!account.data?.some((r:any)=>String(r.whatsapp_business_api_data?.id)===app)) await call(`${config.wabaId}/subscribed_apps`,config.accessToken,new URLSearchParams());
  const readback=await call(`${app}/subscriptions`,appToken);
  const current=readback.data?.find((r:any)=>r.object==='whatsapp_business_account');
  const verified=current?.active===true && current.callback_url===`${base}/webhook` && current.fields?.some((f:any)=>f.name==='messages');
  console.log(JSON.stringify({at:new Date().toISOString(),callbackApplied:true,verified,unrelatedSubscriptionsPreserved:true}));
  if (!verified) process.exitCode=1;
} catch(error) {console.error(error instanceof Error && !('cause' in error)?error.message:'Callback repair failed; inspect saved settings.');process.exitCode=1;}
