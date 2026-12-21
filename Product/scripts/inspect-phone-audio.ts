// Inspect an owner-supplied audio file without printing personal transcript content.
import { createHash } from 'node:crypto';
import { readFileSync,writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadEnvironment,privateDirectory,Settings } from '../src/config.ts';
import { databaseClient } from '../src/postgres.ts';
import { probeAudio,saveMedia } from '../src/media.ts';
import { transcribe } from '../src/elevenlabs.ts';
process.umask(0o077);loadEnvironment();
const path=process.argv[2];if(!path)throw new Error('Supply the audio path.');
const settings=new Settings(privateDirectory()),info=await probeAudio(path),bytes=readFileSync(path),sha=createHash('sha256').update(bytes).digest('hex');
const client=databaseClient(settings.databaseUrl());
try {
  await client.connect();
  const match=(await client.query('SELECT source_key,text_content FROM message_artifacts WHERE sha256=$1',[sha])).rows[0];
  let script='';
  if(match) script=match.text_content || (await client.query("SELECT text_content FROM message_artifacts WHERE source_key=$1 AND kind='tts_script' ORDER BY version DESC LIMIT 1",[match.source_key])).rows[0]?.text_content || '';
  let transcribed=false;
  if(!script) {
    const file=await saveMedia(bytes,'source','audio/ogg');
    const result=await transcribe(settings.voice(),file);script=result.text;transcribed=true;
    writeFileSync(join(privateDirectory(),`phone-audio-inspection-${Date.now()}.json`),JSON.stringify({file,result}),{flag:'wx',mode:0o600});
  }
  console.log(JSON.stringify({durationSeconds:info.durationSeconds,codec:info.codec,channels:info.channels,matchedRecordedAudio:!!match,transcribed,
    containsIsoDate:/\d{4}-\d{2}-\d{2}/.test(script),containsMealCode:/\b[BLD]\d{2}\b/.test(script),containsSentenceDate:/आज|कल|Aaj|Kal/i.test(script)}));
} finally {await client.end();}
