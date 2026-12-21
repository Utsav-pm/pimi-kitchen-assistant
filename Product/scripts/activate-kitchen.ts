// Run only while the receiver is stopped. This is explicit local configuration, not signup.
import { loadEnvironment,privateDirectory,Settings } from '../src/config.ts';
import { PostgresStore } from '../src/postgres.ts';
import { ParticipantRoles } from '../src/participants.ts';
import { Kitchen } from '../src/kitchen.ts';
import { household,initialHousehold } from '../src/households.ts';
process.umask(0o077);loadEnvironment();
const settings=new Settings(privateDirectory());
if (process.argv[2]!=='--enable') throw new Error('Pass --enable followed by reviewed comma-separated meal IDs.');
const enabled=(process.argv[3] || '').split(',').filter(Boolean);
const store=await PostgresStore.open(settings.databaseUrl());
try {
  const roles=new ParticipantRoles(store,()=>settings.config());await roles.initialize();
  const kitchen=new Kitchen(store,roles,()=>settings.azure());await kitchen.initialize();
  const h=household(store.events)!;await kitchen.configure(initialHousehold,h.rules,enabled,h.revision);
  console.log(JSON.stringify({at:new Date().toISOString(),...kitchen.summary()}));
} finally {await store.close();}
