// Approved paid speech evaluation. Evidence/audio stay private; no WhatsApp sends or production state writes.
import {mkdtempSync,readFileSync,writeFileSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {createHash} from 'node:crypto';
import {loadEnvironment,privateDirectory,Settings} from '../src/config.ts';
import {Journal} from '../src/journal.ts';
import {SpeechScripts,speechReviewRequest} from '../src/speech-script.ts';
import {generateAzure} from '../src/azure.ts';
import {synthesize,transcribe} from '../src/elevenlabs.ts';
import {saveMedia,toVoiceOgg,readMedia,probeAudio} from '../src/media.ts';

process.umask(0o077);loadEnvironment();
if(process.argv[2]!=='--approved'||!process.argv[3])throw new Error('Requires --approved and the owner-supplied recording path.');
const settings=new Settings(privateDirectory()),root=mkdtempSync(join(privateDirectory(),'speech-v2-evaluation-'));
const store=new Journal(join(root,'evidence.jsonl')),scripts=new SpeechScripts(store,()=>settings.azure());
console.log(JSON.stringify({evaluationDirectory:root,noWhatsAppSends:true}));
const view=await (await fetch('http://127.0.0.1:3181/review/export?role=cook&from=2026-09-28&limit=200')).json() as any;
const coordination=await (await fetch('http://127.0.0.1:3181/coordination/export')).json() as any;
const source=coordination.records.filter((r:any)=>r.kind==='message'&&r.recipientRole==='cook').at(-1)?.text;
if(typeof source!=='string'||!source)throw new Error('No saved cook message to evaluate.');
const supplied=await saveMedia(readFileSync(resolve(process.argv[3])),'source','audio/ogg',root);
const candidates=view.messages.filter((m:any)=>m.direction==='outgoing'&&m.type==='audio'&&m.attachedAudio?.hasAudio);
let matching:any;
for(const m of candidates.slice(-4)){
  const response=await fetch(`http://127.0.0.1:3181/review/audio?household=${encodeURIComponent(view.household)}&artifact=${encodeURIComponent(m.attachedAudio.ref)}`);
  if(response.ok&&createHash('sha256').update(Buffer.from(await response.arrayBuffer())).digest('hex')===supplied.sha256){matching=m;break;}
}
// Source association is explicit. Do not silently treat a different saved message as the reported one.
if(!matching)throw new Error('Supplied recording does not byte-match a recent saved cook audio; inspect privately before generation.');
const written=view.messages.find((m:any)=>m.direction==='outgoing'&&m.type==='text'&&m.source===matching.source&&m.text===source);
if(!written)throw new Error('Recording and latest written message source association could not be verified.');
await store.append({kind:'speech_evaluation_source',source,oldScript:matching.attachedAudio.text,file:supplied,sourceMessageRef:written.ref});
console.log(JSON.stringify({step:'original',matchedStoredAudio:true,durationSeconds:supplied.durationSeconds,scriptHasDigits:/[0-9०-९]/.test(matching.attachedAudio.text),scriptHasSymbols:/[+()]/.test(matching.attachedAudio.text)}));
const cases=[source,
  'Kal 30 September ko breakfast ke liye poha + dahi. Chawal nahi chahiye. Dahi (0.5 kg) aur peanuts (250g) available hain ya nahi, check karke batayein.',
  'Option 1: dal / rajma. Dono nahi, koi ek. Oil 1/2 litre aur 1.25kg atta check karna hai; abhi order mat kijiye.',
  'Do se teen log aa sakte hain. Lunch 12:30 baje hai. Salt 2 packets, har packet 500 g. Pehle quantity confirm kijiye.'
];
for(let i=0;i<cases.length;i++){
  const at=performance.now();
  try{
    const script=await scripts.convert(`evaluation-${i}`,`evaluation-source-${i}`,cases[i]);
    await store.append({kind:'speech_evaluation_case',key:String(i),source:cases[i],script,status:'approved',durationMs:Math.round(performance.now()-at)});
    console.log(JSON.stringify({step:'script',case:i,status:'approved',durationMs:Math.round(performance.now()-at)}));
    if(i===0){
      // One corrected sample; human listening remains the pronunciation acceptance test.
      const audio=await synthesize(settings.voice(),script,fetch,root),opus=await toVoiceOgg(audio.file,root);
      writeFileSync(join(root,'corrected-cook-note.ogg'),readMedia(opus,root),{mode:0o600});
      const back=await transcribe(settings.voice(),opus,fetch,root);
      const check=await generateAzure(settings.azure(),speechReviewRequest(settings.azure().deployment,cases[i],back.text));
      await store.append({kind:'speech_evaluation_audio',script,file:opus,transcript:back.text,backReview:check,info:await probeAudio(join(root,'corrected-cook-note.ogg'))});
      console.log(JSON.stringify({step:'audio',durationSeconds:opus.durationSeconds,backTranscriptionReview:check.status==='completed'?JSON.parse(check.outputText||'{}').approved:null,listeningAcceptance:'pending'}));
    }
  }catch(error){await store.append({kind:'speech_evaluation_case',key:String(i),status:'failed',reason:error instanceof Error?error.message:'unknown'});console.log(JSON.stringify({step:'case',case:i,status:'failed',reason:error instanceof Error?error.message:'unknown'}));process.exitCode=1;}
}
console.log(JSON.stringify({step:'summary',modelCalls:store.events.filter(e=>e.kind==='model_attempt').length,reportedTokens:store.events.filter(e=>e.kind==='model_result').reduce((n,e)=>n+Number((e.usage as any)?.totalTokens||0),0)}));
await store.close();
