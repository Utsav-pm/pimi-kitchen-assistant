// Owner-approved WhatsApp sender switch for the live worker. Only the two Meta
// identifiers change; code, data, token and gateway stay as they are. IDs are
// account identifiers, not secrets; tokens never leave the request headers.

export type Sender={phoneNumberId:string;wabaId:string};
export type SenderSwitchRecord={id:string;from:Sender;to:Sender;rollback:boolean;startedAt:string;completedAt?:string};
export type MetaRequest=(path:string,token:string)=>Promise<any>;
export type SenderPreflight={
  target:Sender;tokenValid:boolean;messagingPermission:boolean;managementPermission:boolean;
  accountAssignment:'target_listed'|'other_targets_listed'|'not_returned';
  numberReadable:boolean;numberInAccount:boolean;appSubscribed:boolean;
  platformType:string|null;numberStatus:string|null;codeVerification:string|null;nameStatus:string|null;qualityRating:string|null;
  canSendMessage:string|null;blockedEntities:string[];entityErrors:{entity:string;canSendMessage:string;codes:number[];reasons:string[]}[];failure:string|null;ready:boolean;
};

const id=/^\d{5,20}$/;
export function validSender(sender:Partial<Sender>|undefined):sender is Sender{
  return !!sender&&typeof sender.phoneNumberId==='string'&&typeof sender.wabaId==='string'&&id.test(sender.phoneNumberId)&&id.test(sender.wabaId)&&sender.phoneNumberId!==sender.wabaId;
}

export function senderFromEnvironment(env:Record<string,string>):Sender{
  const sender={phoneNumberId:env.WHATSAPP_PHONE_NUMBER_ID,wabaId:env.WHATSAPP_WABA_ID};
  if(!validSender(sender))throw Error('Configured live sender is unreadable.');
  return sender;
}

export function sameSender(a:Sender,b:Sender){return a.phoneNumberId===b.phoneNumberId&&a.wabaId===b.wabaId;}

// Explicit IDs, or --rollback to the sender in place before the latest completed switch.
export function senderTarget(argv:string[],history:SenderSwitchRecord[]=[]):{target:Sender;rollback:boolean}{
  const value=(flag:string)=>{const i=argv.indexOf(flag);return i>=0?argv[i+1]:undefined;};
  const rollback=argv.includes('--rollback'),phoneNumberId=value('--phone-number-id'),wabaId=value('--waba-id');
  if(rollback){
    if(phoneNumberId!==undefined||wabaId!==undefined)throw Error('Use either --rollback or explicit sender IDs, not both.');
    const last=[...history].reverse().find(r=>r.completedAt);if(!last)throw Error('No completed sender switch to roll back.');
    return {target:last.from,rollback:true};
  }
  const target={phoneNumberId:phoneNumberId||'',wabaId:wabaId||''};
  if(!validSender(target))throw Error('Exact numeric --phone-number-id and --waba-id are required.');
  return {target,rollback:false};
}

// Read-only Meta checks with the hosted token. Stops at the first unreadable step
// and reports only Meta's numeric error code, never response bodies or tokens.
export async function senderPreflight(request:MetaRequest,token:string,target:Sender):Promise<SenderPreflight>{
  const result:SenderPreflight={target,tokenValid:false,messagingPermission:false,managementPermission:false,accountAssignment:'not_returned',
    numberReadable:false,numberInAccount:false,appSubscribed:false,platformType:null,numberStatus:null,codeVerification:null,nameStatus:null,qualityRating:null,
    canSendMessage:null,blockedEntities:[],entityErrors:[],failure:null,ready:false};
  let step='token';
  try{
    const debug=(await request(`debug_token?${new URLSearchParams({input_token:token})}`,token)).data||{};
    result.tokenValid=debug.is_valid===true;
    const scopes:string[]=Array.isArray(debug.scopes)?debug.scopes:[];
    result.messagingPermission=scopes.includes('whatsapp_business_messaging');result.managementPermission=scopes.includes('whatsapp_business_management');
    const targets=(debug.granular_scopes||[]).filter((s:any)=>['whatsapp_business_messaging','whatsapp_business_management'].includes(s.scope)).flatMap((s:any)=>Array.isArray(s.target_ids)?s.target_ids.map(String):[]);
    result.accountAssignment=targets.length?targets.includes(target.wabaId)?'target_listed':'other_targets_listed':'not_returned';
    if(!result.tokenValid)return finish(result);
    step='number';
    const number=await request(`${target.phoneNumberId}?fields=id,platform_type,status,code_verification_status,name_status,quality_rating,health_status`,token);
    result.numberReadable=String(number.id)===target.phoneNumberId;
    result.platformType=number.platform_type??null;result.numberStatus=number.status??null;result.codeVerification=number.code_verification_status??null;
    result.nameStatus=number.name_status??null;result.qualityRating=number.quality_rating??null;result.canSendMessage=number.health_status?.can_send_message??null;
    result.blockedEntities=(number.health_status?.entities||[]).filter((e:any)=>e.can_send_message==='BLOCKED').map((e:any)=>String(e.entity_type));
    result.entityErrors=(number.health_status?.entities||[]).filter((e:any)=>Array.isArray(e.errors)&&e.errors.length).map((e:any)=>({entity:String(e.entity_type),canSendMessage:String(e.can_send_message),
      codes:e.errors.map((v:any)=>Number(v.error_code??v.code??0)),reasons:e.errors.map((v:any)=>String(v.error_description||'').slice(0,240))}));
    step='account';
    const numbers=await request(`${target.wabaId}/phone_numbers?fields=id`,token);
    result.numberInAccount=Array.isArray(numbers.data)&&numbers.data.some((n:any)=>String(n.id)===target.phoneNumberId);
    step='subscription';
    const apps=await request(`${target.wabaId}/subscribed_apps`,token);
    result.appSubscribed=Array.isArray(apps.data)&&apps.data.some((a:any)=>String(a.whatsapp_business_api_data?.id)===String(debug.app_id));
  }catch(error){result.failure=`${step}: ${error instanceof Error?error.message:'request failed'}`;}
  return finish(result);
}

function finish(result:SenderPreflight){
  result.ready=!result.failure&&result.tokenValid&&result.messagingPermission&&result.managementPermission&&result.accountAssignment!=='other_targets_listed'&&
    result.numberReadable&&result.numberInAccount&&result.appSubscribed&&(result.platformType===null||result.platformType==='CLOUD_API')&&
    (result.numberStatus===null||result.numberStatus==='CONNECTED')&&result.canSendMessage!=='BLOCKED'&&!result.blockedEntities.length;
  return result;
}

// The private worker environment with only the two sender IDs replaced.
export function switchedEnvironment(env:Record<string,string>,target:Sender):Record<string,string>{
  if(!validSender(target))throw Error('Invalid sender.');senderFromEnvironment(env);
  return {...env,WHATSAPP_PHONE_NUMBER_ID:target.phoneNumberId,WHATSAPP_WABA_ID:target.wabaId};
}

// Cloud Run readback: the installed worker must carry exactly the target IDs and the unchanged image.
export function verifyWorkerSender(container:{image?:string;env?:{name:string;value?:string}[]}|undefined,target:Sender,image:string){
  const env=Object.fromEntries((container?.env||[]).map(e=>[e.name,e.value??'']));
  if(container?.image!==image)throw Error('Worker image changed during the sender switch.');
  if(env.WHATSAPP_PHONE_NUMBER_ID!==target.phoneNumberId||env.WHATSAPP_WABA_ID!==target.wabaId)throw Error('Worker sender readback differs.');
  return true;
}
