import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { EventStore } from '../src/store.ts';
import type { JournalEvent } from '../src/journal.ts';
import { ParticipantRoles } from '../src/participants.ts';
import { Kitchen } from '../src/kitchen.ts';
import { KitchenDelivery } from '../src/kitchen-delivery.ts';
import { Inventory } from '../src/inventory.ts';
import { household,defaultRules,initialHousehold,commitHouse } from '../src/households.ts';
import type { StockCheck,Shopping,Restock,Meal,Cycle,StockAction } from '../src/households.ts';
import type { Intent } from '../src/kitchen-intent.ts';
import type { ModelResult } from '../src/azure.ts';

class ClockStore implements EventStore {
  readonly backend='journal' as const;readonly events:JournalEvent[]=[];clock=Date.parse('2026-09-23T12:00:00Z');
  append(event:Omit<JournalEvent,'at'>):JournalEvent{const old=event.key?this.events.find(e=>e.kind===event.kind && e.key===event.key):undefined;if(old)return old;const e={...event,at:new Date(this.clock).toISOString()} as JournalEvent;this.events.push(e);return e;}
  has(kind:string,key:string){return this.events.some(e=>e.kind===kind && e.key===key);} pending(){return [];}healthy(){return true;}close(){}
}
const owner='10000000001',cook='10000000002',phone='10001';
const config={verifyToken:'test',appSecret:'test',accessToken:'test',phoneNumberId:phone,wabaId:'test',graphVersion:'v25.0',allowedSenders:[owner]};
const azure={apiKey:'fixture',endpoint:'https://fixture.openai.azure.com/openai/v1/',deployment:'gpt-5.6-luna',enabled:true};
const empty=(patch:Partial<Intent>={}):Intent=>({scope:'allowed',intent:'greeting',cycleId:'',categories:[],date:'',dateEvidence:'',evidence:'',selections:[],skips:[],ingredientsMode:'none',complete:false,items:[],restocks:[],facts:[],stock:[],checkId:'',...patch});
const item=(label:string,quantity='')=>({label,speech:label,evidence:label+(quantity?` ${quantity}`:''),quantity});
async function fixture(duration=600,baselineMode:'needed'|'unconfirmed'='unconfirmed'){
  const store=new ClockStore(),roles=new ParticipantRoles(store,()=>config,()=>store.clock);await roles.initialize();await roles.bindCook(cook,true);
  let next=empty(),serial=0,delay:Promise<void>|undefined,started:(()=>void)|undefined;
  const kitchen=new Kitchen(store,roles,()=>azure,async()=>{const value=next;started?.();if(delay)await delay;return {status:'completed',outputText:JSON.stringify(value)} as ModelResult;});
  const meals:Meal[]=[{id:'D01',kind:'meal',version:1,status:'enabled',category:'dinner',name:'Paneer roti',evidence:'fixture'}];
  await kitchen.initialize(initialHousehold,{...defaultRules,inventoryCheckSeconds:duration,inventoryBaselineMode:baselineMode},meals);
  const sent:{text:string;part:string}[]=[];let failFinal=false;
  const delivery=new KitchenDelivery(store,roles,{prepareNotice:async()=>({mediaId:'audio',artifactId:'artifact'})},async(_c,_to,text)=>{sent.push({text,part:'text'});return failFinal && text.includes('final shopping list')?{status:'unknown',reason:'network_error'}:{status:'accepted',messageId:`text-${sent.length}`};},async()=>{sent.push({text:'',part:'audio'});return {status:'accepted',messageId:`audio-${sent.length}`};});
  const inventory=new Inventory(store,roles);
  const state=()=>household(store.events)!;
  const receive=(from:string,text:string)=>{const key=`${phone}:msg-${++serial}`,message={id:key,from,type:'text',text:{body:text},timestamp:String(store.clock/1000)};return store.append({kind:'message_received',key,householdId:initialHousehold,phoneNumberId:phone,message,...roles.stamp(message)});};
  const handle=async(e:JournalEvent,text:string,value:Intent)=>{next=value;return kitchen.handle(e,text);};
  const turn=async(from:string,text:string,value:Intent)=>{const e=receive(from,text);return {event:e,reply:await handle(e,text,value)};};
  const check=()=>state().records.filter((r):r is StockCheck=>r.kind==='check').at(-1)!;
  const snapshot=()=>state().records.filter((r):r is Shopping=>r.kind==='shopping').at(-1);
  const callback=async(status='delivered',at=store.clock)=>{
    const c=check(),result=store.events.find(e=>e.kind==='kitchen_send_result' && e.key===`${c.noticeId}:audio`)!;
    store.append({kind:'message_status',key:`${result.messageId}:${status}:${at}`,phoneNumberId:phone,status:{id:result.messageId,status,timestamp:String(at/1000)}});await inventory.tick();
  };
  const start=async()=>{
    await turn(owner,'hi',empty());store.clock+=10;
    await turn(cook,'dinner',empty({intent:'request',categories:['dinner'],evidence:'dinner'}));await delivery.drain();store.clock+=10;
    const c=state().records.filter((r):r is Cycle=>r.kind==='cycle').at(-1)!;
    await turn(owner,'D01 paneer 200 g atta 500 g salt',empty({intent:'update',cycleId:c.id,evidence:'D01 paneer 200 g atta 500 g salt',selections:[{category:'dinner',mealId:'D01',evidence:'D01'}],items:[item('paneer','200 g'),item('atta','500 g'),item('salt')],ingredientsMode:'replace',complete:true}));
    await delivery.drain();return check();
  };
  const stock=async(text:string,actions:StockAction[],at?:number)=>{if(at!==undefined)store.clock=at;return turn(cook,text,empty({intent:'stock',checkId:check().id,evidence:text,stock:actions}));};
  const finish=async()=>{store.clock=Date.parse(check().deadline!);await inventory.tick();await inventory.tick();await delivery.drain();await inventory.tick();};
  return {store,roles,kitchen,inventory,delivery,sent,state,receive,handle,turn,check,snapshot,callback,start,stock,finish,
    failFinal:()=>{failFinal=true;},pauseModel:()=>{let release!:()=>void;delay=new Promise(r=>{release=r;});const begun=new Promise<void>(r=>{started=r;});return {begun,release:()=>{release();delay=undefined;started=undefined;}};}};
}

