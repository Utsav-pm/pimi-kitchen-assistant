import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { mkdtempSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Journal } from '../src/journal.ts';
import { ParticipantRoles } from '../src/participants.ts';
import { Kitchen } from '../src/kitchen.ts';
import { KitchenDelivery } from '../src/kitchen-delivery.ts';
import { defaultRules,household,initialHousehold } from '../src/households.ts';
import type { Cycle,Choice,Recipe,Notice,Meal,Item } from '../src/households.ts';
import type { Intent } from '../src/kitchen-intent.ts';
import { kitchenRequest,parseIntent } from '../src/kitchen-intent.ts';
import { availableRecipes,proposedRecipe } from '../src/kitchen-choices.ts';
import { sendButtons } from '../src/meta.ts';
import { Receiver } from '../src/webhook.ts';
import { AzureReply } from '../src/ai-reply.ts';
import { VoiceReply } from '../src/voice-reply.ts';
import type { RuntimeConfig,AzureConfig } from '../src/config.ts';
const owner='10000000001',cook='10000000002';
const config:RuntimeConfig={verifyToken:'fixture',appSecret:'x'.repeat(32),accessToken:'fixture',phoneNumberId:'10001',wabaId:'10002',graphVersion:'v25.0',allowedSenders:[owner]};
const azure:AzureConfig={apiKey:'fixture',endpoint:'https://fixture.openai.azure.com/openai/v1/',deployment:'gpt-5.6-luna',enabled:true};
const meals:Meal[]=[['D01','Paneer sabzi + roti','dinner'],['D02','Soyabean gravy + roti','dinner'],['D03','Palak paneer + roti','dinner'],['B01','Poha','breakfast'],['L01','Dal rice','lunch']].map(([id,name,category])=>({id,name,category:category as Meal['category'],kind:'meal',version:1,status:'enabled',evidence:'fixture'}));
const item=(label='paneer',quantity=''):Item=>({label,speech:'पनीर',quantity,evidence:`${label}${quantity?` ${quantity}`:''}`});
const empty=(p:Partial<Intent>={}):Intent=>({scope:'allowed',intent:'update',cycleId:'',categories:[],date:'',dateEvidence:'',evidence:'',selections:[],skips:[],ingredientsMode:'none',complete:false,items:[],facts:[],restocks:[],...p});
async function fixture(t:TestContext,clock=Date.parse('2026-09-28T08:00:00Z')) {
  const dir=mkdtempSync(join(process.env.KITCHEN_TEST_TMPDIR || tmpdir(),'ingredient-choice-')),store=new Journal(join(dir,'events.jsonl'));
  t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true});});
  let now=clock,serial=0,calls=0,interpretation=empty();const requests:any[]=[];
  const roles=new ParticipantRoles(store,()=>config,()=>now);await roles.initialize();await roles.bindCook(cook,true);
  const generator:ConstructorParameters<typeof Kitchen>[3]=async(_cfg,request)=>{calls++;requests.push(JSON.parse(request.input[0].content));return {status:'completed',outputText:JSON.stringify(interpretation)};};
  const kitchen=new Kitchen(store,roles,()=>azure,generator);await kitchen.initialize(initialHousehold,{...defaultRules,inventoryBaselineMode:'needed'},meals);
  const receive=(from:string,text:string,quote?:string,button?:string)=>{const id=`input-${++serial}`,message={id,from,type:button?'interactive':'text',text:{body:text},timestamp:String(now/1000),
    ...(quote?{context:{id:quote}}:{}),...(button?{interactive:{type:'button_reply',button_reply:{id:button,title:text}}}:{})};
    return store.append({kind:'message_received',key:`10001:${id}`,phoneNumberId:'10001',...roles.stamp(message),message});};
  const sent:string[]=[];
  const delivery=new KitchenDelivery(store,roles,{prepareNotice:async()=>({mediaId:'fixture',artifactId:'fixture'})},async()=>({status:'accepted',messageId:`text-${++serial}`}),async()=>({status:'accepted',messageId:`audio-${++serial}`}),async(_c,_to,_text,buttons)=>{sent.push(...buttons.map(b=>b.id));return {status:'accepted',messageId:`menu-${++serial}`};});
  const turn=async(from:string,text:string,p:Partial<Intent>,quote?:string)=>{interpretation=empty({evidence:text,...p});const event=receive(from,text,quote),response=await kitchen.handle(event,text);
    if(response.buttons){await store.append({kind:'reply_attempt',key:event.key,householdId:initialHousehold,participantBinding:event.participantBinding,recipient:from,...response});await store.append({kind:'reply_result',key:event.key,status:'accepted',messageId:`reply-${serial}`});}
    return {event,response};};
  const state=()=>household(store.events)!;
  const cycle=()=>state().records.filter((r):r is Cycle=>r.kind==='cycle').at(-1)!;
  const choices=()=>state().records.filter((r):r is Choice=>r.kind==='choice');
  const tap=async(choice:Choice,value=choice.options[0].value,from=owner)=>{const o=choice.options.find(o=>o.value===value)!;const event=receive(from,o.title,undefined,o.id);const response=await kitchen.handle(event,o.title);
    if(response.buttons){await store.append({kind:'reply_attempt',key:event.key,householdId:initialHousehold,participantBinding:event.participantBinding,recipient:from,...response});await store.append({kind:'reply_result',key:event.key,status:'accepted',messageId:`reply-${serial}`});}return {event,response};};
  receive(owner,'open');return {store,roles,kitchen,generator,receive,turn,tap,state,cycle,choices,delivery,sent,requests,calls:()=>calls,advance:()=>{now+=86400000;receive(owner,'open');receive(cook,'open');}};
}
const select=(mealId='D01',category:Meal['category']='dinner')=>({category,mealId,evidence:mealId});

