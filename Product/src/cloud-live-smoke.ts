import type {App} from 'firebase-admin/app';
import {getStorage} from 'firebase-admin/storage';
import pg from 'pg';
import {mkdtempSync,rmSync} from 'node:fs';
import {CloudSettings,secretFields} from './cloud-settings.ts';
import {CloudSecrets} from './cloud-secrets.ts';
import {callAgent,strictObject} from './agent-model.ts';
import {synthesize,transcribe} from './elevenlabs.ts';
import {toVoiceOgg,readMedia} from './media.ts';
import {sendText,sendAudio,uploadAudio} from './meta.ts';

// One explicitly authorized, once-reserved cloud smoke job. No household/domain writes.
export async function liveCloudSmoke(app:App,connection:string){
  const id=process.env.PIMI_SMOKE_ID||'',prefix=process.env.PIMI_SECRET_PREFIX||'';
  if(process.env.PIMI_DEPLOYMENT_PURPOSE!=='live'||!/^live-[a-f0-9]{8}$/.test(id)||!/^pimi-live-[a-f0-9]{8}$/.test(prefix))throw Error('An approved live smoke identity is required.');
  const archive=getStorage(app).bucket(process.env.PIMI_ARCHIVE_BUCKET!);
  const write=async(name:string,value:unknown)=>archive.file(`verification/${id}-${name}.json`).save(JSON.stringify(value),{resumable:false,preconditionOpts:{ifGenerationMatch:0},metadata:{contentType:'application/json',cacheControl:'private, no-store'}});
  await write('attempt',{at:new Date().toISOString(),modelLimit:1,ttsLimit:1,sttLimit:1,sendLimit:3});
  const client=new pg.Client({connectionString:connection,connectionTimeoutMillis:10000});
  const root=mkdtempSync('/tmp/pimi-live-smoke-'),evidence:any={at:new Date().toISOString(),modelCalls:0,ttsCalls:0,sttCalls:0,sends:[]};
  try{
    await client.connect();const parents=Object.fromEntries(secretFields.map(field=>[field,`projects/${app.options.projectId}/secrets/${prefix}-${({verifyToken:'meta-verify',appSecret:'meta-app',accessToken:'meta-access',azureApiKey:'azure',elevenApiKey:'eleven'})[field]}`])) as Record<typeof secretFields[number],string>;
    const settings=await CloudSettings.open({loadRuntimeSettings:async()=>{const row=(await client.query("SELECT revision,payload FROM runtime_settings WHERE id='primary'")).rows[0];return row?{revision:Number(row.revision),document:row.payload}:undefined;},saveRuntimeSettings:async()=>{throw Error('Smoke cannot initialize or edit settings.');}},new CloudSecrets(app.options.credential!),parents,connection,process.env);
    evidence.modelCalls++;
    const model=await callAgent(settings.azure(),{model:settings.azure().deployment,instructions:'This is a synthetic connectivity check. Return only the JSON object with ready true. No household actions.',input:[{role:'user',content:'Confirm connectivity.'}],max_output_tokens:200,reasoning:{effort:'none'},store:false,text:{format:{type:'json_schema',name:'connectivity',strict:true,schema:strictObject({ready:{type:'boolean'}})}}});
    evidence.modelStatus=model.status;evidence.modelReason=model.reason;evidence.modelReportedTokens=model.usage?.totalTokens;
    evidence.modelCompleted=model.status==='completed'&&JSON.parse(model.text).ready===true;
    if(!evidence.modelCompleted)throw Error('Live model connectivity failed.');
    evidence.ttsCalls++;const speech=await synthesize(settings.voice(),'नमस्ते, मैं पिमी हूँ। यह क्लाउड से एक छोटा टेस्ट मैसेज है।',fetch,root);
    const audio=await toVoiceOgg(speech.file,root);evidence.voiceEncoded=true;
    await archive.file(`verification/${id}-voice.ogg`).save(readMedia(audio,root),{resumable:false,preconditionOpts:{ifGenerationMatch:0},metadata:{contentType:'audio/ogg',cacheControl:'private, no-store'}});
    evidence.sttCalls++;const transcript=await transcribe(settings.voice(),audio,fetch,root);evidence.transcriptionNonempty=!!transcript.text.trim();
    const members=(await client.query(`SELECT m.role,m.binding_key,p.channel_identity FROM household_memberships m JOIN participants p ON p.id=m.participant_id WHERE m.active=true ORDER BY m.role`)).rows;
    if(members.length!==2||members.filter(m=>m.role==='owner'&&settings.config().allowedSenders.includes(m.channel_identity)).length!==1||members.filter(m=>m.role==='cook').length!==1)throw Error('Smoke is restricted to the approved existing two participants.');
    for(const member of members){
      const last=(await client.query("SELECT max((payload->>'serviceWindowAt')::timestamptz) AS at FROM capture_events WHERE kind='message_received' AND payload->>'participantBinding'=$1",[member.binding_key])).rows[0]?.at;
      const age=Date.now()-Date.parse(last);if(!Number.isFinite(age)||age<0||age>=86400000){evidence.sends.push({role:member.role,status:'window_closed'});continue;}
      if(member.role==='owner')evidence.sends.push({role:'owner',part:'text',...await sendText(settings.config(),member.channel_identity,'Firebase connection test: Pimi is now running in the cloud. Please reply with a fresh kitchen question to verify the hosted conversation.')});
      else if(member.role==='cook'){
        evidence.sends.push({role:'cook',part:'text',...await sendText(settings.config(),member.channel_identity,'Cloud connection ka chhota test: Pimi ab Firebase par chal rahi hai.')});
        const uploaded=await uploadAudio(settings.config(),audio,fetch,root);evidence.sends.push({role:'cook',part:'audio',...await sendAudio(settings.config(),member.channel_identity,uploaded.mediaId)});
      }
    }
    evidence.basicProvidersPassed=true;
  }catch(error){evidence.failure=(error as {reason?:string}).reason||'live_smoke_failed';throw error;}
  finally{await write('result',evidence);await client.end().catch(()=>{});rmSync(root,{recursive:true,force:true});}
  return {modelCompleted:evidence.modelCompleted,voiceEncoded:evidence.voiceEncoded,transcriptionNonempty:evidence.transcriptionNonempty,modelCalls:evidence.modelCalls,ttsCalls:evidence.ttsCalls,sttCalls:evidence.sttCalls,
    sends:evidence.sends.map((s:any)=>({role:s.role,part:s.part,status:s.status,httpStatus:s.httpStatus,errorCode:s.errorCode})),householdWrites:0};
}
