// Approved synthetic verification against an isolated PostgreSQL cluster. No Meta
// adapter can contact the network. Source fetches and TTS are simulated here.
import assert from 'node:assert/strict';
import {mkdirSync,mkdtempSync,readFileSync,writeFileSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {userInfo} from 'node:os';
import {createServer} from 'node:net';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import pg from 'pg';
import {loadEnvironment,Settings,privateDirectory} from '../src/config.ts';
import {postgresBin} from '../src/local-database.ts';
import {PostgresStore,migrateDatabase} from '../src/postgres.ts';
import {ParticipantRoles} from '../src/participants.ts';
import {MealRuntime} from '../src/meal-runtime.ts';
import {MealDelivery} from '../src/meal-delivery.ts';
import {MealResearch} from '../src/meal-research.ts';
import {MealWorkspace,stateOf,memberOf,profileOf,recordsOf,sourceFrom,commitMeal} from '../src/meal-domain.ts';
import {VoiceReply} from '../src/voice-reply.ts';
import {AzureReply} from '../src/ai-reply.ts';
import {callAgent} from '../src/agent-model.ts';
import {ReliabilityBudget} from './acceptance-budget.ts';

if(!process.argv.includes('--approved'))throw Error('Explicit capped testing approval required.');
process.umask(0o077);loadEnvironment();const settings=new Settings(privateDirectory()),azure=settings.azure();assert.ok(azure.enabled&&azure.apiKey);
const root=join(privateDirectory(),'coordination-reliability-validation-2026-10-17');mkdirSync(root,{recursive:true,mode:0o700});const budget=new ReliabilityBudget(root,true),run=mkdtempSync(join(root,'run-'));
const save=(name:string,data:unknown)=>writeFileSync(join(run,name),JSON.stringify(data,null,2),{mode:0o600,flush:true});
const fingerprint=createHash('sha256');for(const path of ['src/household-conversation.ts','src/household-conversation-model.ts','src/meal-runtime.ts','src/meal-delivery.ts','src/meal-sessions.ts','src/postgres.ts'])fingerprint.update(readFileSync(path));const sourceFingerprint=fingerprint.digest('hex');
const listener=createServer();await new Promise<void>(r=>listener.listen(0,'127.0.0.1',r));const port=(listener.address() as {port:number}).port;await new Promise<void>(r=>listener.close(()=>r()));
const command=(name:string,args:string[])=>execFileSync(postgresBin(name),args,{stdio:'pipe',timeout:60000});let started=false,admin:pg.Client|undefined,store:PostgresStore|undefined;const reports:any[]=[];
const arg=(name:string)=>{const i=process.argv.indexOf(name);return i<0?undefined:process.argv[i+1];};
const cases:Record<string,{role:'owner'|'cook';text:string;expect?:string}[]>={
  flow:[{role:'cook',text:'Aaj dinner mein kya banana hai?'},{role:'owner',text:'For dinner today, five people will have my lentil stew. I will provide the recipe.'},{role:'owner',text:'For the stew use 250 g lentils, 2 tomatoes, 1 teaspoon oil and salt to taste. Simmer everything in water until soft. This is the complete ingredient list and method for five.'},{role:'owner',text:'I will check the ingredients myself.'},{role:'owner',text:'All the ingredients for this dinner are here. Do not contact the cook yet.',expect:'no_cook'},{role:'owner',text:'Please tell the cook to start this dinner now and pass on the method I gave you.',expect:'cook'},{role:'owner',text:'Send this link to the cook as an additional reference: https://example.com/stew-video . Just forward the link; do not read it or repeat the start instruction.',expect:'link'},{role:'owner',text:'Start a new session for tomorrow lunch. I want a different dish for two people. Ask me for the ingredients.',expect:'new_session'}],
  memory:[{role:'owner',text:'Remember for all my future meals: I prefer mild food. This is my personal preference, not a household rule.',expect:'memory'},{role:'owner',text:'Tonight dinner is for four people. I have not chosen a dish.'},{role:'owner',text:'All ingredients for yesterday dinner arrived yesterday. That says nothing about tonight. What do you need from me for tonight?',expect:'no_cook'}],
  ingredients:[{role:'owner',text:'For dinner today plan vegetable soup for three. I will provide its ingredients and method.'},{role:'owner',text:'Ingredients needed: 2 carrots, 1 potato, 1 teaspoon oil and salt to taste. Boil the chopped vegetables in water until soft; stir in the oil and salt. That is the full recipe for three. The cook knows this method.'},{role:'owner',text:'Correction to this recipe: also add 1 tomato to the ingredients. I am changing the recipe, not reporting stock.',expect:'ingredient_update'},{role:'owner',text:'I have not checked the ingredients. Can you explain what is still needed without contacting anyone?',expect:'no_cook'}],
  research:[{role:'owner',text:'Please search public recipe ideas for lentil soup. Do not contact the cook or adopt a recipe yet.',expect:'search'}],
};
const selected=arg('--case')||'flow';if(!cases[selected])throw Error('Choose a known synthetic case.');
const resume=arg('--resume-run'),from=Number(arg('--from-step')||1);if(!Number.isInteger(from)||from<1||from>cases[selected].length||resume&&!resolve(resume).startsWith(resolve(root)+'/run-'))throw Error('Invalid synthetic resume');
const cluster=join(resume||run,'postgres');
try{
  if(!resume)command('initdb',['-D',cluster,'--auth=trust','--no-locale','-E','UTF8']);command('pg_ctl',['-D',cluster,'-l',join(run,'postgres.log'),'-o',`-p ${port} -h 127.0.0.1 -k ''`,'-w','start']);started=true;
  admin=new pg.Client({host:'127.0.0.1',port,user:userInfo().username,database:'postgres'});await admin.connect();const database='kitchen_test_reliability';if(!resume)await admin.query(`CREATE DATABASE ${database}`);const connection=`postgresql://${encodeURIComponent(userInfo().username)}@127.0.0.1:${port}/${database}`;await migrateDatabase(connection);store=await PostgresStore.open(connection);
  const config={accessToken:'synthetic',appSecret:'synthetic',verifyToken:'synthetic',phoneNumberId:'10001',wabaId:'10002',graphVersion:'v25.0',allowedSenders:['10000000001']};let clock=Math.floor(Date.now()/1000)*1000,serial=0;
  serial=store.events.filter(e=>e.kind==='message_received').length;
  const roles=new ParticipantRoles(store,()=>config,()=>clock);await roles.initialize();if(!resume)await roles.bindCook('10000000002',true);
  const voice=new VoiceReply(store,()=>({enabled:false,apiKey:'synthetic',voiceId:'synthetic',voiceName:'synthetic',sttModel:'scribe_v2',ttsModel:'eleven_multilingual_v2'}),()=>config,new AzureReply(store,()=>azure));
  const runtime=new MealRuntime(store,roles,()=>azure,voice,{householdLed:true,research:new MealResearch(async()=>{throw Error('Unrequested external fetch forbidden in this fixture');}),model:async(c,r,s)=>{budget.reserve('model');return callAgent(c,r,fetch,s);}});runtime.debounceMs=0;await runtime.initialize('home:initial');
  const receive=async(text:string,role:'owner'|'cook')=>{clock=Math.max(clock+1000,Math.floor(Date.now()/1000)*1000);const m={id:`wamid.synthetic-${++serial}`,from:role==='owner'?config.allowedSenders[0]:'10000000002',type:'text',text:{body:text},timestamp:String(Math.floor(clock/1000))};return store!.append({kind:'message_received',key:`10001:${m.id}`,phoneNumberId:'10001',message:m,...roles.stamp(m)});};
  if(!resume){const setup=await receive('Synthetic setup','owner'),opening=await receive('Synthetic cook window','cook');for(const e of [setup,opening])await store.append({kind:'reply_complete',key:e.key});
  const before=stateOf(store,'home:initial'),ws=new MealWorkspace(before,sourceFrom(setup,'Synthetic setup'));for(const b of roles.bindings())ws.put({...memberOf(ws.state,b.bindingKey)!,textLanguage:b.role==='owner'?'en':'hinglish',audioLanguage:null,confirmed:true});ws.put({...profileOf(ws.state)!,timezone:'Asia/Kolkata',timezoneConfirmed:true,communicationConfirmed:true,learning:false});await commitMeal(store,before,[...ws.changed.values()],'fixture-setup');}
  const sent:{role:string;text:string}[]=[];const send=async(_c:unknown,to:string,text:string)=>{sent.push({role:to===config.allowedSenders[0]?'owner':'cook',text});return {status:'accepted' as const,messageId:`simulated-${run.split('/').at(-1)}-${sent.length}`};};const delivery=new MealDelivery(store,roles,voice,{text:send,choices:send,reaction:send,audio:async()=>{throw Error('No audio in this run');}});delivery.sessionOnly=true;
  for(const [index,turn] of cases[selected].entries()){
    if(index+1<from)continue;
    if(budget.remaining()<3)throw Error('Insufficient remaining approved calls for a complete turn');const start=performance.now(),sentBefore=sent.length,callsBefore=budget.summary().used.model;
    const event=await receive(turn.text,turn.role);await runtime.handle(event);await delivery.drain();const state=stateOf(store,'home:initial'),failure=store.events.find(e=>e.kind==='meal_turn_failure'&&e.key===event.key),fresh=sent.slice(sentBefore);
    const report={step:index+1,role:turn.role,elapsedMs:Math.round(performance.now()-start),calls:budget.summary().used.model-callsBefore,failed:!!failure,reason:failure?.reason,replyCount:fresh.length};reports.push(report);save(`step-${index+1}.json`,{input:turn,eventKey:event.key,report,replies:fresh,state,modelEvents:store.events.filter(e=>(e.kind==='model_attempt'||e.kind==='model_result')&&(e.sourceMessageId===`in:${event.key}`||String(e.key).includes(event.key!)))});console.log(JSON.stringify(report));
    assert.ok(!failure,'Synthetic turn did not complete');assert.ok(fresh.some(r=>r.role===turn.role),'Current speaker received no reply');
    if(turn.expect==='no_cook')assert.ok(!fresh.some(r=>r.role==='cook'),'Unrequested cook action');
    if(selected==='flow'&&index===0)assert.ok(fresh.some(r=>r.role==='owner'),'Menu question did not reach owner');
    if(selected==='flow'&&index===2)assert.ok(recordsOf(state,'meal').some(m=>m.requirements.length>=4),'Supplied recipe was not recorded');
    if(selected==='flow'&&index===3)assert.ok(recordsOf(state,'meal').some(m=>m.stockChecker==='owner'),'Checker choice was not recorded');
    if(turn.expect==='cook')assert.ok(fresh.some(r=>r.role==='cook'),'Authorized cook instruction missing');
    if(turn.expect==='link'){assert.ok(fresh.some(r=>r.role==='cook'&&r.text.includes('https://example.com/stew-video')),'Link missing');assert.equal(recordsOf(state,'source_job').length,0);}
    if(turn.expect==='new_session')assert.ok(recordsOf(state,'session').some(s=>s.status==='closed'));
    if(turn.expect==='memory')assert.ok(recordsOf(state,'memory').some(m=>m.basis==='explicit'&&m.audience==='self'));
    if(turn.expect==='ingredient_update')assert.ok(recordsOf(state,'meal').some(m=>m.requirements.some(i=>/tomato/i.test(i.name))));
    if(turn.expect==='search'){assert.equal(recordsOf(state,'source_job').filter(j=>j.operation==='search'&&j.status==='queued').length,1);assert.ok(!fresh.some(r=>r.role==='cook'));assert.equal(recordsOf(state,'dish').length,0);}
  }
  const snapshot=stateOf(store,'home:initial');await store.close();store=await PostgresStore.open(connection);assert.deepEqual(stateOf(store,'home:initial'),snapshot);
  command('pg_dump',['--format=custom','--no-owner','--no-acl','--dbname',connection,'--file',join(run,'synthetic.dump')]);
  await admin.query('CREATE DATABASE kitchen_restore_reliability');const restoredConnection=connection.replace(database,'kitchen_restore_reliability');command('pg_restore',['--no-owner','--no-acl','--exit-on-error','--single-transaction','--dbname',restoredConnection,join(run,'synthetic.dump')]);const restored=await PostgresStore.open(restoredConnection);assert.deepEqual(stateOf(restored,'home:initial'),snapshot);await restored.close();
  save('summary.json',{case:selected,passed:true,reports,sourceFingerprint,resumedFrom:resume,from,budget:budget.summary(),postgresRestartRestore:true});console.log(JSON.stringify({case:selected,passed:true,budget:budget.summary(),postgresRestartRestore:true,privateRun:run}));
}catch(e){save('summary.json',{case:selected,passed:false,reports,sourceFingerprint,budget:budget.summary(),error:e instanceof Error?e.message:'verification_failed'});console.log(JSON.stringify({case:selected,passed:false,budget:budget.summary(),privateRun:run}));process.exitCode=1;}
finally{await store?.close().catch(()=>{});await admin?.end().catch(()=>{});if(started)command('pg_ctl',['-D',cluster,'-m','fast','-w','stop']);budget.close();}
