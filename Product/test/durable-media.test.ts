import assert from 'node:assert/strict';
import {test} from 'node:test';
import {mkdtempSync,mkdirSync,rmSync,existsSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {configureDurableMedia,loadMedia,mediaPath,saveMedia,toVoiceOgg,VoiceError} from '../src/media.ts';
import type {DurableMedia,MediaFile} from '../src/media.ts';
import {Journal} from '../src/journal.ts';
import {VoiceReply} from '../src/voice-reply.ts';
import {AzureReply} from '../src/ai-reply.ts';

function wave(frequency=440):Buffer {
  const samples=8000,bytes=Buffer.alloc(44+samples*2);
  bytes.write('RIFF');bytes.writeUInt32LE(bytes.length-8,4);bytes.write('WAVEfmt ',8);bytes.writeUInt32LE(16,16);
  bytes.writeUInt16LE(1,20);bytes.writeUInt16LE(1,22);bytes.writeUInt32LE(8000,24);bytes.writeUInt32LE(16000,28);
  bytes.writeUInt16LE(2,32);bytes.writeUInt16LE(16,34);bytes.write('data',36);bytes.writeUInt32LE(samples*2,40);
  for(let i=0;i<samples;i++)bytes.writeInt16LE(Math.round(1000*Math.sin(i*frequency*2*Math.PI/8000)),44+i*2);
  return bytes;
}
class Blobs implements DurableMedia {
  readonly bytes=new Map<string,Buffer>();reads=0;writes=0;
  async put(file:MediaFile,bytes:Buffer) {this.writes++;this.bytes.set(file.storageKey,Buffer.from(bytes));return {generation:'fixture-generation'};}
  async get(file:MediaFile) {this.reads++;return Buffer.from(this.bytes.get(file.storageKey)!);}
}

test('durable media waits for storage before success and cold loads validate content without regeneration',async t=>{
  const root=mkdtempSync(join(process.env.KITCHEN_TEST_TMPDIR||tmpdir(),'pimi-blob-')),blobs=new Blobs();
  let release!:()=>void;const hold=new Promise<void>(resolve=>{release=resolve;});let saving=false;
  const dispose=configureDurableMedia(root,{get:file=>blobs.get(file),put:async(file,bytes)=>{saving=true;await hold;return blobs.put(file,bytes);}});
  t.after(()=>{dispose();rmSync(root,{recursive:true,force:true});});
  let finished=false;const operation=saveMedia(wave(),'source','audio/wav',root).then(file=>{finished=true;return file;});
  for(let i=0;!saving&&i<1000;i++)await new Promise(resolve=>setTimeout(resolve,5));
  assert.equal(saving,true,'The durable upload should start before the timeout.');
  assert.equal(finished,false);assert.equal(blobs.writes,0);release();const file=await operation;
  assert.equal(file.storageGeneration,'fixture-generation');assert.equal(blobs.writes,1);
  rmSync(mediaPath(file.storageKey,root));assert.deepEqual(await loadMedia(file,root),wave());assert.equal(blobs.reads,1);
  writeFileSync(mediaPath(file.storageKey,root),'corrupt cache');
  await assert.rejects(loadMedia(file,root),/media_checksum_mismatch/);
  rmSync(mediaPath(file.storageKey,root));blobs.bytes.set(file.storageKey,Buffer.from('corrupt object'));
  await assert.rejects(loadMedia(file,root),/media_checksum_mismatch/);assert.equal(existsSync(mediaPath(file.storageKey,root)),false);
});

test('cache eviction retains durable bytes and completed paid TTS survives cache loss before encoding',async t=>{
  const root=mkdtempSync(join(process.env.KITCHEN_TEST_TMPDIR||tmpdir(),'pimi-cold-')),media=join(root,'media'),path=join(root,'events.jsonl');
  const previous=process.env.KITCHEN_DATA_DIR;process.env.KITCHEN_DATA_DIR=root;
  const blobs=new Blobs();let dispose=configureDurableMedia(media,blobs,1),store=new Journal(path),ttsCalls=0,uploads=0;
  t.after(()=>{dispose();store.close();if(previous===undefined)delete process.env.KITCHEN_DATA_DIR;else process.env.KITCHEN_DATA_DIR=previous;rmSync(root,{recursive:true,force:true});});
  const first=await saveMedia(wave(),'source','audio/wav'),second=await saveMedia(wave(880),'source','audio/wav');
  assert.equal(existsSync(mediaPath(first.storageKey)),false);assert.equal(existsSync(mediaPath(second.storageKey)),true);
  assert.deepEqual(await loadMedia(first),wave());assert.equal(blobs.bytes.has(second.storageKey),true);
  const voiceConfig=()=>({apiKey:'fixture',voiceId:'fixture',voiceName:'fixture',enabled:true,sttModel:'scribe_v2',ttsModel:'eleven_multilingual_v2'});
  const meta=()=>({appSecret:'fixture',accessToken:'fixture',verifyToken:'fixture',phoneNumberId:'10001',wabaId:'10002',graphVersion:'v25.0',allowedSenders:[]});
  const create=()=>new VoiceReply(store,voiceConfig,meta,new AzureReply(store,()=>({apiKey:'fixture',endpoint:'https://fixture.openai.azure.com/openai/v1/',deployment:'fixture',enabled:false})),{
    download:async()=>{throw new Error('No download expected');},stt:async()=>{throw new Error('No transcription expected');},
    tts:async()=>{ttsCalls++;return {file:await saveMedia(wave(),'source','audio/wav'),httpStatus:200,requestId:undefined,requestCharacters:6};},
    encode:toVoiceOgg,upload:async()=>{uploads++;return {mediaId:'fixture-media',httpStatus:200};},
  });
  const before=create();await before.stage('reply','in:source','tts',{text:'Hello.'},()=>before.adapters.tts(voiceConfig(),'Hello.'));
  assert.equal(ttsCalls,1);
  store.close();dispose();rmSync(media,{recursive:true,force:true});mkdirSync(media,{mode:0o700});
  store=new Journal(path);dispose=configureDurableMedia(media,blobs,1);
  const resumed=await create().prepareNotice('reply','in:source','Hello.');
  assert.equal(ttsCalls,1);assert.equal(uploads,1);assert.equal(resumed.mediaId,'fixture-media');
  const encoded=store.events.find(e=>e.kind==='voice_stage_result'&&e.stage==='encode')!.result as MediaFile;
  assert.equal(encoded.mimeType,'audio/ogg');assert.ok(blobs.bytes.has(encoded.storageKey));
  rmSync(media,{recursive:true,force:true});await create().prepareNotice('reply','in:source','Hello.');
  assert.equal(ttsCalls,1);assert.equal(uploads,1);assert.ok(existsSync(mediaPath(encoded.storageKey)));
});

test('failed durable upload cannot report a successful media save',async t=>{
  const root=mkdtempSync(join(process.env.KITCHEN_TEST_TMPDIR||tmpdir(),'pimi-failed-'));
  const dispose=configureDurableMedia(root,{put:async()=>{throw new VoiceError('durable_media_unavailable',503);},get:async()=>{throw Error('Unexpected read');}});
  t.after(()=>{dispose();rmSync(root,{recursive:true,force:true});});
  await assert.rejects(saveMedia(wave(),'source','audio/wav',root),/durable_media_unavailable/);
});
