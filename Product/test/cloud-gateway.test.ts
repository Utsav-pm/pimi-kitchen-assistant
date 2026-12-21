import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createServer,request as httpRequest} from 'node:http';
import {createServer as createSecureServer,request as httpsRequest} from 'node:https';
import type {AddressInfo} from 'node:net';
import {createHmac} from 'node:crypto';
import {mkdtempSync,rmSync,readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createInternalCertificates} from '../scripts/internal-certificates.ts';
import {readInternalTls,parseInternalTls,restoreGatewayContext} from '../src/internal-tls.ts';
import {CloudGateway} from '../src/cloud-gateway.ts';
import {readBody,validSignature} from '../src/webhook.ts';

test('gateway authenticates privately and forwards signed bytes, origin, cookies and response headers unchanged',async t=>{
  const root=mkdtempSync(join(process.env.KITCHEN_TEST_TMPDIR||tmpdir(),'pimi-tls-'));
  const files=createInternalCertificates(root),worker=readInternalTls(files.worker),client=readInternalTls(files.gateway);
  assert.deepEqual(parseInternalTls(readFileSync(files.worker,'utf8')),worker);
  assert.deepEqual(parseInternalTls(readFileSync(files.gateway,'utf8')),client);
  assert.throws(()=>parseInternalTls(JSON.stringify({...client,serverName:'untrusted.example'})),/Invalid internal TLS/);
  assert.throws(()=>parseInternalTls(JSON.stringify({...client,key:worker.key})),/credentials could not be validated/);
  assert.throws(()=>parseInternalTls(' '.repeat(100001)),/Invalid TLS bundle size/);
  let requests=0;
  const backend=createSecureServer({...worker,requestCert:true,rejectUnauthorized:true},(req,res)=>{void(async()=>{
    if(!restoreGatewayContext(req)){res.writeHead(403);res.end();return;}requests++;
    const body=await readBody(req);
    res.writeHead(202,{'Content-Type':'application/json','Cache-Control':'no-store','Set-Cookie':['__session=fixture; HttpOnly','other=fixture']});
    res.end(JSON.stringify({body:body.toString('base64'),valid:validSignature(body,String(req.headers['x-hub-signature-256']),'fixture-secret'),
      host:req.headers.host,origin:req.headers.origin,cookie:req.headers.cookie,spoofed:req.headers['x-pimi-bypass'],path:req.url}));
  })().catch(()=>{res.writeHead(500);res.end();});});
  await new Promise<void>(resolve=>backend.listen(0,'127.0.0.1',resolve));
  const target=`https://127.0.0.1:${(backend.address() as AddressInfo).port}`,gateway=new CloudGateway(target,client,'https://operator.example.test');
  const front=createServer((req,res)=>gateway.handle(req,res));await new Promise<void>(resolve=>front.listen(0,'127.0.0.1',resolve));
  t.after(async()=>{gateway.close();await Promise.all([new Promise<void>(resolve=>front.close(()=>resolve())),new Promise<void>(resolve=>backend.close(()=>resolve()))]);rmSync(root,{recursive:true,force:true});});
  const denied=await new Promise<boolean>(resolve=>{
    const req=httpsRequest(target,{ca:worker.ca,servername:worker.serverName},res=>{res.resume();resolve(res.statusCode!==202);});req.on('error',()=>resolve(true));req.end();
  });assert.equal(denied,true);assert.equal(requests,0);
  const raw=Buffer.from(' { "value" : "पिमी", "spaced": true }\n'),signature=createHmac('sha256','fixture-secret').update(raw).digest('hex');
  const result=await new Promise<{status:number;cookies:string[];body:string}>(resolve=>{
    const req=httpRequest({host:'127.0.0.1',port:(front.address() as AddressInfo).port,path:'/webhook?value=%2F',method:'POST',headers:{
      host:'operator.example.test',origin:'https://operator.example.test',cookie:'__session=owner-cookie','x-hub-signature-256':`sha256=${signature}`,
      'x-pimi-original-host':'forged.example','x-pimi-bypass':'yes',
    }},res=>{let body='';res.on('data',part=>{body+=part;});res.on('end',()=>resolve({status:res.statusCode!,cookies:res.headers['set-cookie']||[],body}));});
    req.end(raw);
  });
  assert.equal(result.status,202);assert.equal(result.cookies.length,2);const body=JSON.parse(result.body);
  assert.equal(body.body,raw.toString('base64'));assert.equal(body.valid,true);assert.equal(body.host,'operator.example.test');
  assert.equal(body.origin,'https://operator.example.test');assert.equal(body.cookie,'__session=owner-cookie');assert.equal(body.spoofed,undefined);
  assert.equal(body.path,'/webhook?value=%2F');assert.equal(requests,1);
  const base=`http://127.0.0.1:${(front.address() as AddressInfo).port}`;
  const forwarded=await fetch(base,{headers:{'x-forwarded-host':'operator.example.test'}}).then(response=>response.json());
  assert.equal(forwarded.host,'operator.example.test');
  for(const value of ['forged.example','operator.example.test, forged.example']) {
    const rejected=await fetch(base,{headers:{'x-forwarded-host':value}}).then(response=>response.json());
    assert.equal(rejected.host,new URL(base).host);
  }
});
