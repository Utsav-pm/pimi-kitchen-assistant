import assert from 'node:assert/strict';
import {test} from 'node:test';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setImmediate as flush} from 'node:timers/promises';
import {Journal} from '../src/journal.ts';
import {ParticipantRoles} from '../src/participants.ts';
import {sendTyping,sendRead} from '../src/meta.ts';
import {AgentView} from '../src/agent-view.ts';
import {reviewRef} from '../src/review.ts';
import {TypingActivity,typingRefreshMs,typingMaximumMs} from '../src/typing.ts';
import {Receiver} from '../src/webhook.ts';
import type {RuntimeConfig} from '../src/config.ts';

const config:RuntimeConfig={verifyToken:'verify',appSecret:'secret',accessToken:'test-key',phoneNumberId:'10001',wabaId:'10002',graphVersion:'v25.0',allowedSenders:['10000000001']};
test('typing uses read/text payload and accepts success without creating an outgoing message',async()=>{
  const result=await sendTyping(config,'wamid.test',async(url,init)=>{
    assert.equal(String(url),'https://graph.facebook.com/v25.0/10001/messages');
    assert.deepEqual(JSON.parse(String(init?.body)),{messaging_product:'whatsapp',status:'read',message_id:'wamid.test',typing_indicator:{type:'text'}});
    return new Response('{"success":true}',{status:200});
  });assert.equal(result.status,'accepted');assert.equal(result.messageId,undefined);
  assert.equal((await sendTyping(config,'bad-id',async()=>{throw new Error('Must not fetch');})).status,'failed');
  assert.equal((await sendTyping(config,'wamid.test',async()=>new Response('{"messages":[{"id":"not-typing"}]}'))).status,'unknown');
  assert.equal((await sendTyping(config,'wamid.test',async()=>new Response('{"error":{"code":190}}',{status:401}))).errorCode,190);
});

test('per-input read payload has no typing indicator and preserves provider failure/timeout outcomes',async()=>{
  const result=await sendRead(config,'wamid.read',async(_url,init)=>{
    assert.deepEqual(JSON.parse(String(init?.body)),{messaging_product:'whatsapp',status:'read',message_id:'wamid.read'});
    return new Response('{"success":true}');
  });assert.equal(result.status,'accepted');assert.equal(result.messageId,undefined);
  assert.equal((await sendRead(config,'invalid',async()=>{throw Error('Must not fetch');})).status,'failed');
  assert.equal((await sendRead(config,'wamid.read',async()=>new Response('{"error":{"code":190,"error_subcode":463}}',{status:401}))).errorSubcode,463);
  assert.equal((await sendRead(config,'wamid.read',async()=>new Response('{}'))).status,'unknown');
  assert.equal((await sendRead(config,'wamid.read',async()=>{throw new DOMException('Timed out','TimeoutError');})).reason,'timeout');
});

test('read receipts cover each eligible input once across batches/replans and survive restart without replay',async t=>{
  const root=mkdtempSync(join(tmpdir(),'pimi-read-')),path=join(root,'events.jsonl'),store=new Journal(path);
  const stores=new Set([store]);
  let now=Math.floor(Date.now()/1000)*1000;const roles=new ParticipantRoles(store,()=>config,()=>now);await roles.initialize();await roles.bindCook('10000000002',true);
  const reads:string[]=[],typing:string[]=[];
  const activity=new TypingActivity(roles,async(_c,id)=>{typing.push(id);return {status:'accepted'};},async(_c,id)=>{reads.push(id);return {status:'accepted',httpStatus:200};});
  t.after(async()=>{await activity.close();for(const s of stores)await s.close();rmSync(root,{recursive:true,force:true});});
  const receive=async(id:string,from=config.allowedSenders[0],type='text')=>{const message={id,from,type,timestamp:String(Math.floor(now/1000)),text:{body:'fixture'}};
    return store.append({kind:'message_received',key:id,phoneNumberId:config.phoneNumberId,message,...roles.stamp(message)});};
  const first=await receive('wamid.first'),second=await receive('wamid.second'),cook=await receive('wamid.cook','10000000002');
  const stop=activity.begin(first);activity.acknowledge([first,second]);activity.acknowledge([first,second,cook]);await flush();
  assert.deepEqual(reads,['wamid.first','wamid.second','wamid.cook']);assert.deepEqual(typing,['wamid.first']);
  now+=typingRefreshMs;activity.tick();await flush();assert.equal(typing.length,2);assert.equal(reads.length,3);stop();
  const completed=await receive('wamid.completed');await store.append({kind:'reply_complete',key:completed.key});
  const invalid=await receive('wamid.location',config.allowedSenders[0],'location');
  activity.acknowledge([completed,invalid,{...first,participantBinding:'foreign'},{...first,wake:{}},{...first,key:'stale',message:{...(first.message as object),timestamp:'0'}}]);await flush();assert.equal(reads.length,3);
  const summary=new AgentView(store,roles).summary();assert.equal(summary.readReceipts.length,3);
  assert.equal(summary.readReceipts[1].message,reviewRef('message',`in:${second.key}`));assert.equal(summary.readReceipts[1].status,'accepted');
  const noResult=await receive('wamid.interrupted');await store.append({kind:'read_receipt_attempt',key:`${noResult.key}:read`,sourceKey:noResult.key,householdId:noResult.householdId});
  await activity.close();await store.close();stores.delete(store);
  const reopened=new Journal(path),freshRoles=new ParticipantRoles(reopened,()=>config,()=>now);
  stores.add(reopened);
  const fresh=new TypingActivity(freshRoles,async()=>{throw Error('No typing expected');},async()=>{throw Error('No read replay expected');});
  fresh.acknowledge([first,second,cook,noResult]);await fresh.close();
  assert.equal(reopened.events.filter(e=>e.kind==='read_receipt_attempt').length,4);
  assert.equal(reopened.events.filter(e=>e.kind==='read_receipt_result').length,3);
  assert.equal(new AgentView(reopened,freshRoles).summary().readReceipts.at(-1)?.status,'attempted');
});