test('primary audio delivery anchors once; read/text events cannot start or restart the clock',async()=>{
  const f=await fixture();await f.start();assert.equal(f.check().status,'awaiting_delivery');
  await f.callback('read');assert.equal(f.check().startedAt,undefined);
  await f.callback();const first=f.check();assert.equal(Date.parse(first.deadline!)-Date.parse(first.startedAt!),600000);
  await f.callback('delivered',f.store.clock+3000);assert.equal(f.check().deadline,first.deadline);
  f.store.clock=Date.parse(first.deadline!)-1;await f.inventory.tick();assert.equal(f.snapshot(),undefined);
});

test('599-second stock update is included, exact deadline is late, and final send is once only',async()=>{
  const f=await fixture();await f.start();await f.callback();const deadline=Date.parse(f.check().deadline!);
  await f.stock('salt hai',[{op:'available',index:2,item:item('salt')}],deadline-1000);
  const late=await f.stock('atta hai',[{op:'available',index:1,item:item('atta')}],deadline);
  assert.ok(late.reply.text.includes('closed'));await f.finish();
  assert.equal(f.snapshot()!.items.find(i=>i.item.label==='salt')?.state,'available');
  assert.equal(f.snapshot()!.items.find(i=>i.item.label==='atta')?.state,'unconfirmed');
  assert.equal(f.check().status,'summary_sent');const count=f.sent.length;
  await new Inventory(f.store,f.roles).tick();await f.delivery.drain();assert.equal(f.sent.length,count);
});

