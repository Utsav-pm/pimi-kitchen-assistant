// Isolated synthetic rehearsal only. This script cannot connect to the hosted database.
import assert from 'node:assert/strict';
import {mkdtempSync,readFileSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {homedir,userInfo} from 'node:os';
import {execFileSync} from 'node:child_process';
import {createServer} from 'node:net';
import pg from 'pg';
import {postgresBin} from '../src/local-database.ts';
import {migrateDatabase,PostgresStore} from '../src/postgres.ts';
import {ParticipantRoles} from '../src/participants.ts';
import {commitHouse,defaultRules,household,initialHousehold} from '../src/households.ts';
import {initializeAgent,agentState} from '../src/agent-state.ts';
import {MealRuntime} from '../src/meal-runtime.ts';
import {MealWorkspace,stateOf,recordsOf,profileOf,sourceFrom,commitMeal} from '../src/meal-domain.ts';
import {nextSetup} from '../src/meal-setup.ts';
import {AzureReply,conversationText} from '../src/ai-reply.ts';
import {VoiceReply} from '../src/voice-reply.ts';

const inventoryPath=process.argv[2];
if(!inventoryPath)throw Error('Pass the private read-only inventory path.');
const inventory=JSON.parse(readFileSync(inventoryPath,'utf8'));
const keep=['schema_migrations','participants','household_memberships','households','runtime_settings','runtime_settings_versions','journal_imports'];
const clear=['catalog_delegations','checkin_notifications','coordination_outbox','coordination_questions','coordination_reminders','coordination_reviews','coordination_state','coordination_tasks','coordination_threads','household_instructions','household_needs','household_rule_versions','kitchen_records','learned_memories','learned_memory_versions','meal_ingredient_sets','meal_ingredient_versions','meal_outcome_state','meals','memory_jobs','message_artifacts','message_events','messages','model_runs','outbound_operations','participant_settings','voice_stages','worker_scan_cursors'];
assert.deepEqual(Object.keys(inventory.counts).sort(),[...keep,...clear,'capture_events'].sort(),'Unreviewed database table');
assert.equal(inventory.households.length,1,'This reset plan is limited to the existing single household');
for(const fk of inventory.constraints)if(keep.includes(fk.table_name))assert.ok(keep.includes(fk.referenced_table),'A preserved table references reset data');

// Explicit columns/allowlists, no CASCADE and no migration/identity sequence resets.
// Receipt shells retain only deduplication identity, not chat text, sender or household context.
const sql=`TRUNCATE TABLE ${clear.map(n=>'"'+n+'"').join(', ')} RESTRICT;
DELETE FROM capture_events WHERE kind NOT IN ('participant_bound','message_received');
UPDATE capture_events SET payload=jsonb_build_object('kind',kind,'key',event_key,'at',recorded_at,'resetTombstone',true,'message',jsonb_build_object('type','reset_tombstone')) WHERE kind='message_received';
UPDATE capture_events SET payload=payload-'lastInboundAt' WHERE kind='participant_bound';
INSERT INTO capture_events(kind,event_key,recorded_at,payload)
SELECT 'reply_skipped',event_key,now(),jsonb_build_object('kind','reply_skipped','key',event_key,'at',now(),'reason','fresh_test_reset') FROM capture_events WHERE kind='message_received';
UPDATE households SET revision=0;
UPDATE participants SET last_inbound_at=NULL;`;

const base='/var/folders/g9/d740tydx031cl1cd3_rdz1t80000gn/T/opencode';
const root=mkdtempSync(join(base,'pimi-reset-')),data=join(root,'pg');
const run=(name:string,args:string[])=>execFileSync(postgresBin(name),args,{stdio:'pipe',timeout:60000});
const listener=createServer();await new Promise<void>(r=>listener.listen(0,'127.0.0.1',r));const port=(listener.address() as {port:number}).port;await new Promise<void>(r=>listener.close(()=>r()));
const connection=`postgresql://${encodeURIComponent(userInfo().username)}@127.0.0.1:${port}/postgres`;
let started=false,store:PostgresStore|undefined,client:pg.Client|undefined;
const config={accessToken:'fixture',appSecret:'fixture',verifyToken:'fixture',phoneNumberId:'10001',wabaId:'10002',graphVersion:'v25.0',allowedSenders:['10000000001']};
const azure={enabled:true,apiKey:'fixture',endpoint:'https://unit-test.invalid/openai/v1/',deployment:'fixture'};
const voiceConfig={enabled:true,apiKey:'fixture',voiceId:'fixture',voiceName:'fixture',sttModel:'scribe_v2',ttsModel:'eleven_multilingual_v2'};
const makeRuntime=(s:PostgresStore,r:ParticipantRoles)=>new MealRuntime(s,r,()=>azure,new VoiceReply(s,()=>voiceConfig,()=>config,new AzureReply(s,()=>azure)),{audioLanguages:['en','hi'],model:async()=>{throw Error('No model calls allowed in reset rehearsal');}});
try{
  run('initdb',['-D',data,'--auth=trust','--no-locale','-E','UTF8']);
  run('pg_ctl',['-D',data,'-l',join(root,'postgres.log'),'-o',`-p ${port} -h 127.0.0.1 -k ''`,'-w','start']);started=true;
  await migrateDatabase(connection);store=await PostgresStore.open(connection);
  const roles=new ParticipantRoles(store,()=>config);await roles.initialize();await roles.bindCook('10000000002',true);
  await commitHouse(store,undefined,initialHousehold,'synthetic-old-kitchen',[{id:'D01',kind:'meal',version:1,status:'enabled',name:'Synthetic old dish',category:'dinner',evidence:'fixture'}],{},defaultRules);
  await initializeAgent(store,roles,initialHousehold);
  const runtime=makeRuntime(store,roles);await runtime.initialize(initialHousehold);
  assert.ok(recordsOf(stateOf(store,initialHousehold),'dish').length,'Fixture must demonstrate legacy catalog import');
  const message={id:'reset-fixture',from:config.allowedSenders[0],type:'text',text:{body:'Synthetic old preference: always serve soup'},timestamp:String(Math.floor(Date.now()/1000))};
  const event=await store.append({kind:'message_received',key:'10001:reset-fixture',phoneNumberId:config.phoneNumberId,message,...roles.stamp(message)});
  const ws=new MealWorkspace(stateOf(store,initialHousehold),sourceFrom(event,message.text.body));
  ws.put({id:'memory:fixture',kind:'memory',version:0,source:event.key!,updatedAt:'',topic:'fixture',value:'Synthetic old preference',category:'preference',audience:'self',binding:roles.active('owner')!.bindingKey,basis:'explicit',mealId:null,expiresOn:null,status:'active',support:[event.key!]});
  await commitMeal(store,stateOf(store,initialHousehold),[...ws.changed.values()],'fixture-memory');
  const bindings=roles.bindings();await store.close();store=undefined;
  client=new pg.Client({connectionString:connection});await client.connect();
  await client.query("INSERT INTO runtime_settings(id,revision,payload) VALUES ('primary',1,'{\"metadata\":{\"processingPaused\":true},\"secrets\":{}}')");
  const preserved=async()=>{const out:Record<string,unknown>={};for(const table of keep)out[table]=(await client!.query(`SELECT to_jsonb(t) AS row FROM "${table}" t ORDER BY to_jsonb(t)::text`)).rows;return out;};
  const before=await preserved();
  await client.query('BEGIN');await client.query('SELECT pg_advisory_xact_lock(1717103,1)');await client.query(sql);
  for(const table of clear)assert.equal(Number((await client.query(`SELECT count(*) AS n FROM "${table}"`)).rows[0].n),0);
  // A failed/abandoned operation must restore even the truncated tables.
  await client.query('ROLLBACK');assert.deepEqual(await preserved(),before);
  assert.equal(Number((await client.query('SELECT count(*) AS n FROM messages')).rows[0].n),1);
  await client.query('BEGIN');await client.query('SELECT pg_advisory_xact_lock(1717103,1)');await client.query(sql);await client.query('COMMIT');
  const after=await preserved();for(const table of keep.filter(t=>!['households','participants'].includes(t)))assert.deepEqual(after[table],before[table],`Preserve ${table}`);
  store=await PostgresStore.open(connection);
  assert.equal(store.pending().length,0);assert.ok(store.has('message_received',event.key!));
  assert.ok(!JSON.stringify(store.events).includes('Synthetic old'));
  assert.equal(conversationText(store.events,store.events.find(e=>e.kind==='message_received')!)||'','');
  assert.equal(agentState(store.events,initialHousehold),undefined);
  const freshRoles=new ParticipantRoles(store,()=>config);await freshRoles.initialize();assert.deepEqual(freshRoles.bindings(),bindings);
  // The hosted startup guard requires an existing empty kitchen shell before worker restart.
  await commitHouse(store,undefined,initialHousehold,'fresh-test-reset-bootstrap',[],{},defaultRules);
  assert.ok(household(store.events));assert.deepEqual(household(store.events)!.records,[]);
  const fresh=makeRuntime(store,freshRoles);await fresh.initialize(initialHousehold);
  const state=stateOf(store,initialHousehold);
  assert.deepEqual(Object.keys(state.records).sort(),['profile',...bindings.map(b=>`member:${b.bindingKey}`)].sort());
  assert.equal(profileOf(state)?.communicationConfirmed,false);assert.equal(profileOf(state)?.timezoneConfirmed,false);
  assert.equal(nextSetup(state,bindings.find(b=>b.role==='owner')!.bindingKey,freshRoles)?.field,'text');
  assert.equal(store.pending().length,0);
  await store.close();store=await PostgresStore.open(connection);
  assert.deepEqual(stateOf(store,initialHousehold),state);assert.equal(store.pending().length,0);
  const result={passed:true,syntheticPostgres:true,liveModified:false,tableCoverage:36,clearedTables:clear.length,preservedTables:keep.length,rollbackVerified:true,coldRestartVerified:true,oldReceiptDeduplication:true,blankLanguageSetup:true,providerCalls:0,
    limitations:['No live reset or hosted restart','Media deletion and backup retention await approval','Late previously unseen webhooks are outside receipt deduplication coverage']};
  writeFileSync(join(root,'reset.sql'),sql,{mode:0o600});
  writeFileSync(join(root,'result.json'),JSON.stringify(result,null,2),{mode:0o600});
  console.log(JSON.stringify({...result,rehearsalDirectory:root},null,2));
}finally{
  await store?.close().catch(()=>{});await client?.end().catch(()=>{});
  if(started)run('pg_ctl',['-D',data,'-m','fast','-w','stop']);
}
