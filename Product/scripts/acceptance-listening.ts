// Local-only listening page over already-generated, checksum-verified samples.
import {readFileSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {loadEnvironment,privateDirectory} from '../src/config.ts';
import {readMedia} from '../src/media.ts';
loadEnvironment();const root=join(privateDirectory(),'meal-outcome-validation-2026-10-10','acceptance-round-2026-10-11');
const escape=(value:unknown)=>String(value??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]!));
const rows=[];
for(const [language,label] of [['en','English'],['hi','Hindi'],['ta','Tamil']]){
  const sample=JSON.parse(readFileSync(join(root,`speech-${language}.json`),'utf8')),transcript=JSON.parse(readFileSync(join(root,`transcript-${language}.json`),'utf8'));
  if(sample.status!=='completed'||transcript.status!=='completed'||transcript.sourceHash!==sample.result.file.sha256)throw Error('Sample or transcript receipt is incomplete.');
  const file=sample.result.file;readMedia(file,join(root,'speech-media'));if(file.durationSeconds>30)throw Error('Sample exceeds approved duration.');
  rows.push(`<section><h2>${label}</h2><audio controls preload="metadata" src="speech-media/${escape(file.storageKey)}"></audio><p>${escape(sample.script)}</p><details><summary>Machine transcript</summary><p>${escape(transcript.result.text)}</p></details><p>${file.durationSeconds.toFixed(1)} seconds</p></section>`);
}
const path=join(root,'listening.html');writeFileSync(path,`<!doctype html><html lang="en"><meta charset="utf-8"><title>Pimi voice checks</title><style>body{font:18px system-ui;max-width:760px;margin:40px auto;padding:0 20px;line-height:1.5}section{border-top:1px solid #ccc;padding:18px 0}audio{width:100%}</style><h1>Pimi voice checks</h1><p>These are synthetic recipe narrations using the configured voice. They test the speech service; they are not a recording of a real conversation.</p><p>Listen for clear, natural speech and the correct meaning: <strong>two carrots, half a cup of lentils, no ghee, two servings.</strong> Judge only languages you understand. Tell me if a sample sounds awkward or changes the meaning.</p>${rows.join('')}<p>This page and its audio are local files. Nothing is uploaded or published by opening it.</p></html>`,{mode:0o600});
console.log(JSON.stringify({listeningPage:path,samples:3,checksumsVerified:true,paidCalls:0}));