test('timely but slow model processing survives deadline freezing and is included without reinference',async()=>{
  const f=await fixture();await f.start();await f.callback();f.store.clock=Date.parse(f.check().deadline!)-500;
  const e=f.receive(cook,'salt missing'),gate=f.pauseModel();
  const work=f.handle(e,'salt missing',empty({intent:'stock',checkId:f.check().id,evidence:'salt missing',stock:[{op:'needed',index:2,item:item('salt')}]}));
  await gate.begun;f.store.clock=Date.parse(f.check().deadline!);await f.inventory.tick();await f.inventory.tick();
  assert.equal(f.check().status,'finalizing');assert.equal(f.snapshot(),undefined);
  gate.release();await work;await f.inventory.tick();
  assert.equal(f.snapshot()!.items.find(i=>i.item.label==='salt')?.state,'needed');assert.equal(f.snapshot()!.unreadSources.length,0);
});

test('no response remains unconfirmed; timed transcription failure remains visible',async()=>{
  const f=await fixture();await f.start();await f.callback();f.store.clock+=1000;
  const e=f.receive(cook,'audio failure');f.store.append({kind:'reply_fallback',key:e.key,reason:'voice_processing_error'});
  await f.finish();assert.ok(f.snapshot()!.items.every(i=>i.state==='unconfirmed'));
  assert.deepEqual(f.snapshot()!.unreadSources,[e.key]);assert.ok(f.snapshot()!.text.includes('manually verify'));
});

test('pending essentials join snapshots without fulfillment; later updates cannot mutate frozen shopping',async()=>{
  const f=await fixture();await f.turn(cook,'oil finished',empty({intent:'restock',evidence:'oil finished',restocks:[{action:'need',id:'',item:item('oil')}]}));f.store.clock+=100;
  await f.start();await f.callback();await f.finish();
  const snapshot=structuredClone(f.snapshot()!);assert.ok(snapshot.items.some(i=>i.item.label==='oil' && i.restockId));
  assert.equal((f.state().records.find(r=>r.kind==='restock') as Restock).status,'open');
  f.store.clock+=1000;await f.turn(cook,'oil received',empty({intent:'restock',evidence:'oil received',restocks:[{action:'received',id:'',item:item('oil')}]}));
  assert.deepEqual(f.snapshot(),snapshot);assert.equal((f.state().records.find(r=>r.kind==='restock') as Restock).status,'resolved');
});

test('different household duration is honored; early done and meal ready cannot close intake',async()=>{
  const f=await fixture(120);await f.start();await f.callback();const deadline=f.check().deadline;
  f.store.clock+=5000;await f.stock('check done',[{op:'done',index:-1,item:item('check done')}]);
  const cycle=f.state().records.find(r=>r.kind==='cycle') as Cycle;
  await f.turn(cook,'dinner ready',empty({intent:'progress',cycleId:cycle.id,evidence:'dinner ready'}));
  const h=f.state();await f.kitchen.configure(h.id,{...defaultRules,inventoryCheckSeconds:900},['D01'],h.revision);
  await f.inventory.tick();assert.equal(f.check().deadline,deadline);assert.equal(f.check().durationSeconds,120);assert.equal(f.snapshot(),undefined);
  await f.finish();assert.ok(f.snapshot()!.items.every(i=>i.state==='unconfirmed'));
});

test('unknown final send stays recorded without replay and recipient replacement cancels safely',async()=>{
  const f=await fixture();await f.start();await f.callback();f.failFinal();await f.finish();
  assert.equal(f.check().status,'blocked');const count=f.sent.length;await f.inventory.tick();await f.delivery.drain();assert.equal(f.sent.length,count);
  const g=await fixture();await g.start();await g.callback();await g.roles.bindCook('10000000003',false);await g.inventory.tick();
  assert.equal(g.check().status,'cancelled');assert.equal(g.snapshot(),undefined);
});

