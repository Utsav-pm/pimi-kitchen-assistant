import { createHash, randomUUID } from 'node:crypto';
import type { EventStore } from './store.ts';
import type { JournalEvent } from './journal.ts';
import type { AzureConfig } from './config.ts';
import type { ReplyContent } from './ai-reply.ts';
import { conversationText } from './ai-reply.ts';
import { generateAzure } from './azure.ts';
import type { ModelResult } from './azure.ts';
import { ParticipantRoles } from './participants.ts';
import { household, commitHouse, defaultRules, validateRules, initialHousehold, catalogCandidates, localDate, addDays,quantityKey } from './households.ts';
import type { House, Rules, KitchenRecord, Cycle, Meal, Fact, Restock, Notice, Category, StockCheck, Shopping, Choice, Recipe } from './households.ts';
import { kitchenRequest, parseIntent } from './kitchen-intent.ts';
import type { Intent } from './kitchen-intent.ts';
import { mealPhrase,spokenDish } from './kitchen-language.ts';
import { newCheck,stockInput } from './inventory.ts';
import { productName, assistantSpeechName, assistantIdentityVersion } from './identity.ts';
import { availableRecipes, proposedRecipe, dishKey, recipeId, makeChoice, choiceIsCurrent } from './kitchen-choices.ts';

export const kitchenPolicy = 'kitchen-ingredients-v5';
const reply = (text: string, speechText = text): ReplyContent => ({ text, speechText, origin: 'workflow' });
export const scopeReply = reply('Main abhi meal planning aur kitchen ki list mein help kar sakti hoon. Iske alawa ki requests filhaal handle nahi kar paungi. Pehle aapka meal routine set kar lete hain; baaki features aage add karne ka plan hai.',
  'मैं अभी meal planning और kitchen की list में help कर सकती हूँ। इसके अलावा की requests फिलहाल handle नहीं कर पाऊँगी। पहले आपका meal routine set कर लेते हैं; बाकी features आगे add करने का plan है।');
const clarification = reply('Kis meal, date ya item ki baat hai? Thoda clear kar dijiye, taaki main sahi update kar sakoon.',
  'किस meal, date या item की बात है? थोड़ा clear कर दीजिए, ताकि मैं सही update कर सकूँ।');
const savedReply = reply('Samajh gayi, update save kar liya hai.', 'समझ गई, update save कर लिया है।');
const failedReply = reply('Maaf kijiye, is message ka update confirm nahi ho paaya. Kripya clear karke dobara bhejiye.',
  'माफ कीजिए, इस message का update confirm नहीं हो पाया। कृपया clear करके दोबारा भेजिए।');
