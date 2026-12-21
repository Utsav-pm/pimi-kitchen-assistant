import assert from 'node:assert/strict';
import {test} from 'node:test';
import {spawn} from 'node:child_process';
import {randomUUID,createHmac} from 'node:crypto';
import {mkdtempSync,writeFileSync,readFileSync,existsSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {setTimeout as delay} from 'node:timers/promises';
import {request as httpsRequest} from 'node:https';
import {loadEnvironment,Settings,privateDirectory} from '../src/config.ts';
import {adminClient,databaseRole} from '../src/local-database.ts';
import {databaseClient,migrateDatabase} from '../src/postgres.ts';
import {createInternalCertificates} from '../scripts/internal-certificates.ts';
import {readInternalTls} from '../src/internal-tls.ts';

test('hosted main starts without research files, ticks while idle, protects private routes and shuts down within grace',{
  skip:process.env.PIMI_CONTAINER_TEST!=='1',timeout:90000,
},async t=>{
  loadEnvironment();const settings=new Settings(privateDirectory()),admin=adminClient();await admin.connect();
  const name=`kitchen_test_${randomUUID().replaceAll('-','')}`,root=mkdtempSync(join(process.env.KITCHEN_TEST_TMPDIR||tmpdir(),'hosted-main-'));
  await admin.query(`CREATE DATABASE ${name} OWNER ${databaseRole}`);const url=new URL(settings.databaseUrl());url.pathname=`/${name}`;
  await migrateDatabase(url.toString());const files=createInternalCertificates(join(root,'tls')),clientTls=readInternalTls(files.gateway);
  const ready=join(root,'ready.json'),configuration=join(root,'config.json');
  writeFileSync(configuration,JSON.stringify({connection:url.toString(),tls:files.worker,ready}),{mode:0o600});
  const child=spawn(process.execPath,['test/support/hosted-worker.ts',configuration],{env:{...process.env,KITCHEN_DATA_DIR:root,PIMI_RUNTIME:'worker',PORT:'0',PIMI_INTERNAL_PORT:'0'},stdio:['ignore','pipe','pipe']});
  let output='';child.stdout.on('data',chunk=>{output+=chunk;});child.stderr.on('data',chunk=>{output+=chunk;});
  const stopped=new Promise<number|null>(resolve=>child.once('close',resolve));
  t.after(async()=>{if(child.exitCode===null){child.kill('SIGKILL');await stopped;}await admin.query(`DROP DATABASE ${name} WITH (FORCE)`);await admin.end();rmSync(root,{recursive:true,force:true});});
  // Cross-architecture CI startup includes TypeScript/module loading; the actual
  // termination acceptance below remains the platform's ten-second limit.
  for(let i=0;i<450&&!existsSync(ready)&&child.exitCode===null;i++)await delay(100);
  assert.ok(existsSync(ready),`Synthetic worker failed to start: ${output}`);
  const ports=JSON.parse(readFileSync(ready,'utf8'));
  const request=(path:string,body?:string,cookie?:string):Promise<{status:number;body:string}>=>new Promise((resolve,reject)=>{
    const req=httpsRequest({host:'127.0.0.1',port:ports.internal,path,servername:clientTls.serverName,ca:clientTls.ca,cert:clientTls.cert,key:clientTls.key,
      method:body?'POST':'GET',headers:{'x-pimi-original-host':'operator.example.test',...(cookie?{cookie}:{}),
        ...(body?{'x-hub-signature-256':`sha256=${createHmac('sha256','synthetic-no-provider-access').update(body).digest('hex')}`}:{})}},res=>{
      let body='';res.on('data',chunk=>{body+=chunk;});res.on('end',()=>resolve({status:res.statusCode!,body}));});req.on('error',reject);req.end(body);
  });
  const before=JSON.parse((await request('/health')).body);await delay(2200);const after=JSON.parse((await request('/health')).body);
  assert.ok(after.workerTicks>before.workerTicks);assert.equal(after.processingPaused,true);
  assert.equal((await request('/')).status,303);assert.equal((await request('/',undefined,'__session=fixture-operator')).status,200);
  assert.equal((await fetch(`http://127.0.0.1:${ports.health}/review`)).status,404);
  const payload=JSON.stringify({object:'whatsapp_business_account',entry:[{id:'10002',changes:[{field:'messages',value:{metadata:{phone_number_id:'10001'},messages:[
    {id:'held-input',from:'10000000001',type:'text',timestamp:String(Math.floor(Date.now()/1000)),text:{body:'Synthetic held input'}}]}}]}]});
  assert.equal((await request('/webhook',payload)).status,200);
  const reader=databaseClient(url.toString());await reader.connect();
  try {
    assert.equal((await reader.query("SELECT count(*)::int n FROM capture_events WHERE kind='message_received'")).rows[0].n,1);
    assert.equal((await reader.query("SELECT count(*)::int n FROM capture_events WHERE kind IN ('model_attempt','coordination_send_attempt')")).rows[0].n,0);
  } finally {await reader.end();}
  const start=Date.now();child.kill('SIGTERM');assert.equal(await stopped,0);assert.ok(Date.now()-start<10000);
});