test('combined baseline is retained and ambiguous completion offers acknowledgement and explicit send',async t=>{
  const f=await fixture(t);await f.turn(cook,'dinner?',{intent:'request',categories:['dinner']});
  const r=await f.turn(owner,'D01 paneer, capsicum, chilli,',{selections:[select()],ingredientsMode:'replace',items:[item(),item('capsicum'),item('chilli')]});
  assert.equal(f.cycle().items.length,3);assert.equal(f.cycle().checkId,undefined);assert.match(r.response.text,/ingredients save hain/);
  assert.ok(r.response.buttons?.length);const before=f.calls();await f.tap(f.choices().at(-1)!,'confirm');assert.equal(f.calls(),before);
  assert.equal(f.cycle().status,'handoff');assert.equal(f.state().records.filter(r=>r.kind==='check').length,1);
  const recipe=f.state().records.find(r=>r.kind==='recipe') as Recipe;assert.equal(recipe.items.length,3);assert.ok(recipe.items.every(i=>i.sourceKey));
});
test('quoted and unquoted already-sent references retain items without copying historical evidence or starting timer',async t=>{
  const f=await fixture(t);await f.turn(cook,'dinner',{intent:'request',categories:['dinner']});
  const first=await f.turn(owner,'D01 paneer,',{selections:[select()],ingredientsMode:'replace',items:[item()]});
  const r=await f.turn(owner,'already sent',{listAction:'recall',cycleId:f.cycle().id});assert.match(r.response.text,/paneer/);
  await f.turn(owner,'refer to this',{listAction:'recall',cycleId:f.cycle().id,referenceKey:first.event.key},(first.event.message as {id:string}).id);
  assert.equal(f.requests.at(-1).context.ingredientReference.unavailable,false);assert.equal(f.requests.at(-1).context.ingredientReference.source,'D01 paneer,');
  assert.equal(f.cycle().items.length,1);assert.equal(f.cycle().checkId,undefined);
  await f.turn(owner,'refer to unavailable',{listAction:'recall'},'foreign-id');assert.equal(f.cycle().checkId,undefined);
  assert.equal(f.requests.at(-1).context.ingredientReference.source,undefined);
});
test('multipart state resists a premature model completion until explicit finish',async t=>{
  const f=await fixture(t);await f.turn(cook,'dinner',{intent:'request',categories:['dinner']});
  await f.turn(owner,'D01 paneer more later',{selections:[select()],items:[item()],ingredientsMode:'append',multipart:true});
  await f.turn(owner,'capsicum',{items:[item('capsicum')],ingredientsMode:'append',complete:true});
  assert.equal(f.cycle().complete,false);assert.equal(f.cycle().checkId,undefined);
  await f.turn(owner,'chilli, list complete send',{items:[item('chilli')],ingredientsMode:'append',complete:true});assert.equal(f.cycle().items.length,3);assert.ok(f.cycle().checkId);
});
test('breakfast and lunch menus are sent together, sibling tap survives first selection, duplicate taps do not repeat work',async t=>{
  const f=await fixture(t);await f.turn(cook,'breakfast and lunch',{intent:'request',categories:['breakfast','lunch']});await f.delivery.drain();
  assert.equal(f.sent.length,2);const [breakfast,lunch]=f.choices();const calls=f.calls();
  await f.tap(breakfast);await f.tap(lunch);assert.equal(f.calls(),calls);assert.deepEqual(f.cycle().selected,{breakfast:'B01',lunch:'L01'});
  assert.deepEqual(f.cycle().categories,['breakfast','lunch']);assert.equal(f.cycle().date,'2026-09-29');
  const before=structuredClone(f.cycle());await f.tap(breakfast);assert.deepEqual(f.cycle(),before);
});
test('foreign, forged, unsent, stale and wrong-origin tap choices cannot change state',async t=>{
  const f=await fixture(t);await f.turn(cook,'dinner',{intent:'request',categories:['dinner']});const menu=f.choices()[0];
  await f.tap(menu);assert.deepEqual(f.cycle().selected,{});await f.delivery.drain();await f.tap(menu,menu.options[0].value,cook);assert.deepEqual(f.cycle().selected,{});
  const forged=f.receive(owner,'fake',undefined,'unknown');await f.kitchen.handle(forged,'fake');assert.deepEqual(f.cycle().selected,{});
  const wrong=f.receive(owner,'fake','wrong-parent',menu.options[0].id);await f.kitchen.handle(wrong,'fake');assert.deepEqual(f.cycle().selected,{});
  await f.turn(owner,'D02',{selections:[select('D02')]});await f.tap(menu,'D01');assert.equal(f.cycle().selected.dinner,'D02');
});
test('completed recipe survives fresh interpreter and date, reuse requires confirmation and can be edited',async t=>{
  const f=await fixture(t);await f.turn(owner,'D01 paneer 200g',{intent:'request',categories:['dinner'],selections:[select()],items:[item('paneer','200g')],ingredientsMode:'replace',complete:true});
  assert.equal(f.cycle().status,'handoff');f.advance();
  const next=await f.turn(owner,'D01',{intent:'request',categories:['dinner'],selections:[select()]});
  assert.equal(f.cycle().reusePending,true);assert.equal(f.cycle().checkId,undefined);assert.match(next.response.text,/pehle/);
  const fresh=new Kitchen(f.store,f.roles,()=>azure,async(_c,request)=>{const data=JSON.parse(request.input[0].content);assert.equal(data.context.savedRecipes[0].items[0].quantity,'200g');return {status:'completed',outputText:JSON.stringify(empty({intent:'status'}))};});
  await fresh.handle(f.receive(owner,'status'),'status');
  await f.turn(owner,'change paneer 300g send',{listAction:'edit',items:[item('paneer','300g')],ingredientsMode:'append',complete:true,rememberMode:'save'});
  assert.equal(f.cycle().status,'handoff');assert.equal((f.state().records.find(r=>r.kind==='recipe') as Recipe).items[0].quantity,'300g');
});
test('one-time variation preserves usual recipe; forgetting blocks historical resurrection',async t=>{
  const f=await fixture(t);await f.turn(owner,'D01 paneer',{intent:'request',categories:['dinner'],selections:[select()],items:[item()],ingredientsMode:'replace',complete:true});f.advance();
  await f.turn(owner,'D01',{intent:'request',categories:['dinner'],selections:[select()]});
  await f.turn(owner,'today only capsicum send',{items:[item('capsicum')],ingredientsMode:'replace',complete:true,rememberMode:'once'});
  assert.deepEqual((f.state().records.find(r=>r.kind==='recipe') as Recipe).items.map(i=>i.label),['paneer']);f.advance();
  await f.turn(owner,'D01',{intent:'request',categories:['dinner'],selections:[select()]});
  await f.turn(owner,'forget saved list',{listAction:'forget'});assert.equal(availableRecipes(f.state(),f.store.events).length,0);assert.equal(f.cycle().items.length,0);
});
test('removing every proposed item does not reintroduce saved ingredients on done',async t=>{
  const f=await fixture(t);await f.turn(owner,'D01 paneer',{intent:'request',categories:['dinner'],selections:[select()],items:[item()],ingredientsMode:'replace',complete:true});f.advance();
  await f.turn(owner,'D01',{intent:'request',categories:['dinner'],selections:[select()]});await f.turn(owner,'remove paneer',{listAction:'edit',removeIndexes:[0]});
  await f.turn(owner,'done',{listAction:'confirm',complete:true});assert.equal(f.cycle().items.length,0);assert.equal(f.cycle().checkId,undefined);
});
test('household extras never become recipe ingredients and group lists are not assigned to each dish',async t=>{
  const f=await fixture(t);await f.turn(cook,'mustard oil missing',{intent:'restock',restocks:[{action:'need',id:'',item:item('mustard oil')}]});
  await f.turn(owner,'B01 L01 paneer',{intent:'request',categories:['breakfast','lunch'],selections:[select('B01','breakfast'),select('L01','lunch')],items:[item()],ingredientsMode:'replace',complete:true});
  const recipes=availableRecipes(f.state(),f.store.events);assert.equal(recipes.length,1);assert.deepEqual(recipes[0].mealIds,['B01','L01']);assert.equal(recipes[0].items.length,1);
  assert.equal(proposedRecipe({...f.cycle(),selected:{breakfast:'B01'}},recipes),undefined);
});
test('interactive payload is bounded and carries exact stable reply identifiers',async()=>{
  let body:any;const buttons=[{id:'choice-id',title:'Paneer + roti'}];
  await sendButtons(config,owner,'Choose dinner',buttons,async(_url,init)=>{body=JSON.parse(String(init?.body));return new Response(JSON.stringify({messages:[{id:'accepted'}]}));});
  assert.equal(body.type,'interactive');assert.deepEqual(body.interactive.action.buttons,[{type:'reply',reply:buttons[0]}]);
  await assert.rejects(sendButtons(config,owner,'x',Array.from({length:4},(_,n)=>({id:String(n),title:'option'}))));
  await assert.rejects(sendButtons(config,owner,'x',[{id:'a',title:'a'.repeat(21)}]));
});
test('strict intent accepts source-backed references but rejects invented ingredient evidence and blocked actions',()=>{
  assert.equal(parseIntent(JSON.stringify(empty({evidence:'already sent',listAction:'recall'})),'already sent').listAction,'recall');
  assert.throws(()=>parseIntent(JSON.stringify(empty({evidence:'use it',items:[item()]})),'use it'));
  assert.throws(()=>parseIntent(JSON.stringify(empty({scope:'blocked',listAction:'confirm'})),'use it'));
  const prompt=kitchenRequest('fixture',{},'ingredients');assert.match(prompt.instructions,/trailing comma alone/);assert.match(prompt.instructions,/CURRENT message/);
});

