import { createServer } from 'node:http';
import {createServer as createSecureServer} from 'node:https';
import { join } from 'node:path';
import { loadEnvironment, privateDirectory, Settings } from './config.ts';
import type {SettingsStore} from './config.ts';
import { Journal } from './journal.ts';
import { Receiver,answer } from './webhook.ts';
import { setupHandler } from './setup.ts';
import { ConnectionTest } from './connection-test.ts';
import { PostgresStore } from './postgres.ts';
import type { EventStore } from './store.ts';
import { setTimeout as delay } from 'node:timers/promises';
import { backupIfDue } from './backup.ts';
import { AzureReply } from './ai-reply.ts';
import { VoiceReply } from './voice-reply.ts';
import { ParticipantRoles } from './participants.ts';
import { CookCheckins } from './checkins.ts';
import { Kitchen } from './kitchen.ts';
import { SpeechScripts } from './speech-script.ts';
import { OwnerReview } from './review-page.ts';
import { loadReviewData } from './review-data.ts';
import {initializeAgent} from './agent-state.ts';
import {Coordinator} from './coordinator.ts';
import {AgentDelivery} from './agent-delivery.ts';
import {AgentView} from './agent-view.ts';
import {AgentReminders} from './agent-reminders.ts';
import {TypingActivity} from './typing.ts';
import {ThreadSupervisor} from './thread-supervisor.ts';
import {MemoryLearner} from './memory-learner.ts';
import {initializePreferences} from './trial-households.ts';
import {hostedContext} from './hosted-context.ts';
import {restoreGatewayContext} from './internal-tls.ts';
import {household,initialHousehold,defaultRules} from './households.ts';
import type {AddressInfo} from 'node:net';
import {mealHouseholds,usesMealPolicy} from './meal-policy.ts';
import {MealRuntime} from './meal-runtime.ts';
import {MealDelivery} from './meal-delivery.ts';
import {MealView} from './meal-view.ts';
import {supportedSpeechLanguages} from './elevenlabs.ts';
import {HouseholdRouting} from './household-routing.ts';

process.umask(0o077);
const hosted=hostedContext();
if(process.env.PIMI_RUNTIME&&!hosted)throw Error('Use the hosted entrypoint for cloud execution.');
if(!hosted)loadEnvironment();
const directory = privateDirectory();
const settings:SettingsStore = hosted?.settings||new Settings(directory);
const journal: EventStore = hosted?.store||(settings.storageBackend() === 'postgres'
  ? await PostgresStore.open(settings.databaseUrl()) : new Journal(join(directory, 'messages.jsonl')));
