import assert from 'node:assert/strict';
import {test} from 'node:test';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createServer} from 'node:http';
import type {AddressInfo} from 'node:net';
import {createHmac} from 'node:crypto';
import {Journal} from '../src/journal.ts';
import {Receiver} from '../src/webhook.ts';

test('paused intake remains durable and resumes once; rejected diagnostic storage is bounded',async t=>{
  const root=mkdtempSync(join(process.env.KITCHEN_TEST_TMPDIR||tmpdir(),'pimi-pause-')),store=new Journal(join(root,'events.jsonl'));
  const config={verifyToken:'fixture',appSecret:'fixture',accessToken:'fixture',phoneNumberId:'10001',wabaId:'10002',graphVersion:'v25.0',allowedSenders:['10000000001']};
  const receiver=new Receiver(store,()=>config);let enabled=false,handled=0;
  receiver.workEnabled=()=>enabled;receiver.diagnosticLimit=2;
  receiver.agentHandler=async event=>{handled++;await store.append({kind:'reply_complete',key:event.key});};
  const server=createServer((req,res)=>{void receiver.handle(req,res);});await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(async()=>{await new Promise<void>(resolve=>server.close(()=>resolve()));store.close();rmSync(root,{recursive:true,force:true});});
  const url=`http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const body=JSON.stringify({object:'whatsapp_business_account',entry:[{id:'10002',changes:[{field:'messages',value:{metadata:{phone_number_id:'10001'},
    messages:[{id:'paused',from:'10000000001',timestamp:String(Math.floor(Date.now()/1000)),type:'text',text:{body:'Synthetic queued input'}}]}}]}]});
  const signed=()=>fetch(url+'/webhook',{method:'POST',headers:{'x-hub-signature-256':`sha256=${createHmac('sha256','fixture').update(body).digest('hex')}`},body});
  assert.equal((await signed()).status,200);await receiver.drain();assert.equal(store.pending().length,1);assert.equal(handled,0);
  for(let i=0;i<8;i++)assert.equal((await fetch(url+'/webhook',{method:'POST',body})).status,401);
  assert.equal(store.events.filter(e=>e.kind==='webhook_diagnostic'&&e.reason==='invalid_signature').length,2);
  enabled=true;await receiver.drain();assert.equal(handled,1);assert.equal(store.pending().length,0);
  await signed();await receiver.drain();assert.equal(handled,1);
});
