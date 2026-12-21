import assert from 'node:assert/strict';
import {test} from 'node:test';
import {randomUUID} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import pg from 'pg';
import {loadEnvironment,Settings,privateDirectory} from '../src/config.ts';
import {adminClient,databaseRole} from '../src/local-database.ts';
import {migrateDatabase,PostgresStore} from '../src/postgres.ts';
import {ParticipantRoles} from '../src/participants.ts';
import {TrialHouseholds} from '../src/trial-households.ts';
import {defaultRules} from '../src/households.ts';
import {VoiceReply} from '../src/voice-reply.ts';
import {AzureReply} from '../src/ai-reply.ts';
import {configureDurableMedia,saveMedia,toVoiceOgg} from '../src/media.ts';
import type {DurableMedia} from '../src/media.ts';
import {MemoryLearner} from '../src/memory-learner.ts';

test('two and five homes prepare and recover concurrent voice with a large PostgreSQL trace cache',{
  skip:process.env.PIMI_CONTAINER_TEST!=='1',timeout:240000,
},async t=>{
  loadEnvironment();const settings=new Settings(privateDirectory()),admin=adminClient();await admin.connect();
  const name=`kitchen_test_${randomUUID().replaceAll('-','')}`,url=new URL(settings.databaseUrl());url.pathname=`/${name}`;
  await admin.query(`CREATE DATABASE ${name} OWNER ${databaseRole}`);await migrateDatabase(url.toString());
  const reader=new pg.Client({connectionString:url.toString(),query_timeout:180000});await reader.connect();
  let store:PostgresStore|undefined;
  const root=mkdtempSync(join(process.env.KITCHEN_TEST_TMPDIR||tmpdir(),'capacity-')),previous=process.env.KITCHEN_DATA_DIR;
  process.env.KITCHEN_DATA_DIR=root;
  const objects=new Map<string,Buffer>(),storage:DurableMedia={put:async(file,bytes)=>{objects.set(file.storageKey,Buffer.from(bytes));return {generation:'fixture'};},get:async file=>Buffer.from(objects.get(file.storageKey)!)};
  let dispose=configureDurableMedia(join(root,'media'),storage);
  t.after(async()=>{dispose();await store?.close();await reader.end();await admin.query(`DROP DATABASE ${name} WITH (FORCE)`);await admin.end();if(previous===undefined)delete process.env.KITCHEN_DATA_DIR;else process.env.KITCHEN_DATA_DIR=previous;rmSync(root,{recursive:true,force:true});});
  // 96 MB of deterministic, high-entropy synthetic text, rather than one tiny
  // repeated string. This tests storage/cache pressure without personal data.
  await reader.query("SET statement_timeout='120s'");
  await reader.query(`INSERT INTO capture_events(kind,event_key,recorded_at,payload)
    SELECT 'model_attempt','capacity-history-'||i,now(),jsonb_build_object('kind','model_attempt','key','capacity-history-'||i,
      'request',jsonb_build_object('instructions',(SELECT string_agg(md5((i*3000+j)::text),'') FROM generate_series(1,3000) j)))
    FROM generate_series(1,1000) i`);
  store=await PostgresStore.open(url.toString());
  const footprint=store.cacheFootprint();assert.ok(footprint.jsonBytes>=96000000);assert.ok(footprint.bufferBytes<footprint.jsonBytes);
  const config={verifyToken:'fixture',appSecret:'fixture',accessToken:'fixture',phoneNumberId:'10001',wabaId:'10002',graphVersion:'v25.0',allowedSenders:['10000000001']};
  const azure=()=>({enabled:false,endpoint:'https://fixture.openai.azure.com/openai/v1/',deployment:'gpt-5.6-luna',apiKey:'fixture'});
  const voiceConfig=()=>({enabled:true,apiKey:'fixture',voiceId:'fixture',voiceName:'fixture',sttModel:'scribe_v2',ttsModel:'eleven_multilingual_v2'});
  let roles=new ParticipantRoles(store,()=>config),homesCreated=0,tts=0,uploads=0;
  const wave=()=>{const bytes=Buffer.alloc(16044);bytes.write('RIFF');bytes.writeUInt32LE(16036,4);bytes.write('WAVEfmt ',8);bytes.writeUInt32LE(16,16);bytes.writeUInt16LE(1,20);bytes.writeUInt16LE(1,22);bytes.writeUInt32LE(8000,24);bytes.writeUInt32LE(16000,28);bytes.writeUInt16LE(2,32);bytes.writeUInt16LE(16,34);bytes.write('data',36);bytes.writeUInt32LE(16000,40);return bytes;};
  const createVoice=()=>new VoiceReply(store!,voiceConfig,()=>config,new AzureReply(store!,azure),{
    download:async()=>{throw Error('No network media download expected.');},stt:async()=>{throw Error('No transcription expected.');},
    tts:async()=>{tts++;return {file:await saveMedia(wave(),'source','audio/wav'),httpStatus:200,requestId:undefined,requestCharacters:12};},
    encode:toVoiceOgg,upload:async()=>({mediaId:`fixture-upload-${++uploads}`,httpStatus:200}),
  });
  const notices:{key:string;source:string;text:string}[]=[],measurements=[];
  for(const homes of [2,5]) {
    const trials=new TrialHouseholds(store,roles);
    while(homesCreated<homes){const i=homesCreated++;await trials.create({home:`home:trial:capacity${i}`,owner:String(10000000001+i*2),cook:String(10000000002+i*2),cookIsTest:true,
      rules:defaultRules,preferences:{owner:{language:'English',media:'text',contact:'contextual'},cook:{language:'Roman Hinglish',media:'text_audio',contact:'contextual'}}});}
    const learner=new MemoryLearner(store,roles,azure,async()=>{throw Error('No provider call expected.');});await learner.initialize();
    const batch=[];
    for(let i=0;i<homes;i++) {
      const id=`capacity-${homes}-${i}`,key=`10001:${id}`,message={id,from:String(10000000002+i*2),type:'text',timestamp:String(Math.floor(Date.now()/1000)),text:{body:'Synthetic kitchen fixture'}};
      await store.append({kind:'message_received',key,phoneNumberId:'10001',message,...roles.stamp(message)});
      const notice={key:`voice:${id}`,source:`in:${key}`,text:`घर ${i} का जवाब तैयार है।`};batch.push(notice);notices.push(notice);
    }
    const voice=createVoice(),start=performance.now();
    const prepared=await Promise.all(batch.map(notice=>voice.prepareNotice(notice.key,notice.source,notice.text)));
    assert.equal(prepared.length,homes);assert.equal(new Set(prepared.map(value=>value.mediaId)).size,homes);
    const rss=process.memoryUsage().rss;
    measurements.push({homes,voicePreparationMs:Math.round(performance.now()-start),residentMiB:rss>0?Math.round(rss/1024**2):null});
    assert.equal(roles.bindings().filter(binding=>roles.resolve(binding.identity)).length,homes*2);
  }
  assert.equal(tts,7);assert.equal(uploads,7);await store.close();dispose();rmSync(join(root,'media'),{recursive:true,force:true});
  store=await PostgresStore.open(url.toString());roles=new ParticipantRoles(store,()=>config);dispose=configureDurableMedia(join(root,'media'),storage);
  const restored=createVoice();await Promise.all(notices.map(notice=>restored.prepareNotice(notice.key,notice.source,notice.text)));
  assert.equal(tts,7);assert.equal(uploads,7);assert.equal(roles.bindings().filter(binding=>roles.resolve(binding.identity)).length,10);
  const stored=(await reader.query("SELECT payload->'request' AS request FROM capture_events WHERE event_key='capacity-history-1'")).rows[0].request;
  assert.deepEqual(store.events.find(event=>event.key==='capacity-history-1')!.request,stored);
  console.log(JSON.stringify({syntheticCapacity:{historyJsonBytes:footprint.jsonBytes,compressedBytes:footprint.bufferBytes,measurements,
    coldRestartRetainedHomes:5,ttsCalls:tts,uploads,repeatedPaidOperations:0,networkProviders:false,scope:'Concurrent media preparation and cache recovery; not real provider or production throughput acceptance'}}));
});
