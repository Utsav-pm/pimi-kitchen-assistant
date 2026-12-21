import assert from 'node:assert/strict';
import {test} from 'node:test';
import {senderTarget,senderPreflight,switchedEnvironment,verifyWorkerSender,senderFromEnvironment,validSender} from '../scripts/sender-switch.ts';
import type {MetaRequest,SenderSwitchRecord} from '../scripts/sender-switch.ts';

const test1={phoneNumberId:'111111111111111',wabaId:'222222222222222'};
const jio={phoneNumberId:'1000000000000001',wabaId:'2000000000000002'};

function meta(overrides:Record<string,any>={}):{request:MetaRequest;paths:string[];tokens:string[]}{
  const paths:string[]=[],tokens:string[]=[];
  const replies:Record<string,any>={
    debug:{data:{is_valid:true,app_id:'777',scopes:['whatsapp_business_messaging','whatsapp_business_management'],granular_scopes:[{scope:'whatsapp_business_messaging',target_ids:[jio.wabaId,test1.wabaId]}]}},
    number:{id:jio.phoneNumberId,platform_type:'CLOUD_API',status:'CONNECTED',code_verification_status:'VERIFIED',name_status:'APPROVED',quality_rating:'UNKNOWN',
      health_status:{can_send_message:'LIMITED',entities:[{entity_type:'BUSINESS',can_send_message:'LIMITED'},{entity_type:'PHONE_NUMBER',can_send_message:'AVAILABLE'}]}},
    numbers:{data:[{id:jio.phoneNumberId}]},apps:{data:[{whatsapp_business_api_data:{id:'777'}}]},...overrides};
  const request:MetaRequest=async(path,token)=>{paths.push(path);tokens.push(token);
    const key=path.startsWith('debug_token')?'debug':path.startsWith(`${jio.phoneNumberId}?`)?'number':path.includes('/phone_numbers')?'numbers':'apps';
    const reply=replies[key];if(reply instanceof Error)throw reply;return structuredClone(reply);};
  return {request,paths,tokens};
}

test('sender target needs exact numeric IDs, or a rollback to the sender before the last completed switch',()=>{
  assert.deepEqual(senderTarget(['switch-sender','--phone-number-id',jio.phoneNumberId,'--waba-id',jio.wabaId]),{target:jio,rollback:false});
  for(const argv of [[],['--phone-number-id',jio.phoneNumberId],['--phone-number-id','abc','--waba-id',jio.wabaId],['--phone-number-id',jio.wabaId,'--waba-id',jio.wabaId]])assert.throws(()=>senderTarget(argv));
  assert.throws(()=>senderTarget(['--rollback']),/No completed sender switch/);
  const history:SenderSwitchRecord[]=[{id:'a',from:test1,to:jio,rollback:false,startedAt:'t',completedAt:'t'},{id:'b',from:jio,to:{phoneNumberId:'99999',wabaId:'88888'},rollback:false,startedAt:'t'}];
  assert.deepEqual(senderTarget(['--rollback'],history),{target:test1,rollback:true});
  assert.throws(()=>senderTarget(['--rollback','--phone-number-id',jio.phoneNumberId,'--waba-id',jio.wabaId],history));
});

