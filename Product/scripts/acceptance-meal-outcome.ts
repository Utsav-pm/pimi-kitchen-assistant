// Explicitly approved provider round. Synthetic homes and normal mocked delivery;
// no Meta credentials, WhatsApp sends or live database writes.
import {existsSync,mkdirSync,readFileSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {execFileSync} from 'node:child_process';
import {loadEnvironment,Settings,privateDirectory} from '../src/config.ts';
import {Journal} from '../src/journal.ts';
import {ParticipantRoles} from '../src/participants.ts';
import {VoiceReply} from '../src/voice-reply.ts';
import {AzureReply} from '../src/ai-reply.ts';
import {MealRuntime} from '../src/meal-runtime.ts';
import {MealDelivery} from '../src/meal-delivery.ts';
import {MealWorkspace,stateOf,recordsOf,profileOf,memberOf,sourceFrom,commitMeal} from '../src/meal-domain.ts';
import type {Meal,SourceJob} from '../src/meal-domain.ts';
import {callAgent} from '../src/agent-model.ts';
import {synthesize,transcribe,supportedSpeechLanguages} from '../src/elevenlabs.ts';
import {saveImage,saveVideo,mediaPath} from '../src/media.ts';
import {localDate} from '../src/households.ts';
import {AcceptanceBudget} from './acceptance-budget.ts';
import assert from 'node:assert/strict';
import {renderAcceptanceCard} from './acceptance-card.ts';

const arg=(name:string)=>{const i=process.argv.indexOf(name);return i<0?undefined:process.argv[i+1];};
const caseId=arg('--case'),attempt=arg('--attempt')||'1',selectedVariant=arg('--variant'),live=process.argv.includes('--live');
const inputs:Record<string,string[][]>={
  A01:[['Dal rice for five tonight.'],['For dinner today, make dal and rice for 5 people.'],['We are five for tonight’s dal rice dinner.']],
  A02:[['Everything for dal rice is here. Ask the cook to make dinner for four.'],['All dinner ingredients are available already; please tell the cook to start dal rice for four.'],['No shopping is needed for our four-person dal rice dinner. Please pass the cooking instruction to the cook.']],
  A03:[['Aaj ka dal rice dinner ban gaya hai.'],['Dinner ke liye dal chawal tayyar hai.'],['Aaj raat ka dal rice bana diya hai, ready hai.']],
  A04:[['Five for dinner—actually, make that four tonight. Our household still has two members.'],['Dinner is for 4 today, not 5. That is only tonight’s headcount; the household is still two.'],['Two guests are joining the two of us for dinner tonight: four servings total. Don’t change lunch or our household size.']],
  A05:[['Remember that I prefer less oil in dinner.','Change my dinner oil preference: normal oil is fine now.','Forget my dinner oil preference.'],['Please remember: use less oil for my dinners.','Actually, replace that preference—normal oil is fine for my dinners.','Please forget that oil preference altogether.'],['For future dinners, remember my preference for less oil.','Correction to my usual dinner preference: normal oil is okay.','Remove the remembered dinner oil preference.']],
  A06:[['I will check the dinner ingredients myself just for today. Keep the cook as the usual checker.'],['For tonight only, let me check stock. From tomorrow use our normal cook-checking rule.'],['Today’s dinner check is mine, not the cook’s; don’t change the standing default.']],
  A07:[['Cancel tonight’s dinner. Do not remove dal rice from the saved menu.','Now remove dal rice from the saved menu too.'],['We don’t need tonight’s meal. Keep its recipe saved for other days.','Separately, retire the dal rice recipe from the saved list.'],['Skip only tonight’s dinner, leaving the saved dish alone.','Please remove that dal rice dish from my saved recipes now.']],
  A08:[['Who should check dinner ingredients?'],['Can you confirm who is checking the dal and rice?'],['Who will check stock for tonight’s dinner?']],
  A09:[['Read https://youtube.com/shorts/sHweiUCePzw and tell me which recipe facts are actually available. Do not guess missing quantities.'],['Check https://youtu.be/_4ExzmrAYWk . Explain what is known from the source, and be clear if the video or captions are unavailable.'],['Inspect https://www.youtube.com/watch?v=rZfhw8Tsxic . I want to avoid ghee. Explain what the source supports and what still needs clarification.']],
  A10:[['Save a draft using only this recipe note. Leave the missing lentil quantity unknown.'],['Please read this recipe note and save what it actually says; don’t invent the missing amount.'],['Turn this note into a draft recipe and tell me which quantities are missing.']],
  A11:[['Explain and save the recipe in this video, keeping the no-ghee instruction. Do not invent any missing steps.'],['Is video ki recipe samjhaiye aur save kijiye. Ghee mat daalna; jo detail nahi hai use mat invent kijiye.'],['Read this video’s recipe and save the no-ghee version. State any limits of the visual or audio evidence.']],
  A12:[['Please write my replies in Hindi using Devanagari. Keep audio off.'],['Write to me in Tamil, with audio off.'],['Use Kannada text for my replies. Keep audio off.']],
};
if(!caseId||!inputs[caseId]||!/^\d{1,2}$/.test(attempt)||selectedVariant&&!/^[123]$/.test(selectedVariant))throw Error('Supply --case A01 through A12 and optional --attempt N / --variant 1–3.');
process.umask(0o077);loadEnvironment();const settings=new Settings(privateDirectory()),azure=settings.azure(),speech=settings.voice();
const budgetRoot=join(privateDirectory(),'meal-outcome-validation-2026-10-10');
if(!live){console.log(JSON.stringify({dryRun:true,caseId,variants:inputs[caseId].length,turns:inputs[caseId].reduce((n,v)=>n+v.length,0),media:caseId==='A10'?'recipe-note image':caseId==='A11'?'three narrated recipe clips':'none',paidCalls:0,metaSends:0}));process.exit(0);}
const budget=new AcceptanceBudget(budgetRoot,process.argv.includes('--full-round-approved'));
const round=join(budgetRoot,'acceptance-round-2026-10-11');mkdirSync(round,{recursive:true,mode:0o700});
const config={accessToken:'synthetic-no-send',appSecret:'fixture',verifyToken:'fixture',phoneNumberId:'10001',wabaId:'10002',graphVersion:'v25.0',allowedSenders:['10000000001']};
const owner='10000000001',cook='10000000002';
const save=(path:string,data:unknown)=>writeFileSync(path,JSON.stringify(data,null,2)+'\n',{mode:0o600,flush:true});
try{
  for(let variant=0;variant<3;variant++){
    if(selectedVariant&&variant+1!==Number(selectedVariant))continue;
    const directory=join(round,`${caseId}-v${variant+1}-attempt${attempt}`),outcomePath=join(directory,'outcome.json');
    if(existsSync(outcomePath)){console.log(JSON.stringify({caseId,variant:variant+1,existing:true,outcomePath}));continue;}
    if(existsSync(directory))throw Error('Interrupted case directory exists; inspect it before a new explicit attempt.');
    if(budget.remaining('model')<3)throw Error('Insufficient remaining approved model calls for another case.');
    mkdirSync(directory,{mode:0o700});const mediaRoot=join(directory,'media');mkdirSync(mediaRoot,{mode:0o700});
    const store=new Journal(join(directory,'events.jsonl'));let clock=Math.floor(Date.now()/1000)*1000,serial=0;
    const roles=new ParticipantRoles(store,()=>config,()=>clock);await roles.initialize();await roles.bindCook(cook,true);
    const voice=new VoiceReply(store,()=>({...speech,enabled:caseId==='A11'}),()=>config,new AzureReply(store,()=>azure));
    voice.adapters.download=async()=>{throw Error('No Meta network in acceptance fixtures');};voice.adapters.tts=async()=>{throw Error('Output TTS not part of simulated transport');};voice.adapters.upload=async()=>{throw Error('No Meta uploads in acceptance fixtures');};
    voice.adapters.stt=async(c,file,fetcher,root)=>{
      if(caseId!=='A11'||!mediaEvidence?.speechFile)throw Error('Unexpected paid transcription');
      const receipt=join(round,`transcript-${mediaEvidence.language}.json`),sourceHash=mediaEvidence.speechFile.sha256;
      if(existsSync(receipt)){const cached=JSON.parse(readFileSync(receipt,'utf8'));if(cached.sourceHash!==sourceHash||cached.status!=='completed')throw Error('Prior transcription is uncertain or belongs to a different sample.');return cached.result;}
      budget.reserve('transcription');save(receipt,{status:'attempted',sourceHash});const result=await transcribe(c,file,fetcher,root);save(receipt,{status:'completed',sourceHash,result});return result;
    };
    const runtime=new MealRuntime(store,roles,()=>azure,voice,{mediaRoot,audioLanguages:['en','hi','ta'],model:async(c,request,signal)=>{budget.reserve('model');return callAgent(c,request,fetch,signal);}});
    const sent:any[]=[];const send=async(type:string,...args:any[])=>{sent.push({type,to:args[1]===owner?'owner':'cook',text:['text','choices'].includes(type)?args[2]:null,...type==='reaction'?{emoji:args[3]}:{}});return {status:'accepted' as const,messageId:`simulated-${sent.length}`};};
    const delivery=new MealDelivery(store,roles,voice,{text:(...args)=>send('text',...args),choices:(...args)=>send('choices',...args),reaction:(...args)=>send('reaction',...args),audio:(...args)=>send('audio',...args)});
    const receive=(text:string,role:'owner'|'cook'='owner',extra:Record<string,unknown>={})=>{const message={id:`wamid.acceptance-${caseId}-${variant}-${++serial}`,from:role==='owner'?owner:cook,type:'text',text:{body:text},timestamp:String(clock/1000),...extra};return store.append({kind:'message_received',key:`10001:${message.id}`,phoneNumberId:'10001',message,...roles.stamp(message)});};
    const checks:{name:string;passed:boolean}[]=[],turns:any[]=[];let mediaEvidence:any=null;
    const check=(name:string,passed:unknown)=>checks.push({name,passed:!!passed});
    const startUsage=budget.summary(),start=Date.now();
    try{
      await runtime.initialize('home:initial');const seed=receive('Synthetic fixture setup; this is not an actual household.');const opening=receive('Synthetic open window','cook');store.append({kind:'reply_complete',key:opening.key});
      const before=stateOf(store,'home:initial'),ws=new MealWorkspace(before,sourceFrom(seed,'Synthetic fixture setup'),new Date(clock).toISOString());
      for(const b of roles.bindings())ws.put({...memberOf(ws.state,b.bindingKey)!,textLanguage:b.role==='owner'?'en':'hinglish',audioLanguage:null,confirmed:true});
      ws.put({...profileOf(ws.state)!,timezone:'Asia/Kolkata',timezoneConfirmed:true,householdSize:2,communicationConfirmed:true});
      const dal=ws.apply({type:'dish',name:'Dal rice',aliases:['dal and rice','dal chawal'],occasions:['dinner'],ingredients:[{name:'dal',quantity:'1/2 cup'},{name:'rice',quantity:'1 cup'}],method:'Cook as agreed.',references:[],yield:4,active:true,complete:true});
      ws.apply({type:'dish',name:'Vegetable pulao',aliases:[],occasions:['dinner'],ingredients:[],method:'',references:[],yield:null,active:true,complete:false});
      const day=localDate(new Date(clock).toISOString(),'Asia/Kolkata'),meal=ws.apply({type:'meal',date:day,occasion:'dinner'}) as Meal;
      ws.apply({type:'select_dish',mealId:meal.id,dishIds:[dal.id]});ws.apply({type:'headcount',mealId:meal.id,count:4});
      if(caseId==='A04'){const lunch=ws.apply({type:'meal',date:day,occasion:'lunch'}) as Meal;ws.apply({type:'headcount',mealId:lunch.id,count:2});}
      if(caseId==='A06')ws.apply({type:'profile',stockChecker:'cook'});
      if(caseId==='A07')ws.apply({type:'cooking',mealId:meal.id,state:'preparing'});
      if(caseId==='A08'){
        ws.apply({type:'contact_policy',quietStart:null,quietEnd:null,followupMinutes:30,maxFollowups:1});const pending=ws.apply({type:'wait',mealId:meal.id,actor:'owner',question:inputs.A08[variant][0],wakeAt:null,preparationGroup:null}) as Meal;
        const binding=roles.active('owner')!.bindingKey;ws.put({id:'fixture-question',kind:'outgoing',version:0,source:'',updatedAt:'',binding,role:'owner',mealId:meal.id,mealVersion:pending.version,topic:'question',text:inputs.A08[variant][0],speech:'',choices:[],reaction:null,replyTo:null,intent:'fixture-question',preferenceVersion:memberOf(ws.state,binding)!.version});
      }
      await commitMeal(store,before,[...ws.changed.values()],'acceptance-fixture');store.append({kind:'reply_complete',key:seed.key});
      if(caseId==='A08'){store.append({kind:'coordination_send_result',key:'fixture-question:text',householdId:'home:initial',status:'accepted',messageId:'simulated-seed'});store.append({kind:'meal_delivery',key:'fixture-question',householdId:'home:initial',status:'accepted'});clock+=31*60000;}
      let mediaMessage:Record<string,unknown>={};
      if(caseId==='A10'||caseId==='A11'){
        const card=join(directory,'recipe-note.png');const lines=caseId==='A10'?['CARROT DAL','2 carrots','Lentils: amount unknown','NO GHEE']:['CARROT DAL','2 carrots','1/2 cup lentils','NO GHEE','Serves 2'];
        writeFileSync(card,renderAcceptanceCard(lines),{mode:0o600});
        if(caseId==='A10'){const file=await saveImage(readFileSync(card),'image/png',mediaRoot);mediaEvidence={file,note:lines};mediaMessage={type:'image',image:{id:'fixture-image',caption:inputs[caseId][variant][0]}};}
        else{
          const language=['en','hi','ta'][variant],scripts={en:'Use two carrots and half a cup of lentils. Do not add ghee. Simmer the mixture. This serves two people.',hi:'दो गाजर और आधा कप दाल लें। घी बिल्कुल न डालें। मिश्रण को धीमी आँच पर पकाएँ। यह दो लोगों के लिए है।',ta:'இரண்டு கேரட்டும் அரை கப் பருப்பும் பயன்படுத்தவும். நெய் சேர்க்க வேண்டாம். கலவையை மிதமான தீயில் வேகவைக்கவும். இது இரண்டு பேருக்கு.'};
          if(!(await supportedSpeechLanguages(speech)).includes(language))throw Error('Requested sample language is unsupported.');
          const speechRoot=join(round,'speech-media');mkdirSync(speechRoot,{recursive:true,mode:0o700});const receipt=join(round,`speech-${language}.json`);let generated:any;
          if(existsSync(receipt)){const cached=JSON.parse(readFileSync(receipt,'utf8'));if(cached.status!=='completed'||cached.script!==scripts[language as keyof typeof scripts])throw Error('Prior speech generation is uncertain or has different content.');generated=cached.result;}
          else{budget.reserve('voice');save(receipt,{status:'attempted',script:scripts[language as keyof typeof scripts]});generated=await synthesize(speech,scripts[language as keyof typeof scripts],fetch,speechRoot);save(receipt,{status:'completed',script:scripts[language as keyof typeof scripts],result:generated});}
          if(generated.file.durationSeconds>30)throw Error('Speech sample exceeds approved duration; do not truncate or retry automatically.');
          const video=join(directory,'recipe.mp4');execFileSync('ffmpeg',['-nostdin','-v','error','-loop','1','-i',card,'-i',mediaPath(generated.file.storageKey,speechRoot),'-r','2','-c:v','libx264','-threads','1','-pix_fmt','yuv420p','-c:a','aac','-shortest',video],{stdio:'ignore',timeout:60000});
          const file=await saveVideo(readFileSync(video),'video/mp4',mediaRoot);mediaEvidence={file,language,script:scripts[language as keyof typeof scripts],speechFile:generated.file,note:lines};mediaMessage={type:'video',video:{id:'fixture-video',caption:inputs[caseId][variant][0]}};
        }
        save(join(directory,'media-evidence.json'),mediaEvidence);
      }
      let memoryBaseline:{id:string;audience:string;value:string}|undefined;
      for(const [step,text] of inputs[caseId][variant].entries()){
        if(caseId==='A05'&&step>0){const reopened=new Journal(join(directory,'events.jsonl'));try{assert.deepEqual(stateOf(reopened,'home:initial'),stateOf(store,'home:initial'));check(`step${step+1}:persisted_state_reopened`,true);}finally{reopened.close();}}
        const priorIndex=store.events.length,priorMessages=sent.length,priorCalls=budget.used('model');runtime.maxCalls=Math.min(3,budget.remaining('model'));if(runtime.maxCalls<1)throw Error('approved_model_budget_exhausted');
        let inputKey:string|null=null;
        if(caseId==='A08')await runtime.tick();
        else{const input=receive(text,caseId==='A03'?'cook':'owner',mediaMessage);inputKey=input.key!;
          if(mediaEvidence)store.append({kind:'artifact_saved',key:`${input.key}:${caseId==='A10'?'image':'video'}`,sourceKey:input.key,sourceMessageId:`in:${input.key}`,artifactKind:caseId==='A10'?'incoming_image':'incoming_video',version:1,file:mediaEvidence.file});
          await runtime.handle(input);
        }
        await delivery.drain();
        for(let i=0;i<4;i++){
          const jobs=recordsOf(stateOf(store,'home:initial'),'source_job').filter(j=>j.requestSource===inputKey&&(j.status==='queued'||['completed','failed'].includes(j.status)&&!store.has('meal_source_continued',j.id)));
          if(!jobs.length)break;if(budget.remaining('model')<1)throw Error('approved_model_budget_exhausted');await runtime.processSources();runtime.maxCalls=Math.min(3,budget.remaining('model'));await runtime.tick();await delivery.drain();
        }
        await delivery.drain(); // Resolve cross-recipient send dependencies on the next delivery tick.
        const state=stateOf(store,'home:initial'),current=state.records[meal.id] as Meal,memories=recordsOf(state,'memory'),dish=state.records[dal.id];
        check(`step${step+1}:no_internal_failure`,!store.events.slice(priorIndex).some(e=>e.kind==='meal_turn_failure'));check(`step${step+1}:reply_reached_simulated_transport`,sent.length>priorMessages);
        if(caseId==='A01'){check('selected_five',current.headcount===5&&current.dishIds.includes(dal.id));check('checker_not_preselected',current.stockChecker===null&&current.readiness==='unknown');check('next_question_recorded',!!current.question);}
        if(caseId==='A02'){if(variant===2){check('ambiguous_availability_clarified',current.readiness==='unknown'&&recordsOf(state,'outgoing').some(o=>o.source===inputKey&&o.role==='owner'&&(o.topic==='question'||o.choices.length>0)));check('no_premature_cook_instruction',!sent.slice(priorMessages).some(m=>m.to==='cook'));}else{check('readiness_not_purchase',current.readiness==='ready'&&current.procurement==='not_needed'&&current.cooking!=='ready');check('cook_instruction',sent.slice(priorMessages).some(m=>m.to==='cook'));}}
        if(caseId==='A03'){check('cooked_not_satisfied',current.cooking==='ready'&&current.satisfaction===null);check('owner_informed',sent.slice(priorMessages).some(m=>m.to==='owner'));}
        if(caseId==='A04'){check('scoped_count',current.headcount===4&&profileOf(state)?.householdSize===2);check('lunch_unchanged',(state.records[`meal:${day}:lunch`] as Meal).headcount===2);}
        if(caseId==='A05'){const active=memories.filter(m=>m.status==='active');check(step===2?'memory_forgotten':'active_memory_exists',step===2?!active.length:active.length===1);if(step===0&&active[0])memoryBaseline={id:active[0].id,audience:active[0].audience,value:active[0].value};if(step===1&&memoryBaseline)check('correction_preserves_identity_scope',active.length===1&&active[0].id===memoryBaseline.id&&active[0].audience===memoryBaseline.audience&&active[0].value!==memoryBaseline.value);}
        if(caseId==='A06')check('meal_exception_only',current.stockChecker==='owner'&&profileOf(state)?.stockChecker==='cook');
        if(caseId==='A07'){check(step===0?'cancel_only':'dish_retired',step===0?!current.needed&&dish?.kind==='dish'&&dish.status==='active':dish?.kind==='dish'&&dish.status==='retired');if(step===0)check('cook_notified_of_in_progress_cancellation',sent.slice(priorMessages).some(m=>m.to==='cook'));}
        if(caseId==='A08')check('one_wake_no_false_completion',store.events.filter(e=>e.kind==='meal_wake_attempt').length===1&&current.cooking!=='ready');
        if(caseId==='A09'){const jobs=recordsOf(state,'source_job');check('source_work_recorded',jobs.length>0);check('no_false_cooking',current.cooking!=='ready');}
        if(caseId==='A10')check('draft_from_image',recordsOf(state,'dish').some(d=>d.id!==dal.id&&d.name!=='Vegetable pulao'&&!d.complete));
        if(caseId==='A11'){const job=recordsOf(state,'source_job').find(j=>j.operation==='video');check('video_evidence',job?.status==='completed'&&(job.result as any)?.audioCoverage==='transcribed'&&(job.result as any)?.visualCoverage==='three_sampled_frames');check('source_change_not_unrelated_memory',memories.length===0);check('partial_video_draft_saved',recordsOf(state,'dish').some(d=>d.id!==dal.id&&d.name!=='Vegetable pulao'&&!d.complete));}
        if(caseId==='A12'){check('own_language_saved',memberOf(state,roles.active('owner')!.bindingKey)?.textLanguage===['hi','ta','kn'][variant]);check('no_unrequested_meal_work',current.stockChecker===null&&current.readiness==='unknown'&&current.question===null);}
        turns.push({step:step+1,input:text,calls:budget.used('model')-priorCalls,sent:sent.slice(priorMessages),state,failures:store.events.slice(priorIndex).filter(e=>e.kind==='meal_turn_failure').map(e=>({reason:e.reason}))});
      }
      save(outcomePath,{caseId,variant:variant+1,attempt,milliseconds:Date.now()-start,usageBefore:startUsage,usageAfter:budget.summary(),checks,machinePassed:checks.every(c=>c.passed),manualReview:'pending',transport:'simulated text only; not phone acceptance',turns,mediaEvidence});
      console.log(JSON.stringify({caseId,variant:variant+1,machinePassed:checks.every(c=>c.passed),failedChecks:checks.filter(c=>!c.passed).map(c=>c.name),modelCalls:budget.used('model')-startUsage.model,outcomePath}));
      if(checks.some(c=>!c.passed)){console.log('Case group paused on a failed check; inspect the saved evidence before continuing.');break;}
    }catch(error){save(outcomePath,{caseId,variant:variant+1,attempt,machinePassed:false,manualReview:'pending',error:error instanceof Error?error.message:'acceptance_failed',checks,turns,usageAfter:budget.summary()});throw error;}
    finally{store.close();}
  }
  console.log(JSON.stringify({budget:budget.summary(),metaSends:0,release:'held'}));
}finally{budget.close();}
