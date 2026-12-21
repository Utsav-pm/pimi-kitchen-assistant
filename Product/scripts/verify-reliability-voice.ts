// Owner-approved, capped synthetic audio round trip. No real recipient or Meta send.
import assert from 'node:assert/strict';
import {mkdirSync,mkdtempSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {loadEnvironment,privateDirectory,Settings} from '../src/config.ts';
import {Journal} from '../src/journal.ts';
import {ParticipantRoles} from '../src/participants.ts';
import {MealRuntime} from '../src/meal-runtime.ts';
import {MealWorkspace,stateOf,memberOf,profileOf,sourceFrom,commitMeal} from '../src/meal-domain.ts';
import {VoiceReply} from '../src/voice-reply.ts';
import {AzureReply} from '../src/ai-reply.ts';
import {callAgent,strictObject} from '../src/agent-model.ts';
import {synthesize,transcribe} from '../src/elevenlabs.ts';
import {ReliabilityBudget} from './acceptance-budget.ts';
import {householdContract} from '../src/meal-sessions.ts';
import type {SessionOutgoing} from '../src/meal-sessions.ts';
if(!process.argv.includes('--approved'))throw Error('Explicit audio testing approval required.');
process.umask(0o077);loadEnvironment();const settings=new Settings(privateDirectory()),azure=settings.azure(),speech=settings.voice();assert.ok(azure.enabled&&speech.enabled);
const root=join(privateDirectory(),'coordination-reliability-validation-2026-10-17');mkdirSync(root,{recursive:true,mode:0o700});const budget=new ReliabilityBudget(root,true),run=mkdtempSync(join(root,'voice-')),store=new Journal(join(run,'events.jsonl'));
const save=(name:string,data:unknown)=>writeFileSync(join(run,name),JSON.stringify(data,null,2),{mode:0o600,flush:true});const results:any[]=[];
try{
  const config={accessToken:'synthetic',appSecret:'synthetic',verifyToken:'synthetic',phoneNumberId:'10001',wabaId:'10002',graphVersion:'v25.0',allowedSenders:['10000000001']};let clock=Math.floor(Date.now()/1000)*1000;
  const roles=new ParticipantRoles(store,()=>config,()=>clock);await roles.initialize();await roles.bindCook('10000000002',true);
  const voice=new VoiceReply(store,()=>speech,()=>config,new AzureReply(store,()=>azure));
  const runtime=new MealRuntime(store,roles,()=>azure,voice,{householdLed:true,model:async(c,r,s)=>{budget.reserve();return callAgent(c,r,fetch,s);}});await runtime.initialize('home:initial');
  clock+=1000;const m={id:'wamid.voice-fixture',from:config.allowedSenders[0],type:'text',text:{body:'Synthetic approved audio samples'},timestamp:String(clock/1000)};const e=store.append({kind:'message_received',key:`10001:${m.id}`,phoneNumberId:'10001',message:m,...roles.stamp(m)});store.append({kind:'reply_complete',key:e.key});
  const before=stateOf(store,'home:initial'),ws=new MealWorkspace(before,sourceFrom(e,m.text.body));for(const b of roles.bindings())ws.put({...memberOf(ws.state,b.bindingKey)!,textLanguage:b.role==='owner'?'en':'hinglish',audioLanguage:b.role==='cook'?'hi':null,confirmed:true});ws.put({...profileOf(ws.state)!,timezone:'Asia/Kolkata',timezoneConfirmed:true,communicationConfirmed:true});await commitMeal(store,before,[...ws.changed.values()],'voice-setup');
  const texts=process.argv.includes('--date-sample')?['17 Oct, dinner: 5 logon ke liye. Dal aur 10 chapati banaiye. Taiyaar hone par bata dijiye.']:['Aaj 4 logon ke liye 8 chapati banaiye. Taiyaar hone par bata dijiye.','Owner ne banane ka tareeka samajhne ke liye yeh video bheja hai: https://example.com/recipe .','Soup mein 200 g gajar aur aadha chammach namak daaliye. Mirch mat daaliye.'];
  for(const [i,text] of texts.entries()){
    assert.ok(budget.remaining('model')>=3&&budget.remaining('voice')&&budget.remaining('transcription'),'Insufficient approved allowance');
    const member=memberOf(stateOf(store,'home:initial'),roles.active('cook')!.bindingKey)!;
    const out:SessionOutgoing={id:`voice-sample:${i}`,kind:'outgoing',version:1,source:e.key!,updatedAt:e.at,contract:householdContract,binding:member.binding,role:'cook',mealId:null,mealVersion:null,topic:'answer',text,speech:'',audioRequested:true,choices:[],reaction:null,replyTo:null,intent:`voice:${i}`,preferenceVersion:member.version};
    const spoken=await runtime.checkSpeech(out);assert.ok(spoken&&spoken.length<=350,'No short verified script');
    budget.reserve('voice');const audio=await synthesize(speech,spoken,fetch,run);assert.ok(audio.file.durationSeconds<=30,'Generated sample exceeded approved duration');
    save(`sample-${i+1}.json`,{text,spoken,audio:audio.file});budget.reserve('transcription');const transcript=await transcribe(speech,audio.file,fetch,run);
    budget.reserve();const check=await callAgent(azure,{model:azure.deployment,instructions:'Check a synthetic spoken-audio round trip. Compare the approved written message, intended speech and actual audio transcript. Approve only when numbers, units, food identities, negation and requested action survive. Raw URLs should not be spoken; a reference to the written link is correct. Do not penalize normal transliteration/code mixing. Return concrete differences if not approved.',input:[{role:'user',content:JSON.stringify({text,spoken,transcript:transcript.text})}],max_output_tokens:500,reasoning:{effort:'low'},store:false,text:{format:{type:'json_schema',name:'audio_round_trip',strict:true,schema:strictObject({approved:{type:'boolean'},issues:{type:'array',items:{type:'string'}}})}}},fetch,AbortSignal.timeout(20000));
    const verdict=JSON.parse(check.text);const row={sample:i+1,durationSeconds:audio.file.durationSeconds,approved:check.status==='completed'&&verdict.approved===true&&Array.isArray(verdict.issues)&&!verdict.issues.length};results.push(row);save(`sample-${i+1}.json`,{...row,text,spoken,audio:audio.file,transcript:transcript.text,verdict});console.log(JSON.stringify(row));assert.ok(row.approved,'Audio round trip failed');
  }
  save('summary.json',{passed:true,results,budget:budget.summary(),listeningAcceptance:false});console.log(JSON.stringify({passed:true,budget:budget.summary(),privateRun:run,listeningAcceptance:false}));
}catch(e){save('summary.json',{passed:false,results,budget:budget.summary(),error:e instanceof Error?e.message:'voice_test_failed'});console.log(JSON.stringify({passed:false,budget:budget.summary(),privateRun:run}));process.exitCode=1;}
finally{store.close();budget.close();}