test('preflight is ready only when the hosted token can use, read and receive webhooks for the exact new number',async()=>{
  const ok=meta(),result=await senderPreflight(ok.request,'hosted-token',jio);
  assert.equal(result.ready,true);assert.equal(result.accountAssignment,'target_listed');assert.equal(result.canSendMessage,'LIMITED');assert.deepEqual(result.blockedEntities,[]);
  assert.ok(ok.paths.every(p=>!p.includes('messages')),'preflight never sends');assert.ok(ok.tokens.every(t=>t==='hosted-token'));
  const cases:Record<string,any>[]=[
    {debug:{data:{is_valid:false}}},
    {debug:{data:{is_valid:true,app_id:'777',scopes:['whatsapp_business_messaging']}}},
    {debug:{data:{is_valid:true,app_id:'777',scopes:['whatsapp_business_messaging','whatsapp_business_management'],granular_scopes:[{scope:'whatsapp_business_messaging',target_ids:[test1.wabaId]}]}}},
    {number:{id:'1'}},
    {number:{id:jio.phoneNumberId,platform_type:'ON_PREMISE',status:'CONNECTED'}},
    {number:{id:jio.phoneNumberId,status:'PENDING'}},
    {number:{id:jio.phoneNumberId,health_status:{can_send_message:'BLOCKED',entities:[]}}},
    {number:{id:jio.phoneNumberId,health_status:{can_send_message:'LIMITED',entities:[{entity_type:'WABA',can_send_message:'BLOCKED'}]}}},
    {numbers:{data:[{id:'other'}]}},
    {apps:{data:[]}},
    {number:new Error('Meta request failed HTTP 400, code 100.')},
  ];
  const blocked=await senderPreflight(meta({number:{id:jio.phoneNumberId,health_status:{can_send_message:'BLOCKED',entities:[{entity_type:'WABA',can_send_message:'BLOCKED',errors:[{error_code:141006,error_description:'No valid payment method.'}]}]}}}).request,'hosted-token',jio);
  assert.deepEqual(blocked.entityErrors,[{entity:'WABA',canSendMessage:'BLOCKED',codes:[141006],reasons:['No valid payment method.']}]);assert.equal(blocked.ready,false);
  for(const overrides of cases)assert.equal((await senderPreflight(meta(overrides).request,'hosted-token',jio)).ready,false,JSON.stringify(overrides));
  const failed=await senderPreflight(meta({number:new Error('Meta request failed HTTP 400, code 100.')}).request,'hosted-token',jio);
  assert.equal(failed.failure,'number: Meta request failed HTTP 400, code 100.');
  const unlisted=await senderPreflight(meta({debug:{data:{is_valid:true,app_id:'777',scopes:['whatsapp_business_messaging','whatsapp_business_management']}}}).request,'hosted-token',jio);
  assert.equal(unlisted.accountAssignment,'not_returned');assert.equal(unlisted.ready,true,'direct number readback still proves access when Meta omits target IDs');
});

test('the switch replaces only the two sender IDs and the worker readback must match them on the same image',()=>{
  const env={PIMI_RUNTIME:'worker',WHATSAPP_PHONE_NUMBER_ID:test1.phoneNumberId,WHATSAPP_WABA_ID:test1.wabaId,WHATSAPP_GRAPH_VERSION:'v25.0',PIMI_BOOTSTRAP_SETTINGS:'{}'};
  const next=switchedEnvironment(env,jio);
  assert.deepEqual(next,{...env,WHATSAPP_PHONE_NUMBER_ID:jio.phoneNumberId,WHATSAPP_WABA_ID:jio.wabaId});assert.deepEqual(senderFromEnvironment(env),test1);
  assert.throws(()=>switchedEnvironment({PIMI_RUNTIME:'worker'},jio));assert.equal(validSender({phoneNumberId:'1',wabaId:'2'}),false);
  const container=(id:string,waba:string,image='img@sha256:a')=>({image,env:[{name:'PIMI_RUNTIME',value:'worker'},{name:'WHATSAPP_PHONE_NUMBER_ID',value:id},{name:'WHATSAPP_WABA_ID',value:waba}]});
  assert.equal(verifyWorkerSender(container(jio.phoneNumberId,jio.wabaId),jio,'img@sha256:a'),true);
  assert.throws(()=>verifyWorkerSender(container(test1.phoneNumberId,jio.wabaId),jio,'img@sha256:a'));
  assert.throws(()=>verifyWorkerSender(container(jio.phoneNumberId,jio.wabaId,'img@sha256:b'),jio,'img@sha256:a'));
  assert.throws(()=>verifyWorkerSender(undefined,jio,'img@sha256:a'));
});
