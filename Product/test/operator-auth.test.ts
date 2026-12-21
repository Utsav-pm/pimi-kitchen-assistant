import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {TestContext} from 'node:test';
import {createServer,request as httpRequest} from 'node:http';
import type {AddressInfo} from 'node:net';
import type {DecodedIdToken} from 'firebase-admin/auth';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {OperatorAuth} from '../src/operator-auth.ts';
import {Settings} from '../src/config.ts';
import {Journal} from '../src/journal.ts';
import {setupHandler} from '../src/setup.ts';

const origin='https://operator.example.test';
const web={projectId:'demo-pimi',authDomain:'demo-pimi.firebaseapp.com',apiKey:'fixture-browser-api-key',appId:'1:123:web:fixture'};
function claims(uid:string,age=0):DecodedIdToken {
  const now=Math.floor(Date.now()/1000);
  return {uid,sub:uid,aud:'demo-pimi',iss:'https://securetoken.google.com/demo-pimi',iat:now,exp:now+3600,auth_time:now-age,
    email:'fixture@example.test',email_verified:true,firebase:{identities:{},sign_in_provider:'google.com'}};
}
async function fixture(t:TestContext) {
  const root=mkdtempSync(join(process.env.KITCHEN_TEST_TMPDIR||tmpdir(),'pimi-auth-')),settings=new Settings(root,{}),store=new Journal(join(root,'events.jsonl'));
  settings.update({allowedSenders:['10000000001'],accessToken:'private-provider-key'});
  let creates=0,revoked=false;const verificationFlags:boolean[]=[];
  const auth=new OperatorAuth({
    verifyIdToken:async(token,check)=>{verificationFlags.push(check===true);if(token==='invalid')throw Error();return claims(token==='other'?'outsider':'operator',token==='stale'?600:0);},
    verifySessionCookie:async(value,check)=>{verificationFlags.push(check===true);if(value!=='owner-session'||revoked)throw Error();return claims('operator');},
    createSessionCookie:async()=>{creates++;return 'owner-session';},
    revokeRefreshTokens:async uid=>{assert.equal(uid,'operator');revoked=true;},
  },origin,['operator'],web);
  const setup=setupHandler(settings,store,0,undefined,{access:{origin,authorize:req=>auth.authorize(req),csrf:req=>auth.formCsrf(req)},tokenVerifier:async c=>({version:1,binding:(await import('../src/whatsapp-token.ts')).tokenFingerprint(c),checkedAt:new Date().toISOString(),status:'valid',expiryKind:'none',expiresAt:null,reason:null})});
  const server=createServer((req,res)=>{void (async()=>{if(!await auth.handle(req,res))await setup(req,res);})().catch(()=>{res.writeHead(500);res.end();});});
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(async()=>{await new Promise<void>(resolve=>server.close(()=>resolve()));store.close();rmSync(root,{recursive:true,force:true});});
  const url=`http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  // Native HTTP preserves an explicit Host header; fetch normalizes it to the
  // connection URL and would test the wrong-origin rejection on every request.
  const request=(path:string,init:RequestInit={}):Promise<Response>=>new Promise((resolve,reject)=>{
    const headers={host:new URL(origin).host,...Object.fromEntries(new Headers(init.headers))};
    const req=httpRequest(url+path,{method:init.method||'GET',headers},res=>{
      const chunks:Buffer[]=[];res.on('data',chunk=>chunks.push(Buffer.from(chunk)));res.on('error',reject);
      res.on('end',()=>{
        const output=new Headers();for(const [key,value] of Object.entries(res.headers))if(value!==undefined)for(const item of Array.isArray(value)?value:[value])output.append(key,item);
        resolve(new Response(res.statusCode===204?null:Buffer.concat(chunks).toString('utf8'),{status:res.statusCode,headers:output}));
      });
    });req.on('error',reject);req.end(init.body instanceof URLSearchParams?init.body.toString():init.body||undefined);
  });
  const login=async()=>{const response=await request('/auth/login'),text=await response.text();return {csrf:text.match(/data-csrf="([^"]+)"/)![1],cookie:response.headers.get('set-cookie')!.split(';')[0],response};};
  const complete=(proof:Awaited<ReturnType<typeof login>>,idToken='owner',headers:Record<string,string>={})=>request('/auth/session',{method:'POST',
    headers:{origin,cookie:proof.cookie,'content-type':'application/json',...headers},body:JSON.stringify({idToken,csrf:proof.csrf})});
  return {auth,settings,request,login,complete,verificationFlags,creates:()=>creates};
}

test('hosted setup and exports require an operator; login uses only the forwarded session cookie',async t=>{
  const f=await fixture(t);
  for(const path of ['/','/coordination/export','/review/export','/participants','/evidence'])assert.equal((await f.request(path)).status,303);
  const proof=await f.login();assert.match(proof.response.headers.get('set-cookie')!,/HttpOnly; Secure; SameSite=Lax/);
  const result=await f.complete(proof);assert.equal(result.status,204);assert.equal(f.creates(),1);
  const cookie=result.headers.get('set-cookie')!.split(';')[0];assert.equal(cookie,'__session=owner-session');
  const page=await f.request('/',{headers:{cookie}});assert.equal(page.status,200);const html=await page.text();
  assert.ok(html.includes('Sign out of operator sessions'));assert.ok(!html.includes('private-provider-key'));
  assert.equal((await f.request('/',{headers:{cookie:'different_cookie=owner-session'}})).status,303);
  assert.equal((await f.request('/',{headers:{cookie:'__session=owner-session; __session=forged'}})).status,303);
  assert.ok(f.verificationFlags.every(Boolean));
});

test('login rejects cross-origin requests, forged state, unauthorized identities and stale authentication',async t=>{
  const f=await fixture(t),proof=await f.login();
  assert.equal((await f.complete(proof,'owner',{origin:'https://foreign.example'})).status,403);
  assert.equal((await f.complete({...proof,csrf:'forged'})).status,403);
  assert.equal((await f.complete({...proof,cookie:proof.cookie+'tampered'})).status,403);
  assert.equal((await f.complete(proof,'other')).status,403);
  assert.equal((await f.complete(proof,'stale')).status,403);
  assert.equal((await f.complete(proof,'invalid')).status,401);
  assert.equal(f.creates(),0);
  assert.equal((await f.request('/auth/login',{headers:{host:'direct-worker.example'}})).status,403);
});

test('operator mutations retain session-bound CSRF and logout revokes previous sessions',async t=>{
  const f=await fixture(t);await f.complete(await f.login());const cookie='__session=owner-session';
  const page=await f.request('/',{headers:{cookie}}),html=await page.text(),csrf=html.match(/name="csrf" value="([^"]+)"/)![1];
  const update=(token:string,requestOrigin=origin)=>f.request('/',{method:'POST',headers:{cookie,origin:requestOrigin,'content-type':'application/x-www-form-urlencoded'},
    body:new URLSearchParams({csrf:token,phone:'10000000001',accessToken:'new-private-key'})});
  assert.equal((await update('forged')).status,403);assert.equal((await update(csrf,'https://foreign.example')).status,403);
  assert.equal((await update(csrf)).status,303);assert.equal(f.settings.config().accessToken,'new-private-key');
  const logout=await f.request('/auth/logout',{method:'POST',headers:{cookie,origin,'content-type':'application/x-www-form-urlencoded'},body:new URLSearchParams({csrf})});
  assert.equal(logout.status,303);assert.match(logout.headers.get('set-cookie')!,/Max-Age=0/);
  assert.equal((await f.request('/',{headers:{cookie}})).status,303);
});
