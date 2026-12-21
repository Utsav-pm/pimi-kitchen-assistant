// Read-only same-snapshot comparison of the historical and current pending algorithms.
import {loadEnvironment,Settings,privateDirectory} from '../src/config.ts';
import {databaseClient} from '../src/postgres.ts';
import {pendingMessages} from '../src/store.ts';
import type {JournalEvent} from '../src/journal.ts';
loadEnvironment();const client=databaseClient(new Settings(privateDirectory()).databaseUrl());
try{
  await client.connect();await client.query('BEGIN READ ONLY');
  const events=(await client.query("SELECT kind,payload->>'key' key FROM capture_events ORDER BY id")).rows as JournalEvent[];
  await client.query('COMMIT');
  const previous=(events:JournalEvent[])=>{const has=(kind:string,key:string)=>events.some(e=>e.kind===kind&&e.key===key);
    return events.filter(e=>e.kind==='message_received'&&e.key&&!has('reply_skipped',e.key)&&!has('reply_complete',e.key)&&(has('reply_plan',e.key)?!has('reply_complete',e.key):!has('reply_attempt',e.key)));};
  const oldKeys=previous(events).map(e=>e.key),newKeys=pendingMessages(events).map(e=>e.key);if(JSON.stringify(oldKeys)!==JSON.stringify(newKeys))throw Error('pending_semantics_changed');
  const iterations=95,measure=(fn:()=>unknown)=>{const start=performance.now();for(let i=0;i<iterations;i++)fn();return Math.round((performance.now()-start)*100)/100;};
  console.log(JSON.stringify({events:events.length,iterations,matchingPendingKeys:true,pending:oldKeys.length,historicalMs:measure(()=>previous(events)),currentMs:measure(()=>pendingMessages(events))}));
}catch{console.error('Pending benchmark failed; no measurement claimed.');process.exitCode=1;}finally{await client.end().catch(()=>{});}
