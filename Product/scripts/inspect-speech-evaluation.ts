// Content-free inspection of private speech evaluation evidence.
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
const rows=readFileSync(join(process.argv[2],'evidence.jsonl'),'utf8').trim().split('\n').map(x=>JSON.parse(x));
for(const row of rows.filter(r=>r.kind==='model_result')){
  let value:any;try{value=JSON.parse(row.outputText);}catch{continue;}
  if(typeof value.speech_hi!=='string')continue;
  const chars=[...new Set([...value.speech_hi as string].filter(c=>/[^\p{Script=Devanagari}\s।॥,.;:!?…'’"“”]/u.test(c)||/[०-९]/.test(c)))];
  console.log(JSON.stringify({stage:row.key.match(/evaluation-\d+.*(write:\d+)/)?.[1],status:row.status,invalidCodepoints:chars.map(c=>'U+'+c.codePointAt(0)!.toString(16).toUpperCase()),characters:value.speech_hi.length}));
}
for(const row of rows.filter(r=>r.kind==='speech_evaluation_audio'))console.log(JSON.stringify({audio:true,seconds:row.file.durationSeconds,backReview:row.backReview.status==='completed'?{approved:JSON.parse(row.backReview.outputText).approved,issueCount:JSON.parse(row.backReview.outputText).issues?.length}:{status:row.backReview.status}}));