test('before audio callback, stock input is retained and reconciled; timed baseline rejects owner replacements',async()=>{
  const f=await fixture();await f.start();f.store.clock+=1000;
  await f.stock('salt missing',[{op:'needed',index:2,item:item('salt')}]);
  const cycle=f.state().records.find(r=>r.kind==='cycle') as Cycle;
  const update=await f.turn(owner,'replace salt',empty({intent:'update',cycleId:cycle.id,evidence:'replace salt',ingredientsMode:'replace',items:[item('salt')],complete:true}));
  assert.ok(update.reply.text.includes('deadline'));assert.equal(f.check().baseline.length,3);
  await f.callback();await f.finish();assert.equal(f.snapshot()!.items.find(i=>i.item.label==='salt')?.state,'needed');
});

test('late checklist change stays out while a distinct ongoing need is saved for a later list',async()=>{
  const f=await fixture();await f.start();await f.callback();await f.finish();const snapshot=structuredClone(f.snapshot());f.store.clock+=1000;
  const result=await f.turn(cook,'salt missing and oil finished for next list',empty({intent:'stock',checkId:f.check().id,evidence:'salt missing',stock:[{op:'needed',index:2,item:item('salt')}],restocks:[{action:'need',id:'',item:item('oil')}]}));
  assert.ok(result.reply.text.includes('closed'));assert.deepEqual(f.snapshot(),snapshot);
  assert.equal((f.state().records.find(r=>r.kind==='restock') as Restock).status,'open');
});

test('per-item stock evidence is sufficient without a redundant whole-message quote; changed amounts stay uncertain',async()=>{
  const f=await fixture();await f.start();await f.callback();f.store.clock+=1000;
  await f.turn(cook,'paneer 100 g hai, salt nahi hai',empty({intent:'stock',checkId:f.check().id,evidence:'',stock:[
    {op:'available',index:0,item:item('paneer','100 g')},{op:'needed',index:2,item:item('salt')}]}));
  await f.finish();assert.equal(f.snapshot()!.items.find(i=>i.item.label==='paneer')?.state,'uncertain');
  assert.equal(f.snapshot()!.items.find(i=>i.item.label==='salt')?.state,'needed');
});

test('a delayed delivery callback classifies already-recorded post-cutoff updates as late',async()=>{
  const f=await fixture(60);await f.start();const deliveredAt=f.store.clock;f.store.clock+=70000;
  await f.stock('salt hai',[{op:'available',index:2,item:item('salt')}]);
  await f.callback('delivered',deliveredAt);await f.inventory.tick();await f.inventory.tick();
  assert.equal(f.snapshot()!.items.find(i=>i.item.label==='salt')?.state,'unconfirmed');
  assert.equal(f.state().records.find(r=>r.kind==='stock_input')?.status,'late');
});

test('a household-rule edit cannot discard a timely stock interpretation tied to its immutable baseline',async()=>{
  const f=await fixture();await f.start();await f.callback();f.store.clock+=1000;
  const e=f.receive(cook,'salt missing'),gate=f.pauseModel();
  const work=f.handle(e,'salt missing',empty({intent:'stock',checkId:f.check().id,evidence:'',stock:[{op:'needed',index:2,item:item('salt')}]}));
  await gate.begun;const h=f.state();await commitHouse(f.store,h,h.id,'fixture-profile-change',[],{}, {...defaultRules,inventoryCheckSeconds:900});
  gate.release();await work;await f.finish();
  assert.equal(f.check().durationSeconds,600);assert.equal(f.snapshot()!.items.find(i=>i.item.label==='salt')?.state,'needed');
});

test('another household essential cannot enter this household shopping snapshot',async()=>{
  const f=await fixture();await f.kitchen.initialize('home:other',defaultRules,[]);
  await f.store.append({kind:'participant_bound',key:'other-owner',householdId:'home:other',identity:'10000000003',role:'owner',activatedAt:new Date(f.store.clock).toISOString()});
  await f.store.append({kind:'participant_bound',key:'other-cook',householdId:'home:other',identity:'10000000004',role:'cook',activatedAt:new Date(f.store.clock).toISOString()});
  await f.turn('10000000004','oil finished',empty({intent:'restock',evidence:'oil finished',restocks:[{action:'need',id:'',item:item('oil')}]}));
  f.store.clock+=100;await f.start();await f.callback();await f.finish();
  assert.equal(f.snapshot()!.restockVersions.length,0);assert.ok(!f.snapshot()!.text.includes('oil'));
});