if(hosted&&!hosted.allowEmptyHousehold&&!household(journal.events,initialHousehold))throw Error('Import and verify the original household before starting this worker.');
let stopping=false,bootReady=false,workerTicks=0;
const workEnabled=()=>bootReady&&!stopping&&settings.read().processingPaused!==true;
const roles = journal.backend === 'postgres' ? new ParticipantRoles(journal, () => settings.config()) : undefined;
if (roles) {
  await roles.initialize();
  const {selectedOwnerHome}=await import('./owner-maintenance.ts'),maintainedHome=selectedOwnerHome(journal.events);
  if(maintainedHome){const owner=roles.active('owner',maintainedHome)!;if(settings.config().allowedSenders[0]!==owner.identity)await settings.update({allowedSenders:[owner.identity]});}
  const pending = settings.read();
  if (pending.pendingCookPhone) {
    await roles.bindCook(pending.pendingCookPhone, pending.pendingCookIsTest !== false);
    await settings.update({ pendingCookPhone: undefined, pendingCookIsTest: undefined });
  }
}
const configuration = () => roles?.configuration() || settings.config();
const {householdActive}=await import('./owner-maintenance.ts');
const selectedMealHomes=mealHouseholds(),homeActive=(home:string)=>householdActive(journal.events,home),mealEnabled=(home:string)=>homeActive(home)&&usesMealPolicy(journal,selectedMealHomes,home);
const checkins = roles ? new CookCheckins(journal, roles) : undefined;
const kitchen = roles ? new Kitchen(journal,roles,()=>settings.azure()) : undefined;
await kitchen?.initialize(initialHousehold,defaultRules,hosted?[]:undefined);
const azureReply = new AzureReply(journal, () => settings.azure(), undefined, kitchen ? (event, text) => kitchen.handle(event, text) : undefined);
const voiceReply = new VoiceReply(journal, () => settings.voice(), configuration, azureReply);
const speechScripts=new SpeechScripts(journal,()=>settings.azure());
voiceReply.speechScript=(key,source,text)=>speechScripts.convert(key,source,text);
voiceReply.admission = kitchen ? event=>kitchen.admit(event) : undefined;
// Legacy classes remain for immutable historical evidence/tests, not the active dialogue or timer.
const coordinator=roles?new Coordinator(journal,roles,()=>settings.azure(),voiceReply):undefined;
if(roles)for(const home of new Set(roles.bindings().filter(b=>roles.resolve(b.identity)&&!mealEnabled(b.householdId)).map(b=>b.householdId))){await initializeAgent(journal,roles,home);await initializePreferences(journal,roles,home);}
const memoryLearner=roles?new MemoryLearner(journal,roles,()=>settings.azure()):undefined;
if(memoryLearner)memoryLearner.homeEnabled=home=>homeActive(home)&&!mealEnabled(home);
await memoryLearner?.initialize();
const agentDelivery=roles?new AgentDelivery(journal,roles,voiceReply):undefined;
const reminders=roles&&coordinator?new AgentReminders(journal,roles,coordinator):undefined;
const threadSupervisor=roles&&coordinator?new ThreadSupervisor(journal,roles,coordinator):undefined;
const agentView=roles?new AgentView(journal,roles):undefined;
const mealRuntime=roles?new MealRuntime(journal,roles,()=>settings.azure(),voiceReply,{householdLed:true}):undefined;
const mealDelivery=roles?new MealDelivery(journal,roles,voiceReply):undefined;
const mealView=roles?new MealView(journal,roles):undefined;
if(mealDelivery&&mealRuntime)mealDelivery.reviewSpeech=message=>mealRuntime.checkSpeech(message);
if(mealDelivery)mealDelivery.sessionOnly=true;
if(mealRuntime)mealRuntime.loadAudioLanguages=()=>supportedSpeechLanguages(settings.voice());
for(const worker of [agentDelivery,reminders,threadSupervisor])if(worker)worker.homeEnabled=home=>homeActive(home)&&!mealEnabled(home);
for(const worker of [mealRuntime,mealDelivery])if(worker){worker.homeEnabled=mealEnabled;worker.workEnabled=workEnabled;}
if(mealRuntime)for(const home of selectedMealHomes)if(homeActive(home))await mealRuntime.initialize(home);
if(roles){const {applyTimezoneApprovals}=await import('./meal-bootstrap.ts');await applyTimezoneApprovals(journal,roles);}
const receiver = new Receiver(journal, configuration, undefined, event => voiceReply.reply(event), { enabled: () => settings.voice().enabled || !!settings.voice().apiKey }, roles);
const householdRouting=roles?new HouseholdRouting(journal,roles):undefined;
if(householdRouting){householdRouting.workEnabled=workEnabled;receiver.routeIncoming=message=>householdRouting.route(message);}
for(const worker of [receiver,agentDelivery,reminders,threadSupervisor,memoryLearner])if(worker)worker.workEnabled=workEnabled;
if(hosted){receiver.diagnosticLimit=60;receiver.workerTicks=()=>workerTicks;}
if(coordinator)receiver.agentHandler=event=>mealEnabled(String(event.householdId))&&mealRuntime?mealRuntime.handle(event):coordinator.handle(event);
receiver.additionalAgentTypes=event=>mealEnabled(String(event.householdId))?['image','video','reaction']:[];
const typing=roles?new TypingActivity(roles):undefined;
if(typing)receiver.processingActivity=event=>typing.begin(event);
if(coordinator&&typing)coordinator.inputsProcessing=events=>typing.acknowledge(events);
if(mealRuntime&&typing)mealRuntime.acknowledge=events=>typing.acknowledge(events);
const connectionTest = new ConnectionTest(journal, () => settings.config());
const cookConnectionTest = roles ? new ConnectionTest(journal, () => ({ ...configuration(), allowedSenders: roles.active('cook') ? [roles.active('cook')!.identity] : [] })) : undefined;
const port = Number(process.env.PORT || (hosted?8080:3180));
const setupPort = Number(process.env.SETUP_PORT || 3181);
const publicServer = createServer((req, res) => {
  if(hosted&&(req.url||'/').split('?')[0]!=='/health'){answer(res,404,'Not found');return;}
  void receiver.handle(req, res).catch(() => { if (!res.headersSent) res.writeHead(500); res.end('Internal error'); });
});
const review=roles?new OwnerReview(()=>roles.bindings().filter(b=>b.role==='owner' && b.identity===settings.config().allowedSenders[0]).map(b=>b.householdId),
  home=>loadReviewData(settings.databaseUrl(),home)):undefined;
const localHandler = setupHandler(settings, journal, setupPort, connectionTest, { roles, checkins, cookConnectionTest, kitchen, review,agentView,mealView,
  ...(hosted?{access:{origin:hosted.operator.origin,authorize:req=>hosted.operator.authorize(req),csrf:req=>hosted.operator.formCsrf(req)}}:{}) });
