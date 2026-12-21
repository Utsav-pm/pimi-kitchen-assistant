import {readFileSync,readdirSync} from 'node:fs';
import {join} from 'node:path';
import {loadEnvironment,privateDirectory} from '../src/config.ts';
loadEnvironment();const id=process.argv[2],attempt=process.argv[3];if(!/^A(?:0[1-9]|1[0-2])$/.test(id||'')||attempt&&!/^\d{1,2}$/.test(attempt))throw Error('Supply case A01–A12 and optional attempt number.');
const root=join(privateDirectory(),'meal-outcome-validation-2026-10-10','acceptance-round-2026-10-11');
for(const directory of readdirSync(root).filter(n=>n.startsWith(id+'-')&&(!attempt||n.endsWith('attempt'+attempt))).sort()){
  let result:any;try{result=JSON.parse(readFileSync(join(root,directory,'outcome.json'),'utf8'));}catch{console.log(JSON.stringify({directory,incomplete:true}));continue;}
  console.log(JSON.stringify({directory,machinePassed:result.machinePassed,error:result.error,checks:result.checks,turns:result.turns?.map((t:any)=>({step:t.step,input:t.input,calls:t.calls,sent:t.sent,failures:t.failures,
    messages:Object.values(t.state?.records||{}).filter((r:any)=>r.kind==='outgoing').map((r:any)=>({role:r.role,text:r.text,speech:r.speech,reaction:r.reaction,choices:r.choices,source:r.source})),
    meals:Object.values(t.state?.records||{}).filter((r:any)=>r.kind==='meal').map((m:any)=>({id:m.id,headcount:m.headcount,dishIds:m.dishIds,needed:m.needed,readiness:m.readiness,procurement:m.procurement,cooking:m.cooking,stockChecker:m.stockChecker,stockCheckerBasis:m.stockCheckerBasis,question:m.question})),
    dishes:Object.values(t.state?.records||{}).filter((r:any)=>r.kind==='dish').map((d:any)=>({name:d.name,status:d.status,ingredients:d.ingredients,method:d.method,references:d.references,complete:d.complete})),
    memories:Object.values(t.state?.records||{}).filter((r:any)=>r.kind==='memory'),profile:t.state?.records?.profile,
    sources:Object.values(t.state?.records||{}).filter((r:any)=>r.kind==='source_job').map((j:any)=>({operation:j.operation,status:j.status,coverage:j.result?.coverage,audioCoverage:j.result?.audioCoverage,transcript:j.result?.transcript,visualCoverage:j.result?.visualCoverage}))}))}));
}