test('actual receiver routes an interactive tap through the workflow without a model call and persists its outgoing buttons',async t=>{
  // The real receiver clock and fixture meal date must agree, including across local midnight.
  const f=await fixture(t,Math.floor(Date.now()/1000)*1000);await f.turn(cook,'dinner',{intent:'request',categories:['dinner']});await f.delivery.drain();
  // Mark already-handled fixture inputs complete; only the new webhook input is pending.
  for(const e of [...f.store.events].filter(e=>e.kind==='message_received'))await f.store.append({kind:'reply_complete',key:e.key});
  const ai=new AzureReply(f.store,()=>azure,undefined,(e,text)=>f.kitchen.handle(e,text));
  const voice=new VoiceReply(f.store,()=>({apiKey:'fixture',enabled:true,voiceId:'fixture',voiceName:'fixture',sttModel:'scribe_v2',ttsModel:'eleven_multilingual_v2'}),()=>f.roles.configuration(),ai);
  const receiver=new Receiver(f.store,()=>f.roles.configuration(),async()=>({status:'accepted',messageId:'plain'}),e=>voice.reply(e),{enabled:()=>true},f.roles);
  let buttonsSent=0;receiver.buttonSender=async(_c,_to,_text,buttons)=>{buttonsSent++;assert.equal(buttons.length,2);return {status:'accepted',messageId:'buttons'};};
  const choice=f.choices()[0],id='webhook-tap';const calls=f.calls();
  await receiver.ingest({entry:[{id:config.wabaId,changes:[{field:'messages',value:{metadata:{phone_number_id:config.phoneNumberId},messages:[{
    id,from:owner,timestamp:String(f.roles.now()/1000),type:'interactive',interactive:{type:'button_reply',button_reply:{id:choice.options[0].id,title:choice.options[0].title}}
  }]}}]}]});
  await receiver.drain();assert.equal(f.cycle().selected.dinner,'D01');assert.equal(f.calls(),calls);
  assert.equal(f.store.has('reply_complete',`10001:${id}`),true);assert.equal(buttonsSent,0); // no saved ingredients yet: plain prompt
});
