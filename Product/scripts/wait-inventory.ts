// Read-only live-test observer. The application, not this script, owns and executes the deadline.
import { setTimeout as delay } from 'node:timers/promises';
type Summary={checks:{state:string;deadline?:string}[];shoppingSnapshots:number};
async function summary():Promise<Summary>{const r=await fetch('http://127.0.0.1:3181/kitchen-summary',{signal:AbortSignal.timeout(5000)});if(!r.ok)throw new Error('Local workflow unavailable.');return await r.json() as Summary;}
const before=await summary(),active=before.checks.filter(c=>c.state==='checking' && c.deadline);
if(active.length!==1)throw new Error('Expected one running timed phone check; inspect current state.');
const deadline=active[0].deadline!;
const wait=Math.max(0,Date.parse(deadline)+8000-Date.now());
if(wait>15*60000)throw new Error('Observer wait exceeds the supervised test bound.');
console.log(JSON.stringify({observer:'read_only',deadline,waitMilliseconds:wait}));
await delay(wait);
console.log(JSON.stringify({observedAt:new Date().toISOString(),...await summary()}));