const normalized = (s: string) => s.normalize('NFKC').trim().toLowerCase().replace(/\s+/g,' ');
// Only resolves an already-classified completion against the current message; not general intent routing.
const explicitFinish=(text:string)=>!/(?:don't|do not|not yet|mat\s+(?:bhej|send)|abhi\s+(?:nahi|nahin)|not\s+complete|complete\s+nahi)/i.test(text) &&
  /(?:list\s+(?:is\s+)?complete|ingredients?\s+(?:are\s+)?complete|poori\s+list|पूरी\s+लिस्ट|लिस्ट\s+(?:पूरी|कंप्लीट)|\bdone\b|\bsend\b|bhej\s+do|भेज\s+दो)/i.test(text);
const idFor = (kind: string, source: string, index = 0) => `${kind}:${createHash('sha256').update(`${source}:${index}`).digest('hex').slice(0,24)}`;

export class Kitchen {
  readonly store: EventStore; readonly roles: ParticipantRoles; readonly config: () => AzureConfig; readonly generate: typeof generateAzure;
  private queue: Promise<unknown> = Promise.resolve();
  constructor(store: EventStore, roles: ParticipantRoles, config: () => AzureConfig, generate = generateAzure) {
    this.store=store; this.roles=roles; this.config=config; this.generate=generate;
  }
  private serial<T>(fn: ()=>Promise<T>): Promise<T> { const next=this.queue.then(fn); this.queue=next.catch(()=>{}); return next; }
  initialize(id=initialHousehold, rules=defaultRules, meals?:Meal[]): Promise<void> {
    return this.serial(async()=> { if (!household(this.store.events,id)) await commitHouse(this.store,undefined,id,`house:${id}:initial`,meals??catalogCandidates(),{},rules); });
  }
  configure(id: string, rules: Rules, enabled: string[], expectedRevision: number): Promise<void> {
    return this.serial(async()=> {
      const h=household(this.store.events,id); if (!h || h.revision!==expectedRevision) throw new Error('Reload household settings.');
      validateRules(rules);
      const meals=h.records.filter((r): r is Meal=>r.kind==='meal');
      if (enabled.some(id=>!meals.some(m=>m.id===id))) throw new Error('Unknown meal.');
      const changed=meals.filter(m=>(m.status==='enabled')!==enabled.includes(m.id)).map(m=>({...m,version:m.version+1,status:enabled.includes(m.id)?'enabled' as const:'disabled' as const}));
      await commitHouse(this.store,h,id,`house-config:${randomUUID()}`,changed,{ actor:'local_owner', policyVersion:kitchenPolicy },rules);
    });
  }
  reviewFact(id:string,factId:string,action:'confirm'|'delete',expectedRevision:number):Promise<void> {
    return this.serial(async()=>{
      const h=household(this.store.events,id),fact=h?.records.find((r):r is Fact=>r.kind==='fact' && r.id===factId);
      if (!h || h.revision!==expectedRevision || !fact || fact.status==='deleted') throw new Error('Reload household memory.');
      await commitHouse(this.store,h,id,`fact-review:${randomUUID()}`,[{...fact,version:fact.version+1,status:action==='delete'?'deleted':'confirmed',
        audience:fact.audience==='self'?'shared':fact.audience}],{actor:'local_owner',policyVersion:kitchenPolicy});
    });
  }
  async admit(current: JournalEvent): Promise<ReplyContent | undefined> {
    if (!this.roles.isCurrent(current)) return failedReply;
    const previous=this.store.events.find(e=>e.kind==='kitchen_admission' && e.key===current.key);
    if (previous) return previous.allowed ? undefined : reply('Abhi kaafi messages aaye hain. Thodi der baad phir bhejiye.', 'अभी काफी messages आए हैं। थोड़ी देर बाद फिर भेजिए।');
    const h=household(this.store.events,String(current.householdId || initialHousehold));
    if (!h) return failedReply;
    const recent=this.store.events.filter(e=>e.kind==='kitchen_admission' && e.householdId===h.id && e.allowed===true && Date.parse(e.at)>this.roles.now()-3600000);
    const allowed=recent.length<h.rules.householdHourlyLimit && recent.filter(e=>e.binding===current.participantBinding).length<h.rules.memberHourlyLimit;
    await this.store.append({ kind:'kitchen_admission',key:current.key,householdId:h.id,binding:current.participantBinding,allowed,policyVersion:kitchenPolicy });
    return allowed ? undefined : reply('Abhi kaafi messages aaye hain. Thodi der baad phir bhejiye.', 'अभी काफी messages आए हैं। थोड़ी देर बाद फिर भेजिए।');
  }
  handle(current: JournalEvent, text: string): Promise<ReplyContent> { return this.serial(()=>this.work(current,text)); }
  private async work(current: JournalEvent, text: string): Promise<ReplyContent> {
    const key=`kitchen:${current.key}`, prior=this.store.events.find(e=>e.kind==='kitchen_commit' && e.key===key);
    if (prior) return prior.reply as ReplyContent;
    const denial=await this.admit(current); if (denial) return denial;
    let h=household(this.store.events,String(current.householdId || initialHousehold))!;
    if (!text.trim() || text.length>6000 || !this.config().enabled) return failedReply;
    const binding=String(current.participantBinding), role=current.participantRole;
    const at=String(current.serviceWindowAt || current.at), today=localDate(at,h.rules.timezone);
    if ((current.message as {type:string}).type==='interactive') return this.tap(h,current,today);
    const facts=h.records.filter((r): r is Fact=>r.kind==='fact' && r.status==='confirmed' &&
      (!r.validUntil || r.validUntil>=today) && (r.audience==='shared' || r.binding===binding));
    const cycles=h.records.filter((r): r is Cycle=>r.kind==='cycle' && r.status!=='cancelled' && r.date>=addDays(today,-1) &&
      (role==='owner'?r.ownerBinding===binding:r.cookBinding===binding));
    const recent=this.store.events.filter(e=>e.kind==='kitchen_commit' && e.householdId===h.id && e.binding===binding && e.scope==='allowed' &&
      ['request','update','more','clarify'].includes(String(e.intent)) &&
      !((e.records || []) as KitchenRecord[]).some(r=>r.kind==='fact')).slice(-6)
      .map(e=>({ intent:e.intent, source:e.allowedText, reply:(e.reply as ReplyContent)?.text }));
    const quoted=(current.message as {context?:{id?:string}}).context?.id;
    const sent=quoted?this.store.events.find(e=>['kitchen_send_result','reply_result','audio_reply_result'].includes(e.kind) && e.messageId===quoted):undefined;
    const quotedNotice=sent?.noticeId?h.records.find((r):r is Notice=>r.kind==='notice' && r.id===sent.noticeId && r.binding===binding):undefined;
    const quotedCommit=sent?this.store.events.find(e=>e.kind==='kitchen_commit' && e.householdId===h.id && e.binding===binding && e.sourceKey===(sent.sourceKey || sent.key)):undefined;
    const replyToCheckId=quotedNotice?.checkId || (typeof quotedCommit?.checkId==='string'?quotedCommit.checkId:'');
    const quotedIncoming=quoted?this.store.events.find(e=>e.kind==='message_received' && e.householdId===h.id &&
      e.participantBinding===binding && (e.message as {id?:string}).id===quoted):undefined;
    const inputCommit=quotedIncoming?this.store.events.find(e=>e.kind==='kitchen_commit' && e.sourceKey===quotedIncoming.key && e.householdId===h.id && e.binding===binding && e.scope==='allowed'):undefined;
    const refCommit=inputCommit || quotedCommit;
    const refCycleIds=(refCommit?.cycleIds as string[] | undefined) || ((refCommit?.records || []) as KitchenRecord[]).filter(r=>r.kind==='cycle').map(r=>r.id);
    const refCycle=quotedNotice?.cycleId || (refCycleIds.length===1?refCycleIds[0]:undefined);
    const ingredientReference=quoted?{key:quotedIncoming?.key || sent?.key || '',cycleId:refCycle || '',unavailable:!refCycle || !cycles.some(c=>c.id===refCycle),
      // Only an allowed same-binding owner update can contribute original ingredient text.
      source:inputCommit?.intent==='update'?String(inputCommit.allowedText || '').slice(0,6000):undefined}:undefined;
    const checks=h.records.filter((r):r is StockCheck=>r.kind==='check' && (role==='cook'?r.cookBinding===binding:r.ownerBinding===binding) &&
      (cycles.some(c=>c.id===r.cycleId) || r.id===replyToCheckId));
    const context={ trustedRole:role, householdId:h.id, sourceLocalDate:today,receivedAt:current.at, rules:h.rules,replyToCheckId,checks,
      catalog:h.records.filter(r=>r.kind==='meal' && r.status==='enabled'), facts,
      cycles:cycles.map(c=>role==='owner'?c:{ id:c.id,date:c.date,categories:c.categories,status:c.status,prepared:c.prepared,
        ...(c.status==='handoff'?{selected:c.selected,items:c.items}: {}) }),
      restocks:h.records.filter(r=>r.kind==='restock' && ['open','ordered'].includes(r.status)), recent,
      ingredientReference, savedRecipes:role==='owner'?availableRecipes(h,this.store.events):[] };
    const modelKey=`${key}:interpret`, config=this.config();
    let result=this.store.events.find(e=>e.kind==='model_result' && e.key===modelKey) as ModelResult | undefined;
    const savedAttempt=this.store.events.find(e=>e.kind==='model_attempt' && e.key===modelKey);
    const cachedStale=!!result && (savedAttempt?.contextRuleVersion!==undefined?savedAttempt.contextRuleVersion!==h.ruleVersion:savedAttempt?.contextRevision!==h.revision);
    if (!result) {
      if (this.store.has('model_attempt',modelKey)) result={status:'unknown',reason:'kitchen_interrupted'};
      else {
        const request=kitchenRequest(config.deployment,context,text);
        await this.store.append({kind:'model_attempt',key:modelKey,sourceMessageId:`in:${current.key}`,householdId:h.id,purpose:'kitchen_interpret',
          endpoint:config.endpoint,deployment:config.deployment,promptVersion:`${kitchenPolicy}-${assistantIdentityVersion}`,request,attempt:1,contextRevision:h.revision,contextRuleVersion:h.ruleVersion});
        try { result=await this.generate(config,request); } catch { result={status:'unknown',reason:'kitchen_network_error'}; }
      }
      await this.store.append({kind:'model_result',key:modelKey,...result});
    }
    if (!this.roles.isCurrent(current)) return failedReply;
    const live=household(this.store.events,h.id)!;
    const rulesChanged=live.ruleVersion!==h.ruleVersion;
    h=live;
    let intent: Intent | undefined, records: KitchenRecord[]=[], response=failedReply,cycleIds:string[]=[];
    try {
      if (result.status!=='completed' || !result.outputText) throw new Error('Interpretation unavailable.');
       intent=parseIntent(result.outputText,text);
       if(role==='owner' && intent.scope==='allowed' && intent.listAction!=='none')intent.intent='update';
       if(role==='owner' && intent.intent==='update' && !intent.cycleId && intent.selections.length &&
         !cycles.some(c=>c.status!=='handoff' && intent!.selections.some(s=>c.categories.includes(s.category)) && (!intent!.date || c.date===intent!.date))) {
         // A known explicit selection can begin an owner cycle whether the classifier calls it request or update.
         intent.intent='request';intent.categories=[...new Set(intent.selections.map(s=>s.category))];
       }
       if (intent.referenceKey && (!ingredientReference || ingredientReference.unavailable || ingredientReference.key!==intent.referenceKey)) throw new Error('Unavailable ingredient reference.');
       if (ingredientReference && intent.listAction!=='none') {
         if(ingredientReference.unavailable || (intent.cycleId && intent.cycleId!==ingredientReference.cycleId))throw new Error('Conflicting ingredient reference.');
         intent.cycleId=ingredientReference.cycleId;
       }
      if((cachedStale || rulesChanged) && intent.intent!=='stock')throw new Error('Stale household interpretation.');
      if(replyToCheckId && ['stock','status'].includes(intent.intent)) {
        if(intent.checkId && intent.checkId!==replyToCheckId)throw new Error('Conflicting reply-to check.');
        intent.checkId=replyToCheckId;
      }
      if (intent.scope==='blocked') response=scopeReply;
      else if (intent.scope==='uncertain' || intent.intent==='clarify') response=clarification;
      else { const applied=this.apply(h,current,intent,today); records=applied.records; response=applied.reply;cycleIds=applied.cycleIds || []; }
    } catch {
      records=[]; response=clarification;cycleIds=[];
      await this.store.append({kind:'kitchen_validation_failed',key:current.key,householdId:h.id,reason:'invalid_or_ambiguous_interpretation'});
    }
    // No raw mixed/blocked input is injected into later answer context.
    const allowedText=intent?.scope==='allowed' ? text : '';
    const stored=await commitHouse(this.store,h,h.id,key,records,{sourceKey:current.key,binding,scope:intent?.scope || 'uncertain',
      intent:intent?.intent || 'clarify',checkId:intent?.checkId,cycleIds,allowedText,reply:response,policyVersion:kitchenPolicy,modelRunKey:modelKey});
    return stored.reply as ReplyContent;
  }
  private apply(h: House, current: JournalEvent, i: Intent, today: string): { records: KitchenRecord[]; reply: ReplyContent;cycleIds?:string[] } {
    const binding=String(current.participantBinding), owner=current.participantRole==='owner';
    const activeOwner=this.roles.active('owner',h.id), activeCook=this.roles.active('cook',h.id);
    const changes=new Map<string,KitchenRecord>();
    const put=(r: KitchenRecord)=>{const old=h.records.find(x=>x.id===r.id); changes.set(r.id,{...r,version:(old?.version || 0)+1});};
    const meals=h.records.filter((r):r is Meal=>r.kind==='meal' && r.status==='enabled');
    const candidates=h.records.filter((r):r is Cycle=>r.kind==='cycle' && r.status!=='cancelled' && r.date>=addDays(today,-1) &&
      r.ownerBinding===activeOwner?.bindingKey && r.cookBinding===activeCook?.bindingKey);
    let cycle=i.cycleId?candidates.find(c=>c.id===i.cycleId):undefined;
    if(!cycle && i.checkId){const c=h.records.find((r):r is StockCheck=>r.kind==='check' && r.id===i.checkId);cycle=candidates.find(x=>x.id===c?.cycleId);}
    if (i.cycleId && !cycle) throw new Error('Unknown request.');
    if (!cycle && ['update','more','progress'].includes(i.intent)) {
      const matching=candidates.filter(c=>!i.categories.length || i.categories.some(cat=>c.categories.includes(cat)));
      const unfinished=matching.filter(c=>c.status!=='handoff');
      if(unfinished.length===1)cycle=unfinished[0];
      else if (matching.length===1) cycle=matching[0]; else throw new Error('Ambiguous request.');
    }
    const traceCycles=new Set<string>();if(cycle)traceCycles.add(cycle.id);
    let response=savedReply;
    if (i.intent==='request') {
      if (!activeOwner || !activeCook || !i.categories.length || (owner && !i.selections.length)) throw new Error('Meal request needs category and known owner dish.');
      const groups=h.rules.groups.filter(g=>g.categories.some(cat=>i.categories.includes(cat)));
      if (!groups.length) throw new Error('No meal group.');
      if(owner && groups.length!==1)throw new Error('Select one meal group.');
      const phrases: {text:string;speech:string}[]=[];
      const ready: Cycle[]=[];
      for (const group of groups) {
        const date=i.date || addDays(today,group.dayOffset);
        if (date<today || date>addDays(today,7)) throw new Error('Date outside planning window.');
        const previous=h.records.find((r):r is Cycle=>r.kind==='cycle' && r.date===date && r.group===group.id);
        if (previous && (previous.ownerBinding!==activeOwner.bindingKey || previous.cookBinding!==activeCook.bindingKey || previous.status==='cancelled')) throw new Error('Retired request.');
        const c: Cycle=previous || {id:idFor('cycle',`${h.id}:${date}:${group.id}`),kind:'cycle',version:1,status:'choosing',
          date,group:group.id,categories:group.categories,rules:structuredClone(h.rules),ruleVersion:h.ruleVersion,
          ownerBinding:activeOwner.bindingKey,cookBinding:activeCook.bindingKey,selected:{},skipped:[],shown:{},round:0,items:[],complete:false,prepared:false,source:current.key!};
        phrases.push(this.phrase(c));
        traceCycles.add(c.id);
        if (previous?.status==='handoff') ready.push(previous);
        if (!previous) { this.show(c,meals,h,today); put(c); if(!owner)this.menuNotices(h,c,current,meals,put); }
        if(owner)cycle=c;
      }
      response=reply(`${phrases.map(p=>p.text).join(', ')} aapki request mil gayi hai. Owner ki choice aur ingredients milte hi main aapko bata dungi.`,
        `${phrases.map(p=>p.speech).join(' और ')} आपकी request मिल गई है। Owner की choice और ingredients मिलते ही मैं आपको बता दूँगी।`);
      if (ready.length===groups.length && ready.length===1) response=this.handoff(ready[0],h.records.filter((r):r is Meal=>r.kind==='meal'));
      if(owner)i={...i,intent:'update',cycleId:cycle!.id};
    }
    if (i.intent==='more') {
      if (!owner || !cycle || cycle.status==='handoff') throw new Error('Invalid options request.');
      cycle.round++; this.show(cycle,meals,h,today); put(cycle); this.menuNotices(h,{...cycle,version:cycle.version+1},current,meals,put);
      response=reply('Naye options bhej rahi hoon. Har meal ka ek option tap kijiye, ya text/voice mein bataiye.');
    } else if (i.intent==='update') {
      if (!owner || !cycle) throw new Error('Owner request required.');
      const check=h.records.find((r):r is StockCheck=>r.kind==='check' && r.id===cycle!.checkId);
      if(check && !['blocked','cancelled'].includes(check.status))return {records:[],cycleIds:[cycle.id],reply:reply('Is checklist ka stock check shuru ho chuka hai ya close ho gaya hai. Iski list ya deadline ab badal nahi sakti. Nayi meal request alag bhejiye.')};
      const correcting=cycle.status==='handoff' || (cycle.handoffCount || 0)>0;
      if (i.date && i.date!==cycle.date) throw new Error('Conflicting date.');
      if(i.listAction==='forget') {
        const key=dishKey(Object.values(cycle.selected)),old=h.records.find((r):r is Recipe=>r.kind==='recipe' && r.dishKey===key);
        const historical=availableRecipes(h,this.store.events).find(r=>r.dishKey===key);
        if(!key || (!old && !historical))throw new Error('No saved recipe.');
        put({...old || historical!,id:recipeId(key),kind:'recipe',status:'deleted',items:[],source:current.key!,sourceDate:today});
        if(cycle.reusePending){cycle.items=[];cycle.recipeRefs=[];cycle.reusePending=false;cycle.complete=false;cycle.ingredientRevision=(cycle.ingredientRevision || 0)+1;put(cycle);}
        return {records:[...changes.values()],cycleIds:[cycle.id],reply:reply('Is dish ki saved ingredient list forget kar di hai. Purani shopping history nahi badli.')};
      }
      if (i.selections.some(s=>cycle!.selected[s.category] && cycle!.selected[s.category]!==s.mealId)) {
        // A changed dish cannot silently inherit ingredients from the previous choice.
        cycle.items=[]; cycle.complete=false;cycle.recipeRefs=[];cycle.reusePending=false;cycle.collecting=false;cycle.recipeLookupDone=false;
      }
      for (const s of i.selections) {
        if (!cycle.categories.includes(s.category) || !meals.some(m=>m.id===s.mealId && m.category===s.category)) throw new Error('Unknown meal selection.');
        cycle.selected[s.category]=s.mealId; cycle.skipped=cycle.skipped.filter(c=>c!==s.category);
      }
      for (const c of i.skips) { if (!cycle.categories.includes(c)) throw new Error('Invalid skip.');
        if(cycle.selected[c]){cycle.items=[];cycle.complete=false;cycle.recipeRefs=[];cycle.reusePending=false;cycle.recipeLookupDone=false;}
        delete cycle.selected[c]; if (!cycle.skipped.includes(c)) cycle.skipped.push(c); }
      if(i.rememberMode && i.rememberMode!=='default')cycle.rememberMode=i.rememberMode;
      if(i.listAction==='recall') {response=this.ingredientPrompt(cycle,current,today,put);return {records:[...changes.values()],cycleIds:[cycle.id],reply:response};}
      if((i.removeIndexes || []).some(n=>n>=cycle!.items.length))throw new Error('Unknown ingredient index.');
      if(i.removeIndexes?.length)cycle.items=cycle.items.filter((_,n)=>!i.removeIndexes!.includes(n));
      if (i.ingredientsMode==='replace') cycle.items=[];
      if (i.items.length && i.ingredientsMode==='none') throw new Error('Ingredient action missing.');
      for (const item of i.items) {
        const old=cycle.items.find(x=>normalized(x.label)===normalized(item.label));
        if (old) { if (old.quantity && item.quantity && old.quantity!==item.quantity && i.listAction!=='edit') throw new Error('Quantity conflict.'); Object.assign(old,item,{sourceKey:current.key}); }
        else cycle.items.push({...item,sourceKey:current.key});
      }
      if (cycle.items.length>35) throw new Error('Checklist too long.');
      if(i.items.length || i.removeIndexes?.length || i.listAction==='edit')cycle.ingredientRevision=(cycle.ingredientRevision || 0)+1;
      if(i.items.length || i.removeIndexes?.length)cycle.recipeLookupDone=true;
      if(i.multipart)cycle.collecting=true;
      const confirming=i.listAction==='confirm' || (i.complete && (!i.items.length || explicitFinish(conversationText(this.store.events,current) || '')));
      cycle.complete=i.complete && !i.multipart;
      if(cycle.collecting && !confirming)cycle.complete=false;
      if(confirming){cycle.collecting=false;cycle.complete=true;cycle.reusePending=false;}
      if(cycle.complete && !cycle.collecting && (i.items.length || i.removeIndexes?.length))cycle.reusePending=false;
      if(i.listAction==='edit' && !i.complete){cycle.collecting=true;cycle.complete=false;}
      const missing=cycle.categories.filter(c=>!cycle!.selected[c] && !cycle!.skipped.includes(c));
      // Only a fresh empty selection can propose history. Never overwrite manually entered parts.
      if(!missing.length && !cycle.items.length && !cycle.recipeLookupDone && i.listAction!=='edit' && !i.removeIndexes?.length && i.ingredientsMode!=='replace') {
        cycle.recipeLookupDone=true;
        const proposal=proposedRecipe(cycle,availableRecipes(h,this.store.events));
        if(proposal){cycle.items=proposal.items;cycle.recipeRefs=proposal.refs;cycle.reusePending=true;cycle.complete=false;}
      }
      if (!missing.length && cycle.skipped.length===cycle.categories.length) {cycle.status='cancelled'; response=reply('Is meal request ko skip kar diya hai.','इस meal request को skip कर दिया है।');}
      else if (missing.length) {
        response=reply(`Choice save hai. Ab ${missing.join(' + ')} ka dish choose kar dijiye. Ingredients saath mein ya baad mein bhej sakte hain.`);
        if(owner && !h.records.some(r=>r.kind==='cycle' && r.id===cycle!.id))this.menuNotices(h,cycle,current,meals,put,missing);
      }
      else if (!cycle.items.length || !cycle.complete || cycle.reusePending) {
        cycle.status='ingredients';put(cycle); response=this.ingredientPrompt(cycle,current,today,put);
      }
      else {
        const recipes=availableRecipes(h,this.store.events);
        if(cycle.recipeRefs?.some(ref=>!recipes.some(r=>r.id===ref.id && r.version===ref.version)))throw new Error('Saved ingredient version changed; request fresh list.');
        const key=dishKey(Object.values(cycle.selected)),existing=h.records.find((r):r is Recipe=>r.kind==='recipe' && r.dishKey===key);
        if(cycle.rememberMode!=='once' && (!existing || existing.status!=='deleted' || cycle.rememberMode==='save' || i.items.length)) {
          put({id:recipeId(key),kind:'recipe',version:1,status:'active',dishKey:key,mealIds:Object.values(cycle.selected),
            items:structuredClone(cycle.items),source:current.key!,sourceDate:cycle.date,ownerBinding:binding});
        }
        cycle.status='handoff';
        cycle.handoffCount=(cycle.handoffCount || 0)+1;
        cycle.baselineVersion=(h.records.find(r=>r.id===cycle!.id)?.version || 0)+1;
        const content=this.handoff(cycle,meals,correcting);
        const duration=cycle.rules.inventoryCheckSeconds%60===0?`${cycle.rules.inventoryCheckSeconds/60} minutes`:`${cycle.rules.inventoryCheckSeconds} seconds`;
        const instruction=cycle.rules.inventoryBaselineMode==='needed'?
          'Jo items ghar mein hain, unhe list se hatane ke liye bata dijiye. Baaki items order list mein rahenge. Kuch aur chahiye toh woh bhi bataiye.':
          'Jo cheezein ghar mein hain bata dijiye, aur kuch missing ho toh woh bhi bataiye.';
        content.text+=`\nStock check ke liye aapke paas ${duration} hain. ${instruction} Poora time hone ke baad final list owner ko bhejungi.`;
        if(content.text.length>3000)throw new Error('Timed checklist too long.');
        const notice=this.notice(h,{...cycle,version:cycle.baselineVersion},current,activeCook!,'cook',content,true,put);
        const fresh=newCheck(cycle,notice,current);cycle.checkId=fresh.id;notice.purpose='checklist';notice.checkId=fresh.id;notice.baselineVersion=cycle.baselineVersion;
        put(notice);put(fresh);
        response=reply('Theek hai, dishes aur ingredients note kar liye hain.', 'ठीक है, dishes और ingredients note कर लिए हैं।');
      }
      put(cycle);
    } else if(i.intent==='stock') {
      const input=stockInput(h,current,i);put(input);
      response=input.status==='late'?reply('Stock-check ka time poora ho gaya hai. Is closed list mein ab badlav nahi kar sakti.'):reply('Stock ka update note kar liya hai. Poora check time hone ke baad final list bhejungi.');
      if(input.status==='recorded')for(const action of input.actions.filter(a=>a.op==='available')) {
        const check=h.records.find((r):r is StockCheck=>r.kind==='check' && r.id===input.checkId)!;
        if(!check.deadline)continue; // Pending delivery must be reconciled against the actual cutoff first.
        const item=check.baseline[action.index];
        const needs=h.records.filter((r):r is Restock=>r.kind==='restock' && ['open','ordered'].includes(r.status) && normalized(r.item.label)===normalized(item.label));
        for(const need of needs)if((!need.item.quantity || quantityKey(need.item.quantity)===quantityKey(item.quantity)) && (!action.item.quantity || !item.quantity || quantityKey(action.item.quantity)===quantityKey(item.quantity)))put({...need,status:'resolved',source:current.key!,reportedAt:current.at});
      }
    } else if (i.intent==='progress') {
      if (!cycle || !i.evidence) throw new Error('Which meal completed?');
      cycle.prepared=true; put(cycle);
      response=reply('Meal ready hone ka update save kar liya hai.','Meal ready होने का update save कर लिया है।');
    } else if (i.intent==='greeting' || i.intent==='help') response=reply(`Main ${productName} hoon, aapki meal planning assistant. Meal choices, ingredients, kitchen ki zaroorat ya meal progress bataiye.`, `मैं ${assistantSpeechName} हूँ, आपकी meal planning assistant। Meal choices, ingredients, kitchen की ज़रूरत या meal progress बताइए।`);
    else if (i.intent==='rules') response=reply('Household rules owner local setup page se badal sakte hain. Is message se koi permanent rule nahi badla hai.', 'Household rules owner local setup page से बदल सकते हैं। इस message से कोई permanent rule नहीं बदला है।');
    else if (i.intent==='status') response=this.status(h,current,today,cycle);

    if ((i.selections.length || i.skips.length || i.items.length || i.complete) && i.intent!=='update') throw new Error('Unexpected selection actions.');
    if (i.facts.length && !['memory','update','restock'].includes(i.intent)) throw new Error('Unexpected memory actions.');
    if (i.restocks.length && !['restock','update','memory','stock'].includes(i.intent)) throw new Error('Unexpected restock action.');
    if(i.stock?.length && i.intent!=='stock')throw new Error('Unexpected stock actions.');
    for (const [n,f] of i.facts.entries()) {
      const old=f.id?h.records.find((r):r is Fact=>r.kind==='fact' && r.id===f.id):undefined;
      if (f.id && (!old || (old.binding!==binding && !owner))) throw new Error('Unknown/private fact.');
      if (f.action==='forget') {if (!old) throw new Error('Unknown fact.'); put({...old,status:'deleted',source:current.key!}); continue;}
      if (old?.status==='deleted') throw new Error('Deleted fact cannot be recreated by old source.');
      const duplicate=h.records.find((r):r is Fact=>r.kind==='fact' && r.binding===binding && normalized(r.label)===normalized(f.label) && r.status!=='superseded');
      if (duplicate && !old && duplicate.status==='deleted') throw new Error('Forgotten fact requires explicit new reviewed instruction.');
      const previous=old || duplicate;
      const until=f.untilDate || (f.kind==='temporary' ? today : null);
      if (until && (until<today || until>addDays(today,366) || new Date(`${until}T12:00:00Z`).toISOString().slice(0,10)!==until)) throw new Error('Invalid temporary validity.');
      if (f.mealIds?.some(id=>!meals.some(m=>m.id===id))) throw new Error('Unknown preference meal.');
      put({ id:previous?.id || idFor('fact',current.key!,n),kind:'fact',version:1,status:owner && f.durable && f.kind!=='temporary'?'confirmed':f.kind==='temporary'?'confirmed':'candidate',
        factKind:f.kind,label:f.label,value:f.value,evidence:f.evidence,audience:f.kind==='temporary'?'shared':owner?'owner':'self',binding,validUntil:until,source:current.key!,
        mealIds:f.mealIds || [],preference:f.preference || 'none' });
    }
    for (const [n,r] of i.restocks.entries()) {
      const old=r.id?h.records.find((x):x is Restock=>x.kind==='restock' && x.id===r.id):h.records.find((x):x is Restock=>x.kind==='restock' && ['open','ordered'].includes(x.status) && normalized(x.item.label)===normalized(r.item.label));
      if (r.id && !old) throw new Error('Unknown restock.');
      if (r.action!=='need' && !old) throw new Error('Unknown need.');
      if (r.action==='ordered' && !owner) throw new Error('Owner must report order.');
      if (old && r.item.quantity && old.item.quantity && r.item.quantity!==old.item.quantity) throw new Error('Quantity conflict or partial receipt.');
      const status=({need:'open',ordered:'ordered',received:'resolved',cancel:'cancelled'} as const)[r.action];
      put({id:old?.id || idFor('restock',current.key!,n),kind:'restock',version:1,status,item:old && !r.item.quantity?{...r.item,quantity:old.item.quantity}:r.item,source:current.key!,reportedAt:String(current.serviceWindowAt || current.at)});
    }
    if (i.intent==='restock' && i.restocks.length) response=reply('Kitchen ki zaroorat ka update save hai. Pending needs alag se rakhi hain; maine koi order place nahi kiya hai.', 'Kitchen की ज़रूरत का update save है। Pending needs अलग से रखी हैं; मैंने कोई order place नहीं किया है।');
    if(i.intent==='stock' && i.restocks.length)response=reply(`${response.text} Alag household need ka update bhi save hai; closed list mein add nahi kiya hai.`);
    if (i.intent==='memory' && !i.facts.length) throw new Error('No memory source.');
    if (i.scope==='mixed') response=reply(`${response.text}\n${scopeReply.text}`,`${response.speechText}\n${scopeReply.speechText}`);
    return {records:[...changes.values()],reply:response,cycleIds:[...traceCycles]};
  }
  private async tap(h:House,current:JournalEvent,today:string):Promise<ReplyContent> {
    const message=current.message as {interactive?:{type?:string;button_reply?:{id?:string};list_reply?:{id?:string}};context?:{id?:string}};
    const id=message.interactive?.type==='button_reply'?message.interactive.button_reply?.id:message.interactive?.type==='list_reply'?message.interactive.list_reply?.id:undefined;
    const choice=h.records.find((r):r is Choice=>r.kind==='choice' && r.options.some(o=>o.id===id));
    const cycle=choice?h.records.find((r):r is Cycle=>r.kind==='cycle' && r.id===choice.cycleId):undefined;
    const stale=reply('Yeh option ab current nahi hai. Latest list use kijiye, ya meal aur change text/voice mein bataiye.');
    if(current.participantRole!=='owner' || !choice || !cycle || choice.binding!==current.participantBinding)return this.commitTap(h,current,stale);
    const attempts=this.store.events.filter(e=>['reply_attempt','kitchen_send_attempt'].includes(e.kind) && e.choiceId===choice.id && e.householdId===h.id && e.participantBinding===choice.binding);
    const results=attempts.flatMap(a=>this.store.events.filter(e=>['reply_result','kitchen_send_result'].includes(e.kind) && e.key===a.key && e.status==='accepted'));
    if(!results.length || (message.context?.id && !results.some(r=>r.messageId===message.context!.id)))return this.commitTap(h,current,stale);
    if(choice.status==='used')return this.commitTap(h,current,reply('Is option ka jawab pehle hi save ho chuka hai. Koi naya change ho toh text/voice mein bataiye.'));
    if(!choiceIsCurrent(choice,cycle,today) || cycle.cookBinding!==this.roles.active('cook',h.id)?.bindingKey)return this.commitTap(h,current,stale);
    const option=choice.options.find(o=>o.id===id)!;
    const intent:Intent={scope:'allowed',intent:'update',cycleId:cycle.id,categories:[],date:'',dateEvidence:'',evidence:option.title,
      selections:choice.phase==='meal'?[{category:choice.category!,mealId:option.value,evidence:option.title}]:[],skips:[],
      ingredientsMode:'none',complete:choice.phase==='ingredients' && option.value==='confirm',items:[],restocks:[],facts:[],
      listAction:choice.phase==='ingredients'?(option.value==='confirm'?'confirm':'edit'):'none'};
    let applied:ReturnType<Kitchen['apply']>;
    try {applied=this.apply(h,current,intent,today);}catch {return this.commitTap(h,current,stale);}
    const records=[...applied.records,{...choice,version:choice.version+1,status:'used' as const,usedSource:current.key}];
    const stored=await commitHouse(this.store,h,h.id,`kitchen:${current.key}`,records,{sourceKey:current.key,binding:current.participantBinding,
      scope:'allowed',intent:'update',allowedText:option.title,reply:applied.reply,cycleIds:[cycle.id],policyVersion:kitchenPolicy,choiceId:choice.id});
    return stored.reply as ReplyContent;
  }
  private async commitTap(h:House,current:JournalEvent,response:ReplyContent):Promise<ReplyContent> {
    await commitHouse(this.store,h,h.id,`kitchen:${current.key}`,[],{sourceKey:current.key,binding:current.participantBinding,
      scope:'uncertain',intent:'clarify',allowedText:'',reply:response,policyVersion:kitchenPolicy});return response;
  }
  private ingredientPrompt(c:Cycle,current:JournalEvent,today:string,put:(r:KitchenRecord)=>void):ReplyContent {
    if(!c.items.length)return reply('Dish save hai. Iske ingredients ki list bhej dijiye. Ek saath ya parts mein bhej sakte hain; parts hon toh bata dijiye.');
    const list=c.items.map(i=>`${i.label}${i.quantity?` (${i.quantity})`:''}`).join(', ');
    const text=c.reusePending?`Is dish/meal ke liye aapne pehle yeh ingredients diye the: ${list}.\nYehi list use karoon, ya kuch badalna hai?`:
      `Aapke ingredients save hain: ${list}.\n${c.collecting?'Baaki parts bhej dijiye; poori list ho jaaye toh send/done kahiye.':'Yeh poori list hai toh send kijiye, ya jo badalna hai bataiye.'}`;
    const response=reply(text);
    if(text.length<=1024){const choice=makeChoice(c,current.key!,today,'ingredients',[{title:c.reusePending?'Use saved list':'Send this list',value:'confirm'},{title:'Edit ingredients',value:'edit'}]);
      put(choice);response.buttons=choice.options.map(({id,title})=>({id,title}));response.choiceId=choice.id;}
    return response;
  }
  private menuNotices(h:House,c:Cycle,current:JournalEvent,meals:Meal[],put:(r:KitchenRecord)=>void,only=c.categories) {
    const owner=this.roles.active('owner',h.id)!;
    for(const category of only) {
      const options=(c.shown[category] || []).map((id,n)=>({value:id,title:`${n+1}. ${meals.find(m=>m.id===id)!.name}`}));
      const content=this.options({...c,categories:[category]},meals);
      if(options.length && content.text.length<=1024) {
        const choice=makeChoice(c,current.key!,localDate(new Date(this.roles.now()).toISOString(),c.rules.timezone),'meal',options,category);put(choice);
        content.buttons=choice.options.map(({id,title})=>({id,title}));content.choiceId=choice.id;
      }
      const notice=this.notice(h,c,current,owner,'owner',content,false,put,category);notice.purpose='choices';put(notice);
    }
  }
  private show(c: Cycle, meals: Meal[], h: House, today: string) {
    // Owner preferences influence owner options, but private facts are never put in the cook's model context.
    const facts=h.records.filter((r):r is Fact=>r.kind==='fact' && r.status==='confirmed' && r.binding===c.ownerBinding && (!r.validUntil || r.validUntil>=today));
    const avoid=new Set(facts.filter(f=>f.preference==='avoid').flatMap(f=>f.mealIds || []));
    const prefer=new Set(facts.filter(f=>f.preference==='prefer').flatMap(f=>f.mealIds || []));
    for (const category of c.categories) {
      const choices=meals.filter(m=>m.category===category && !avoid.has(m.id)).sort((a,b)=>Number(prefer.has(b.id))-Number(prefer.has(a.id)));
      c.shown[category]=choices.slice((c.round*3)%Math.max(choices.length,1),(c.round*3)%Math.max(choices.length,1)+3).map(m=>m.id);
    }
  }
  private options(c: Cycle, meals: Meal[]): ReplyContent {
    const phrase=this.phrase(c);
    const lines=c.categories.map(cat=>`${c.categories.length>1?`${cat}:\n`:''}${(c.shown[cat] || []).map((id,n)=>`${n+1}. ${meals.find(m=>m.id===id)!.name}`).join('\n') || 'Abhi suitable saved options nahi hain. Local setup mein options review kijiye.'}`);
    const speech=c.categories.map(cat=>`${c.categories.length>1?`${cat} में `:''}${(c.shown[cat] || []).map((id,n)=>`${['पहला','दूसरा','तीसरा'][n]} option, ${spokenDish(meals.find(m=>m.id===id)!.name)}`).join('। ') || 'अभी suitable saved options नहीं हैं। Local setup में options review कीजिए।'}`);
    return reply(`${phrase.text} yeh options hain:\n${lines.join('\n\n')}\nAap kya rakhna chahenge? Saath mein ingredients bhi bhej dijiye. Aur options chahiye ya meal skip karna ho toh bataiye.`,
      `${phrase.speech} ये options हैं। ${speech.join('। ')}। आप क्या रखना चाहेंगे? साथ में ingredients भी भेज दीजिए। और options चाहिए या meal skip करना हो तो बताइए।`);
  }
  private notice(h: House,c:Cycle,current:JournalEvent,to:{identity:string;bindingKey:string},role:'owner'|'cook',content:ReplyContent,voice:boolean,put:(r:KitchenRecord)=>void,suffix='') {
    const notice:Notice={id:idFor('notice',`${c.id}:${c.version}:${role}:${current.key}:${suffix}`),kind:'notice',version:1,status:'queued',cycleId:c.id,cycleVersion:c.version,
      recipientRole:role,recipient:to.identity,binding:to.bindingKey,text:content.text,speech:content.speechText || content.text,voice,
      source:current.key!,phoneNumberId:String(current.phoneNumberId),createdAt:current.at,renderDate:localDate(new Date(this.roles.now()).toISOString(),c.rules.timezone),
      ...(content.buttons?{buttons:content.buttons,choiceId:content.choiceId}:{})};
    put(notice);return notice;
  }
  private phrase(c:Cycle) {return mealPhrase(c.date,c.categories,localDate(new Date(this.roles.now()).toISOString(),c.rules.timezone));}
  private handoff(cycle:Cycle,meals:Meal[],correcting=false):ReplyContent {
    const names=cycle.categories.filter(c=>cycle.selected[c]).map(c=>({category:c,name:meals.find(m=>m.id===cycle.selected[c])!.name}));
    const phrase=this.phrase(cycle);
    const written=`${correcting?'Correction: pichhli list ki jagah yeh updated list hai.\n':''}${phrase.text} ${names.map(n=>`${names.length>1?`${n.category} mein `:''}${n.name}`).join('; ')} banana hai.\nIngredients: ${cycle.items.map(x=>`${x.label}${x.quantity?` (${x.quantity})`:''}`).join(', ')}.`;
    const spoken=`${correcting?'Correction: पिछली list की जगह यह updated list है। ':''}${phrase.speech} ${names.map(n=>`${names.length>1?`${n.category} में `:''}${spokenDish(n.name)}`).join(' और ')} बनाना है। Ingredients हैं: ${cycle.items.map(x=>`${x.speech}${x.quantity?` (${x.quantity})`:''}`).join(', ')}।`;
    if (written.length>3000 || spoken.length>3000) throw new Error('Checklist exceeds message size.');
    return reply(written,spoken);
  }
  private status(h: House,current:JournalEvent,today:string,cycle?:Cycle):ReplyContent {
    const owner=current.participantRole==='owner', binding=String(current.participantBinding);
    const check=cycle?.checkId?h.records.find((r):r is StockCheck=>r.kind==='check' && r.id===cycle.checkId):undefined;
    if(check){
      const snapshot=h.records.find((r):r is Shopping=>r.kind==='shopping' && r.id===check.snapshotId);
      if(owner && snapshot)return snapshot.text.length<=3800?reply(snapshot.text):reply('Final list bahut lambi hai. Local setup ke stock-check review mein poori saved list dekhiye.');
      if(check.status==='awaiting_delivery')return reply('Checklist audio ki delivery confirm hone ka intezaar hai. Stock check ka timer abhi shuru nahi hua hai.');
      if(check.status==='checking')return reply('Stock check chal raha hai. Poora time hone ke baad final list owner ko bhejungi.');
      if(check.status==='finalizing')return reply('Stock-check ka time poora ho gaya hai. Time par aaye updates process karke final list taiyar kar rahi hoon.');
      if(check.status==='blocked')return reply('Stock check ya final list ki delivery confirm nahi hui hai. Owner local status check kar lijiye.');
      return reply('Stock-check ki list close ho chuki hai. Nayi household need ho toh alag se bata dijiye.');
    }
    if(cycle?.status==='handoff' && (owner?cycle.ownerBinding===binding:cycle.cookBinding===binding)) return this.handoff(cycle,h.records.filter((r):r is Meal=>r.kind==='meal'));
    const facts=h.records.filter((r):r is Fact=>r.kind==='fact' && r.status==='confirmed' && (!r.validUntil || r.validUntil>=today) && (r.audience==='shared'||r.binding===binding));
    const needs=h.records.filter((r):r is Restock=>r.kind==='restock' && ['open','ordered'].includes(r.status));
    const plans=h.records.filter((r):r is Cycle=>r.kind==='cycle' && r.date>=addDays(today,-1) && (!cycle || r.id===cycle.id) && (owner?r.ownerBinding===binding:r.cookBinding===binding));
    const lines=plans.slice(-2).map(p=>{
      const phrase=this.phrase(p),status=p.prepared?'meal ready hone ka update hai':({choosing:'choice ka intezaar hai',ingredients:'ingredients ka intezaar hai',handoff:'dishes aur ingredients save hain',cancelled:'meal skip hai'} as const)[p.status];
      const names=owner || p.status==='handoff'?Object.values(p.selected).map(id=>h.records.find((r):r is Meal=>r.kind==='meal' && r.id===id)?.name || '').join(', '):'';
      return {text:`${phrase.text} ${status}.${names?` Dishes: ${names}.`:''}`,speech:`${phrase.speech} ${status}। ${spokenDish(names)}`};
    });
    const other=[...needs.slice(0,8).map(r=>`${r.item.label}: ${r.status==='ordered'?'ordered, receipt pending':'pending need'}.`),...facts.slice(-3).map(f=>`${f.label}: ${f.value}.`)];
    return reply([...lines.map(l=>l.text),...other].join('\n') || 'Abhi koi active meal update nahi hai.',[...lines.map(l=>l.speech),...other].join('। ') || 'अभी कोई active meal update नहीं है।');
  }
  summary(id=initialHousehold) {
    const h=household(this.store.events,id);
    return { initialized:!!h,revision:h?.revision,ruleVersion:h?.ruleVersion,enabledMeals:h?.records.filter(r=>r.kind==='meal' && r.status==='enabled').length || 0,
      cycles:h?.records.filter(r=>r.kind==='cycle').length || 0,facts:h?.records.filter(r=>r.kind==='fact' && r.status==='confirmed').length || 0,
      pendingRestock:h?.records.filter(r=>r.kind==='restock' && r.status==='open').length || 0,
      checks:h?.records.filter((r):r is StockCheck=>r.kind==='check').map(c=>({state:c.status,durationSeconds:c.durationSeconds,baselineMode:c.baselineMode || 'unconfirmed',startedAt:c.startedAt,deadline:c.deadline,reason:c.reason})) || [],
      shoppingSnapshots:h?.records.filter(r=>r.kind==='shopping').length || 0,inventoryBaselineMode:h?.rules.inventoryBaselineMode || 'unconfirmed',policyVersion:kitchenPolicy };
  }
}
