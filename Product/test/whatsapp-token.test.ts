import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {TestContext} from 'node:test';
import {createServer} from 'node:http';
import type {AddressInfo} from 'node:net';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {Settings} from '../src/config.ts';
import type {RuntimeConfig} from '../src/config.ts';
import {Journal} from '../src/journal.ts';
import {setupHandler} from '../src/setup.ts';
import {verifyWhatsAppToken,tokenFingerprint,tokenCheckView,isTokenCheck} from '../src/whatsapp-token.ts';
import type {WhatsAppTokenCheck} from '../src/whatsapp-token.ts';
const now=Date.parse('2026-10-09T12:00:00Z'),expires=Date.parse('2026-10-09T14:00:00Z');
const config:RuntimeConfig={accessToken:'fixture-private-token',phoneNumberId:'10001',wabaId:'10002',graphVersion:'v25.0',verifyToken:'verify',appSecret:'a'.repeat(32),allowedSenders:['10000000001']};
const valid=(c:RuntimeConfig):WhatsAppTokenCheck=>({version:1,binding:tokenFingerprint(c),checkedAt:new Date(now).toISOString(),status:'valid',expiryKind:'reported',expiresAt:new Date(expires).toISOString(),reason:null});
const api=(data:Record<string,unknown>={},phone:unknown={id:'10001'}):typeof fetch=>async url=>String(url).includes('debug_token')?Response.json({data:{is_valid:true,expires_at:expires/1000,scopes:['whatsapp_business_messaging'],...data}}):Response.json(phone);

test('verification confirms expiry and configured sender with bounded authenticated requests and no raw token in results',async()=>{
  const paths:string[]=[];const fetcher:typeof fetch=async(url,options)=>{paths.push(String(url));assert.equal(new Headers(options?.headers).get('authorization'),`Bearer ${config.accessToken}`);assert.equal(options?.redirect,'error');assert.ok(options?.signal);return api()(url,options);};
  const result=await verifyWhatsAppToken(config,fetcher,()=>now);assert.deepEqual(result,valid(config));assert.equal(paths.length,2);assert.ok(paths[1].endsWith('/10001?fields=id'));assert.ok(!JSON.stringify(result).includes(config.accessToken));assert.ok(isTokenCheck(result));
});
test('expired and invalid Meta results are distinct and do not attempt sender lookup',async()=>{
  for(const [response,status] of [[Response.json({error:{code:190,error_subcode:463,message:config.accessToken}},{status:401}),'expired'],[Response.json({error:{code:190}},{status:401}),'invalid'],[Response.json({data:{is_valid:false,expires_at:expires/1000}}),'invalid'],[Response.json({data:{is_valid:true,expires_at:now/1000}}),'expired']] as const){
    let calls=0;const result=await verifyWhatsAppToken(config,async()=>{calls++;return response;},()=>now);assert.equal(result.status,status);assert.equal(calls,1);assert.ok(!JSON.stringify(result).includes(config.accessToken));
  }
});
test('no scheduled expiry, missing expiry and malformed expiry are not conflated',async()=>{
  const none=await verifyWhatsAppToken(config,api({expires_at:0}),()=>now);assert.equal(none.status,'valid');assert.equal(none.expiryKind,'none');assert.equal(none.expiresAt,null);
  const unknown=await verifyWhatsAppToken(config,api({expires_at:undefined}),()=>now);assert.equal(unknown.status,'valid');assert.equal(unknown.expiryKind,'unknown');
  for(const expires_at of ['tomorrow',-1,1.5])assert.equal((await verifyWhatsAppToken(config,api({expires_at}),()=>now)).reason,'malformed_response');
});
test('wrong sender, missing messaging permission, unavailable scopes and request failures are rejected safely',async()=>{
  assert.equal((await verifyWhatsAppToken(config,api({}, {id:'99999'}),()=>now)).reason,'wrong_sender');
  assert.equal((await verifyWhatsAppToken(config,api({scopes:[]}),()=>now)).reason,'permission_denied');
  assert.equal((await verifyWhatsAppToken(config,api({scopes:undefined}),()=>now)).status,'unavailable');
  const denied:typeof fetch=async url=>String(url).includes('debug_token')?api()(url):Response.json({error:{code:10}},{status:403});
  assert.equal((await verifyWhatsAppToken(config,denied,()=>now)).reason,'permission_denied');
  const failed=await verifyWhatsAppToken(config,async()=>{throw Error(config.accessToken);},()=>now);assert.equal(failed.status,'unavailable');assert.ok(!JSON.stringify(failed).includes(config.accessToken));
});
test('token expiring during verification is not accepted and display uses current clock with token/sender binding',async()=>{
  let ticks=0;const result=await verifyWhatsAppToken(config,api(),()=>ticks++===0?now:expires);assert.equal(result.status,'expired');
  const before=tokenCheckView(config,valid(config),'Asia/Kolkata',now);assert.equal(before.status,'Verified at last check');assert.match(before.expiry,/7:30/);assert.match(before.expiry,/Asia\/Kolkata/);
  assert.equal(tokenCheckView(config,valid(config),'Asia/Kolkata',expires).status,'Expired');
  assert.equal(tokenCheckView({...config,accessToken:'another'},valid(config),'Asia/Kolkata',now).status,'Not yet verified');
  assert.equal(tokenCheckView({...config,phoneNumberId:'another'},valid(config),'Asia/Kolkata',now).status,'Not yet verified');
  assert.match(tokenCheckView(config,valid(config),'invalid-zone',now).expiry,/UTC/);
  assert.equal(isTokenCheck({...valid(config),token:config.accessToken}),false);
});

