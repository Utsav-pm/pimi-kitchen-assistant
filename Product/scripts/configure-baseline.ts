// Explicit owner-local policy update. Preserves every other household setting and enabled meal.
import { loadEnvironment,privateDirectory,Settings } from '../src/config.ts';
import { readDatabaseEvents } from '../src/postgres.ts';
import { household } from '../src/households.ts';
process.umask(0o077);loadEnvironment();
if(process.argv[2]!=='--needed-unless-available')throw new Error('Explicit baseline-policy approval flag required.');
const settings=new Settings(privateDirectory()),h=household(await readDatabaseEvents(settings.databaseUrl()));
if(!h)throw new Error('Initial household missing.');
const base='http://127.0.0.1:3181',page=await fetch(base);
if(!page.ok)throw new Error('Local setup unavailable.');
const csrf=(await page.text()).match(/name="csrf" value="([^"]+)"/)?.[1];
if(!csrf)throw new Error('Reload local setup.');
const body=new URLSearchParams({csrf,action:'save_household',revision:String(h.revision),rules:JSON.stringify({...h.rules,inventoryBaselineMode:'needed'}),
  enabledMeals:h.records.filter(r=>r.kind==='meal' && r.status==='enabled').map(r=>r.id).join(',')});
const response=await fetch(base,{method:'POST',redirect:'manual',headers:{Origin:base},body});
if(response.status!==303)throw new Error(`Local policy update refused (HTTP ${response.status}); reload state before retrying.`);
console.log(JSON.stringify({at:new Date().toISOString(),configured:true,inventoryBaselineMode:'needed'}));
