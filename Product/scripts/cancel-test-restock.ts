// Explicit owner-local cleanup, used only with the receiver stopped. Never fabricates an inbound chat.
import { randomUUID } from 'node:crypto';
import { loadEnvironment,privateDirectory,Settings } from '../src/config.ts';
import { PostgresStore } from '../src/postgres.ts';
import { ParticipantRoles } from '../src/participants.ts';
import { household,commitHouse,initialHousehold } from '../src/households.ts';
import type { Restock } from '../src/households.ts';
process.umask(0o077);loadEnvironment();
if(process.argv[2]!=='--cancel-single-test-need')throw new Error('Explicit owner approval flag required.');
const settings=new Settings(privateDirectory()),store=await PostgresStore.open(settings.databaseUrl());
try {
  const roles=new ParticipantRoles(store,()=>settings.config()),h=household(store.events,initialHousehold);
  if(!h || roles.active('owner')?.identity!==settings.config().allowedSenders[0])throw new Error('Configured owner household does not match.');
  if(h.records.some(r=>r.kind==='check' && ['awaiting_delivery','checking','finalizing','summary_ready'].includes(r.status)))throw new Error('Finish the active check before test-data cleanup.');
  const needs=h.records.filter((r):r is Restock=>r.kind==='restock' && r.status==='open');
  if(needs.length!==1)throw new Error('Expected exactly one open test need; inspect before changing anything.');
  const need=needs[0],source=store.events.find(e=>e.kind==='message_received' && e.key===need.source);
  if(source?.householdId!==h.id || source.participantRole!=='cook' || source.participantIsTest!==true)throw new Error('The open need is not verified as test-cook input.');
  const snapshots=JSON.stringify(h.records.filter(r=>r.kind==='shopping'));
  await commitHouse(store,h,h.id,`owner-cleanup:${randomUUID()}`,[{...need,version:need.version+1,status:'cancelled'}],
    {actor:'local_owner',reason:'test_only_need_cancelled',approval:'explicit_owner_request'});
  if(JSON.stringify(household(store.events,initialHousehold)!.records.filter(r=>r.kind==='shopping'))!==snapshots)throw new Error('Unexpected snapshot change; inspect before continuing.');
  console.log(JSON.stringify({at:new Date().toISOString(),cancelledTestNeed:true,preservedHistory:true,frozenSnapshotsUnchanged:true}));
} finally {await store.close();}