test('read failure is isolated and ending typing does not cancel a pending per-input receipt',async t=>{
  const root=mkdtempSync(join(tmpdir(),'pimi-read-lifecycle-')),store=new Journal(join(root,'events.jsonl'));
  const roles=new ParticipantRoles(store,()=>config);await roles.initialize();let finishRead:()=>void=()=>{};
  const activity=new TypingActivity(roles,async()=>({status:'accepted'}),async(_c,id,_f,signal)=>{
    if(id==='wamid.failure')throw Error('Network failure');
    assert.equal(signal,undefined);await new Promise<void>(resolve=>{finishRead=resolve;});return {status:'accepted'};
  });
  t.after(async()=>{finishRead();await activity.close();await store.close();rmSync(root,{recursive:true,force:true});});
  const receive=async(id:string)=>{const message={id,from:config.allowedSenders[0],type:'text',timestamp:String(Math.floor(Date.now()/1000))};
    return store.append({kind:'message_received',key:id,phoneNumberId:config.phoneNumberId,message,...roles.stamp(message)});};
  const failure=await receive('wamid.failure'),pending=await receive('wamid.pending');
  const stop=activity.begin(pending);activity.acknowledge([failure,pending]);await flush();stop();
  await store.append({kind:'reply_complete',key:pending.key}); // Processing can finish while feedback is outstanding.
  assert.equal(store.events.find(e=>e.kind==='read_receipt_result'&&e.sourceKey===failure.key)?.status,'unknown');
  assert.equal(store.has('read_receipt_result',`${pending.key}:read`),false);
  let closed=false;const closing=activity.close().then(()=>{closed=true;});await flush();assert.equal(closed,false);
  finishRead();await closing;assert.equal(store.events.find(e=>e.kind==='read_receipt_result'&&e.sourceKey===pending.key)?.status,'accepted');
  const count=store.events.length;activity.acknowledge([failure]);await flush();assert.equal(store.events.length,count);
});

test('admitted image messages receive deduplicated read feedback',async t=>{
  const root=mkdtempSync(join(tmpdir(),'pimi-image-read-')),store=new Journal(join(root,'events.jsonl'));const now=Math.floor(Date.now()/1000)*1000,roles=new ParticipantRoles(store,()=>config,()=>now);await roles.initialize();
  const message={id:'wamid.image-read',from:config.allowedSenders[0],type:'image',timestamp:String(now/1000)};const event=store.append({kind:'message_received',key:'image-read',phoneNumberId:config.phoneNumberId,message,...roles.stamp(message)});
  let calls=0;const activity=new TypingActivity(roles,async()=>({status:'accepted'}),async()=>{calls++;return {status:'accepted'};});activity.acknowledge([event,event]);await activity.close();assert.equal(calls,1);store.close();rmSync(root,{recursive:true,force:true});
});