async function fixture(t:TestContext){
  const root=mkdtempSync(join(process.env.KITCHEN_TEST_TMPDIR||tmpdir(),'token-save-')),settings=new Settings(root,{WHATSAPP_PHONE_NUMBER_ID:'10001',WHATSAPP_WABA_ID:'10002'}),journal=new Journal(join(root,'events.jsonl'));
  settings.update({allowedSenders:config.allowedSenders,accessToken:config.accessToken,appSecret:config.appSecret});settings.update({whatsappTokenCheck:valid(settings.config())});
  let calls=0,verifier:typeof verifyWhatsAppToken=async c=>valid(c);
  const server=createServer();await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));const port=(server.address() as AddressInfo).port,base=`http://127.0.0.1:${port}`;
  const handler=setupHandler(settings,journal,port,undefined,{now:()=>now,tokenVerifier:async(...args)=>{calls++;return verifier(...args);}});
  server.on('request',(req,res)=>{void handler(req,res).catch(()=>{res.writeHead(500);res.end('failure');});});
  t.after(async()=>{await new Promise<void>(resolve=>server.close(()=>resolve()));journal.close();rmSync(root,{recursive:true,force:true});});
  const page=await(await fetch(base)).text(),csrf=page.match(/name="csrf" value="([^"]+)"/)![1];
  const post=(fields:Record<string,string>,includeOrigin=true)=>fetch(base,{method:'POST',redirect:'manual',headers:includeOrigin?{Origin:base}:{},body:new URLSearchParams({csrf,phone:config.allowedSenders[0],...fields})});
  return {settings,base,post,calls:()=>calls,setVerifier:(next:typeof verifyWhatsAppToken)=>{verifier=next;}};
}
test('setup verifies on save, shows expiry and hides the token and its binding fingerprint',async t=>{
  const f=await fixture(t),response=await f.post({accessToken:'new-private-token'});assert.equal(response.status,303);assert.match(response.headers.get('location')!,/tokenVerified=1/);
  assert.equal(f.settings.config().accessToken,'new-private-token');assert.equal(f.settings.read().whatsappTokenCheck?.binding,tokenFingerprint(f.settings.config()));
  const page=await(await fetch(f.base+response.headers.get('location'))).text();assert.match(page,/Save WhatsApp settings/);assert.match(page,/Verified at last check/);assert.match(page,/7:30/);assert.match(page,/Last checked/);
  assert.ok(!page.includes('new-private-token'));assert.ok(!page.includes(tokenFingerprint(f.settings.config())));
});
test('invalid or unverifiable submission preserves the entire existing configuration and shows the error on setup',async t=>{
  const f=await fixture(t),before=f.settings.read();
  for(const status of ['expired','invalid','unavailable'] as const){f.setVerifier(async c=>({...valid(c),status,reason:status}));
    const r=await f.post({accessToken:'bad-private-token',appSecret:'b'.repeat(32)});assert.match(r.headers.get('location')!,new RegExp(`tokenError=${status}`));assert.deepEqual(f.settings.read(),before);
    const page=await(await fetch(f.base+r.headers.get('location'))).text();assert.match(page,/Existing saved settings were kept/);assert.ok(!page.includes('bad-private-token'));
  }
});
test('blank input preserves verification; same-token submission and saved-token check revalidate without exposing it',async t=>{
  const f=await fixture(t),before=f.settings.read();await f.post({accessToken:''});assert.equal(f.calls(),0);assert.deepEqual(f.settings.read(),before);
  await f.post({accessToken:config.accessToken});assert.equal(f.calls(),1);
  const checked=await f.post({action:'verify_saved_token'});assert.match(checked.headers.get('location')!,/tokenChecked=1/);assert.equal(f.calls(),2);
  f.setVerifier(async c=>({...valid(c),status:'expired',reason:'expired'}));await f.post({action:'verify_saved_token'});
  assert.equal(f.settings.config().accessToken,config.accessToken);assert.equal(f.settings.read().whatsappTokenCheck?.status,'expired');
  const page=await(await fetch(f.base)).text();assert.match(page,/id="token-status">Expired/);
});
test('CSRF/origin failures do not contact Meta and storage failure never reports a successful token save',async t=>{
  const f=await fixture(t);assert.equal((await f.post({accessToken:'new'},false)).status,403);assert.equal((await f.post({accessToken:'new',csrf:'invalid'})).status,403);assert.equal(f.calls(),0);
  const before=f.settings.read();f.settings.update=()=>{throw Error('private-storage-error');};const r=await f.post({accessToken:'new'});
  assert.match(r.headers.get('location')!,/tokenError=save_failed/);assert.deepEqual(f.settings.read(),before);
});
test('a slower verification cannot overwrite a token saved by a newer concurrent request',async t=>{
  const f=await fixture(t);let release!:()=>void,started!:()=>void;const begun=new Promise<void>(resolve=>{started=resolve;});
  f.setVerifier(async c=>{if(c.accessToken==='slow'){started();await new Promise<void>(resolve=>{release=resolve;});}return valid(c);});
  const slow=f.post({accessToken:'slow'});await begun;await f.post({accessToken:'fast'});release();const r=await slow;
  assert.match(r.headers.get('location')!,/tokenError=conflict/);assert.equal(f.settings.config().accessToken,'fast');
  assert.equal(f.settings.read().whatsappTokenCheck?.binding,tokenFingerprint(f.settings.config()));
});