const setupServer = hosted?undefined:createServer((req, res) => {
  void localHandler(req, res).catch(() => { if (!res.headersSent) res.writeHead(500); res.end('Setup error'); });
});
const internalPort=Number(process.env.PIMI_INTERNAL_PORT||8443);
const secureServer=hosted?createSecureServer({...hosted.tls,requestCert:true,rejectUnauthorized:true,minVersion:'TLSv1.2'},(req,res)=>{
  if(!restoreGatewayContext(req)){answer(res,403,'Gateway identity required');return;}
  void(async()=>{
    const path=new URL(req.url||'/','http://localhost').pathname;
    if(path==='/webhook'||path==='/health'){await receiver.handle(req,res);return;}
    if(await hosted.operator.handle(req,res))return;
    await localHandler(req,res);
  })().catch(()=>{if(!res.headersSent)res.writeHead(500);res.end('Request failed');});
}):undefined;
const servers=[publicServer,...(setupServer?[setupServer]:[]),...(secureServer?[secureServer]:[])];
for (const server of servers) server.on('error', () => {
  console.error('Could not bind server. Check whether another instance is running.'); process.exit(1);
});
// Do not recover/send queued work until both ports are bound. A second instance must exit first.
await Promise.all([
  new Promise<void>(resolve => publicServer.listen(port, hosted?'0.0.0.0':'127.0.0.1', resolve)),
  ...(setupServer?[new Promise<void>(resolve=>setupServer.listen(setupPort,'127.0.0.1',resolve))]:[]),
  ...(secureServer?[new Promise<void>(resolve=>secureServer.listen(internalPort,'0.0.0.0',resolve))]:[]),
]);
await journal.append({ kind: 'service_started', storage: journal.backend });
await hosted?.onReady({health:(publicServer.address() as AddressInfo).port,internal:secureServer?(secureServer.address() as AddressInfo).port:undefined});bootReady=true;
if(hosted)console.log('Hosted worker ready; private gateway and operator authentication enabled.');
else {console.log(`Webhook listener: http://127.0.0.1:${port}/webhook`);console.log(`Local setup: http://127.0.0.1:${setupPort}`);}
async function drain() { if(!workEnabled())return;if(!coordinator)await checkins?.drain(); await receiver.drain(); }
const coordinationWorker=setInterval(()=>{
  workerTicks++;
  void householdRouting?.tick().catch(()=>console.error('Household routing deferred; inspect private outcomes.'));
  void agentDelivery?.drain().catch(()=>console.error('Reviewed delivery deferred; inspect private state.'));
  void reminders?.tick().catch(()=>console.error('Requested follow-up deferred; inspect private state.'));
  void threadSupervisor?.tick().catch(()=>console.error('Coordination thread check deferred; inspect private state.'));
  void mealDelivery?.drain().catch(()=>console.error('Meal delivery deferred; inspect private outcomes.'));
  void mealRuntime?.tick().catch(()=>console.error('Meal follow-through deferred; inspect private outcomes.'));
  void mealRuntime?.processSources().catch(()=>console.error('Recipe source work deferred; inspect private outcomes.'));
},1000);
const memoryWorker=setInterval(()=>{if(workEnabled()){void memoryLearner?.initialize().then(()=>memoryLearner.tick()).catch(()=>console.error('Memory learning deferred; inspect private outcomes.'));void mealRuntime?.learn().catch(()=>console.error('Meal learning deferred; inspect private outcomes.'));}},15000);
const worker = setInterval(() => { void drain().catch(() => console.error('Reply processing stopped; inspect private evidence.')); }, 2000);
void drain().catch(() => console.error('Startup recovery stopped; inspect private evidence.'));
let backupRun: Promise<void> | undefined;
function checkBackup() {
  if (journal.backend !== 'postgres' || backupRun || stopping) return;
  backupRun = (async () => {
    try {
      const backup = hosted?await hosted.backup():await backupIfDue(settings.databaseUrl());
      if (backup) await journal.append({ kind: 'backup_created', file: backup.file, eventCount: 'eventCount' in backup?backup.eventCount:backup.tableCounts.capture_events });
    } catch {
      console.error(`[${new Date().toISOString()}] Database backup failed; inspect private storage and backup status.`);
      try { await journal.append({ kind: 'backup_failed' }); } catch { /* Database outage is already reported without private data. */ }
    }
  })().finally(() => { backupRun = undefined; });
}
const backupTimer = setInterval(checkBackup, 60 * 60 * 1000);
checkBackup();
async function shutdown() {
  if (stopping) return;
  stopping = true;
  mealRuntime?.stop();
    clearInterval(worker);
    clearInterval(coordinationWorker);
    clearInterval(memoryWorker);
  clearInterval(backupTimer);
  const closed = Promise.all(servers.map(server=>new Promise<void>(resolve=>{server.close(()=>resolve());server.closeIdleConnections();})));
  const timeout = setTimeout(() => process.exit(1), hosted?8000:240_000);
  try {
    await journal.append({ kind: 'service_stopping' });
    await closed;
  // Allow an in-flight provider response to persist; crash-time attempts are never blindly retried.
    while (receiver.running || householdRouting?.running || connectionTest.running || cookConnectionTest?.running || checkins?.running || agentDelivery?.running || reminders?.running || threadSupervisor?.running || memoryLearner?.running || mealRuntime?.running || mealDelivery?.running) await delay(100);
    await typing?.close();
    await backupRun;
    await journal.append({ kind: 'service_stopped' });
    await journal.close();await hosted?.onStop();clearTimeout(timeout); process.exit(0);
  } catch { console.error('Shutdown persistence failed; inspect storage before restart.'); process.exit(1); }
}
process.on('SIGTERM', () => { void shutdown(); });
process.on('SIGINT', () => { void shutdown(); });
if(hosted)journal.onUnavailable?.(()=>{void shutdown();});