test('unresolved essentials are carried to a later cycle with prior-presentation status',async()=>{
  const f=await fixture();await f.turn(cook,'oil finished',empty({intent:'restock',evidence:'oil finished',restocks:[{action:'need',id:'',item:item('oil')}]}));
  f.store.clock+=100;await f.start();await f.callback();await f.finish();const first=f.snapshot()!;
  f.store.clock+=86400000;await f.start();await f.callback();await f.finish();const second=f.snapshot()!;
  assert.notEqual(second.id,first.id);assert.ok(second.items.find(i=>i.item.label==='oil')?.previouslyListed);
  assert.equal(second.items.filter(i=>i.item.label==='oil').length,1);assert.equal((f.state().records.find(r=>r.kind==='restock') as Restock).status,'open');
});

test('two due checks freeze separate summaries while retaining a shared essential as one need',async()=>{
  const f=await fixture();await f.turn(cook,'oil finished',empty({intent:'restock',evidence:'oil finished',restocks:[{action:'need',id:'',item:item('oil')}]}));
  f.store.clock+=100;await f.start();await f.callback();
  const h=f.state(),base=h.records.find(r=>r.kind==='cycle') as Cycle;
  // Restore a second already-delivered check checkpoint, isolating simultaneous finalization from meal selection.
  const other:Cycle={...base,id:'parallel-cycle',version:1,group:'breakfast_lunch',categories:['breakfast','lunch'],checkId:'parallel-check'};
  const check:StockCheck={...f.check(),id:'parallel-check',version:1,cycleId:other.id};
  await commitHouse(f.store,h,h.id,'parallel-checkpoint',[other,check]);
  f.store.clock=Date.parse(check.deadline!);await f.inventory.tick();await f.inventory.tick();
  const snapshots=f.state().records.filter((r):r is Shopping=>r.kind==='shopping');
  assert.equal(snapshots.length,2);assert.ok(snapshots.every(s=>s.items.filter(i=>i.item.label==='oil').length===1));
  assert.ok(snapshots[1].items.find(i=>i.item.label==='oil')?.previouslyListed);
  assert.equal(f.state().records.filter(r=>r.kind==='restock').length,1);
});

test('changes-only baseline keeps untouched ingredients needed and omits missing-confirmation wording',async()=>{
  const f=await fixture(600,'needed');await f.start();await f.callback();f.store.clock+=1000;
  await f.stock('salt hai',[{op:'available',index:2,item:item('salt')}]);await f.finish();
  const snapshot=f.snapshot()!;
  assert.equal(snapshot.items.find(i=>i.item.label==='salt')?.state,'available');
  assert.equal(snapshot.items.find(i=>i.item.label==='paneer')?.state,'needed');
  assert.equal(snapshot.items.find(i=>i.item.label==='atta')?.state,'needed');
  assert.ok(!/unconfirmed|confirm nahi|confirmation nahi/i.test(snapshot.text));assert.equal(snapshot.baselineMode,'needed');
});

test('changes-only mode also keeps the full order baseline on silence and is snapshotted per check',async()=>{
  const f=await fixture(600,'needed');await f.start();await f.callback();
  const h=f.state();await f.kitchen.configure(h.id,{...h.rules,inventoryBaselineMode:'unconfirmed'},['D01'],h.revision);
  await f.finish();assert.ok(f.snapshot()!.items.every(i=>i.state==='needed'));
  assert.ok(!/confirm/i.test(f.snapshot()!.text));assert.equal(f.check().baselineMode,'needed');
  const g=await fixture();await g.start();await g.callback();await g.finish();assert.ok(g.snapshot()!.items.every(i=>i.state==='unconfirmed'));
});
