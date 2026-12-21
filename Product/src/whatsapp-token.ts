import {createHash} from 'node:crypto';
import type {RuntimeConfig} from './config.ts';

export const tokenCheckReasons=['expired','invalid','wrong_sender','permission_denied','unavailable','malformed_response','configuration'] as const;
export type WhatsAppTokenCheck={version:1;binding:string;checkedAt:string;status:'valid'|'expired'|'invalid'|'unavailable';expiryKind:'reported'|'none'|'unknown';expiresAt:string|null;reason:typeof tokenCheckReasons[number]|null};
export const tokenFingerprint=(config:RuntimeConfig)=>createHash('sha256').update(JSON.stringify([config.accessToken,config.phoneNumberId,config.wabaId,config.graphVersion])).digest('hex');
const iso=(value:unknown):value is string=>typeof value==='string'&&Number.isFinite(Date.parse(value))&&new Date(value).toISOString()===value;
export function isTokenCheck(value:unknown):value is WhatsAppTokenCheck{
  if(!value||typeof value!=='object')return false;const v=value as Record<string,unknown>;
  return Object.keys(v).length===7&&v.version===1&&typeof v.binding==='string'&&/^[a-f0-9]{64}$/.test(v.binding)&&iso(v.checkedAt)&&
    ['valid','expired','invalid','unavailable'].includes(String(v.status))&&['reported','none','unknown'].includes(String(v.expiryKind))&&
    (v.expiryKind==='reported'?iso(v.expiresAt):v.expiresAt===null)&&(v.status==='valid'?v.reason===null:tokenCheckReasons.includes(v.reason as any));
}
export class TokenSettingsConflict extends Error {constructor(){super('WhatsApp settings changed; reload and try again.');}}
export function checkTokenUpdate(current:RuntimeConfig,next:RuntimeConfig,value:unknown,explicit:boolean,expected?:string):WhatsAppTokenCheck|undefined{
  if(expected!==undefined&&tokenFingerprint(current)!==expected)throw new TokenSettingsConflict();
  if(explicit&&value!==undefined){if(!isTokenCheck(value)||value.binding!==tokenFingerprint(next))throw Error('Token verification does not match these settings.');return structuredClone(value);}
  return tokenFingerprint(current)===tokenFingerprint(next)&&isTokenCheck(value)?structuredClone(value):undefined;
}

// Bounded read-only Meta requests. Never return raw provider errors, URLs or credentials.
export async function verifyWhatsAppToken(config:RuntimeConfig,fetcher:typeof fetch=fetch,now:()=>number=Date.now):Promise<WhatsAppTokenCheck>{
  const check:WhatsAppTokenCheck={version:1,binding:tokenFingerprint(config),checkedAt:new Date(now()).toISOString(),status:'unavailable',expiryKind:'unknown',expiresAt:null,reason:'unavailable'};
  const fail=(status:WhatsAppTokenCheck['status'],reason:WhatsAppTokenCheck['reason'])=>({...check,status,reason});
  if(!config.accessToken||!/^\d+$/.test(config.phoneNumberId)||!/^v\d+\.\d+$/.test(config.graphVersion))return fail('unavailable','configuration');
  const request=async(path:string)=>{const response=await fetcher(`https://graph.facebook.com/${config.graphVersion}/${path}`,{
    headers:{Authorization:`Bearer ${config.accessToken}`},redirect:'error',signal:AbortSignal.timeout(10000)});
    return {status:response.status,ok:response.ok,body:await response.json() as any};};
  const rejected=(result:{status:number;body:any})=>result.body?.error?.code===190?
    fail(result.body.error.error_subcode===463?'expired':'invalid',result.body.error.error_subcode===463?'expired':'invalid'):
    result.status===403?fail('invalid','permission_denied'):fail('unavailable','unavailable');
  try{
    const debug=await request(`debug_token?${new URLSearchParams({input_token:config.accessToken})}`);
    if(!debug.ok)return rejected(debug);const data=debug.body?.data;
    if(!data||typeof data.is_valid!=='boolean')return fail('unavailable','malformed_response');
    if(data.expires_at!==undefined&&data.expires_at!==null){
      if(typeof data.expires_at!=='number'||!Number.isSafeInteger(data.expires_at)||data.expires_at<0||!Number.isFinite(new Date(data.expires_at*1000).getTime()))return fail('unavailable','malformed_response');
      check.expiryKind=data.expires_at===0?'none':'reported';check.expiresAt=data.expires_at===0?null:new Date(data.expires_at*1000).toISOString();
    }
    if(check.expiresAt&&Date.parse(check.expiresAt)<=now())return fail('expired','expired');
    if(!data.is_valid)return fail('invalid','invalid');
    if(!Array.isArray(data.scopes))return fail('unavailable','malformed_response');
    if(!data.scopes.includes('whatsapp_business_messaging'))return fail('invalid','permission_denied');
    const phone=await request(`${config.phoneNumberId}?fields=id`);
    if(!phone.ok)return phone.status===404?fail('invalid','wrong_sender'):rejected(phone);
    if(typeof phone.body?.id!=='string'||phone.body.id!==config.phoneNumberId)return fail('invalid','wrong_sender');
    // Recheck the deadline after sender verification, not only when the request began.
    if(check.expiresAt&&Date.parse(check.expiresAt)<=now())return fail('expired','expired');
    return {...check,checkedAt:new Date(now()).toISOString(),status:'valid',reason:null};
  }catch{return fail('unavailable','unavailable');}
}

export function tokenCheckView(config:RuntimeConfig,value:unknown,timezone:string,now=Date.now()){
  const check=isTokenCheck(value)&&value.binding===tokenFingerprint(config)?value:undefined;
  let zone=timezone;try{new Intl.DateTimeFormat('en-IN',{timeZone:zone});}catch{zone='UTC';}
  const format=(at:string)=>new Intl.DateTimeFormat('en-IN',{dateStyle:'medium',timeStyle:'short',timeZone:zone}).format(new Date(at));
  const expired=!!check?.expiresAt&&Date.parse(check.expiresAt)<=now;
  return {status:!config.accessToken?'Needed':!check?'Not yet verified':expired||check.status==='expired'?'Expired':check.status==='valid'?'Verified at last check':check.status==='invalid'?'Invalid or unavailable for this sender':'Could not verify',
    expiry:!check?'Not checked':check.expiryKind==='reported'?`${format(check.expiresAt!)} (${zone})`:check.expiryKind==='none'?'No scheduled expiry reported by Meta':'Expiry time not reported by Meta',
    checked:check?`${format(check.checkedAt)} (${zone})`:'Not checked',
    note:check?.status==='valid'?'Validity was checked with Meta at the time shown. Access can still be revoked before expiry.':'Saving or storing a token alone does not prove current access.'};
}
