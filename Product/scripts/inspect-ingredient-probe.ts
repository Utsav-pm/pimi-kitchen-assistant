// Content-free diagnosis of explicitly selected synthetic probe files. No provider calls.
import { readJournal } from '../src/journal.ts';
import { parseIntent } from '../src/kitchen-intent.ts';
for(const file of process.argv.slice(2)) {
  const events=readJournal(file);
  const rows=events.filter(e=>e.kind==='model_result').map(e=>{
    const attempt=events.find(a=>a.kind==='model_attempt' && a.key===e.key);
    const request=attempt?.request as {input:{content:string}[]}|undefined;
    const current=request?JSON.parse(request.input[0].content).currentMessage:'';
    let parsed,parseError;
    try {parsed=parseIntent(String(e.outputText),current);}catch(err){parseError=err instanceof SyntaxError?'invalid_json':err instanceof Error?err.message:'invalid';}
    return {status:e.status,reason:e.reason,parseError,intent:parsed?.intent,listAction:parsed?.listAction,complete:parsed?.complete,multipart:parsed?.multipart,
      items:parsed?.items.length,selections:parsed?.selections.length,hasCycle:!!parsed?.cycleId,hasReference:!!parsed?.referenceKey,
      validationFailed:events.some(r=>r.kind==='kitchen_validation_failed' && `kitchen:${r.key}:interpret`===e.key)};
  });console.log(JSON.stringify(rows));
}