test('typing is authorized, bounded, nonoverlapping, abortable and independent per participant',async t=>{
  const root=mkdtempSync(join(tmpdir(),'pimi-typing-')),store=new Journal(join(root,'events.jsonl'));
  let now=Date.now(),calls=0,fail=false;
  const roles=new ParticipantRoles(store,()=>config,()=>now);await roles.initialize();await roles.bindCook('10000000002',true);
  const activity=new TypingActivity(roles,async()=>{calls++;return {status:fail?'failed':'accepted'};});
  t.after(async()=>{await activity.close();await store.close();rmSync(root,{recursive:true,force:true});});
  const input=(id:string,from:string)=>{const message={id,from,type:'text',timestamp:String(Math.ceil(now/1000)),text:{body:'hello'}};
    return store.append({kind:'message_received',key:id,phoneNumberId:config.phoneNumberId,message,...roles.stamp(message)});};
  const owner=await input('wamid.owner',config.allowedSenders[0]),cook=await input('wamid.cook','10000000002');
  const stopOwner=activity.begin(owner),stopCook=activity.begin(cook);await flush();assert.equal(calls,2);
  activity.tick();await flush();assert.equal(calls,2);
  now+=typingRefreshMs;activity.tick();await flush();assert.equal(calls,4);
  stopOwner();now+=typingRefreshMs;activity.tick();await flush();assert.equal(calls,5);
  stopCook();now+=typingRefreshMs;activity.tick();await flush();assert.equal(calls,5);
  activity.begin({...cook,participantBinding:'wrong'});activity.begin({...owner,wake:{}});await flush();assert.equal(calls,5);
  const stop=activity.begin(owner);await flush();assert.equal(calls,6);
  now+=typingMaximumMs;activity.tick();await flush();assert.equal(calls,6);stop();
  fail=true;activity.begin(owner);await flush();assert.equal(calls,7);
  now+=typingRefreshMs;activity.tick();await flush();assert.equal(calls,7);
  assert.ok(!store.events.some(e=>e.kind==='reply_attempt'));
});

test('receiver starts presence before slow work, always releases it, and does not repeat completed input',async t=>{
  const root=mkdtempSync(join(tmpdir(),'pimi-presence-')),store=new Journal(join(root,'events.jsonl'));
  t.after(async()=>{await store.close();rmSync(root,{recursive:true,force:true});});
  const roles=new ParticipantRoles(store,()=>config);await roles.initialize();
  const receiver=new Receiver(store,()=>config,undefined,undefined,{enabled:()=>true},roles);
  const order:string[]=[];receiver.processingActivity=()=>{order.push('start');return ()=>{order.push('stop');};};
  receiver.agentHandler=async e=>{order.push('process');await store.append({kind:'reply_complete',key:e.key});};
  const message={id:'wamid.receiver',from:config.allowedSenders[0],timestamp:String(Math.floor(Date.now()/1000)),type:'text',text:{body:'hello'}};
  await store.append({kind:'message_received',key:message.id,phoneNumberId:config.phoneNumberId,message,...roles.stamp(message)});
  await receiver.drain();await receiver.drain();assert.deepEqual(order,['start','process','stop']);
  const failed={...message,id:'wamid.fail'};await store.append({kind:'message_received',key:failed.id,phoneNumberId:config.phoneNumberId,message:failed,...roles.stamp(failed)});
  receiver.agentHandler=async()=>{throw new Error('coordinator_failed');};await receiver.drain();
  assert.deepEqual(order.slice(-2),['start','stop']);
  const optional={...message,id:'wamid.optional'};await store.append({kind:'message_received',key:optional.id,phoneNumberId:config.phoneNumberId,message:optional,...roles.stamp(optional)});
  receiver.processingActivity=()=>{throw new Error('presence_down');};receiver.agentHandler=async e=>{await store.append({kind:'reply_complete',key:e.key});};
  await receiver.drain();assert.equal(store.pending().length,0);
});

test('finishing aborts in-flight typing and a replaced activity cannot be stopped by an older release',async t=>{
  const root=mkdtempSync(join(tmpdir(),'pimi-presence-race-')),store=new Journal(join(root,'events.jsonl'));
  const roles=new ParticipantRoles(store,()=>config);await roles.initialize();let calls=0;const signals:AbortSignal[]=[];
  const activity=new TypingActivity(roles,async(_c,_m,_f,signal)=>{calls++;signals.push(signal!);return new Promise(resolve=>signal!.addEventListener('abort',()=>resolve({status:'unknown'}),{once:true}));});
  t.after(async()=>{await activity.close();await store.close();rmSync(root,{recursive:true,force:true});});
  const message={id:'wamid.race',from:config.allowedSenders[0],type:'text',timestamp:String(Math.floor(Date.now()/1000))};
  const event=await store.append({kind:'message_received',key:message.id,phoneNumberId:config.phoneNumberId,message,...roles.stamp(message)});
  const old=activity.begin(event);activity.tick();assert.equal(calls,1);
  const latest=activity.begin(event);assert.equal(signals[0].aborted,true);old();assert.equal(signals[1].aborted,false);
  latest();assert.equal(signals[1].aborted,true);
});
