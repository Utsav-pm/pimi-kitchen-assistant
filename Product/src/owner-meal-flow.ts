import {chosenRecipe,fingerprint,hasRecipeMethod,recipeFingerprint,recipeState,recordsOf} from './meal-domain.ts';
import type {Dish,Ingredient,Meal,MealSession,MealState,MealWorkspace,RecipeChoice,Source,TextLanguage} from './meal-domain.ts';
import {flowHeld} from './meal-flow-control.ts';
import {recipeFlowQuestion,recipeFlowStep,recipeFlowSteps} from './recipe-flow.ts';

export const ownerSteps=['menu',...recipeFlowSteps] as const;
export type OwnerStep=typeof ownerSteps[number];
export type OwnerPrompt={step:OwnerStep;taskId:string;mealId:string|null;dishId:string|null;recipeIds:string[];recipeHashes:string[];basis:string};
export type OwnerGuidance=OwnerPrompt & {recipes:Dish[]};
const nameKey=(name:string)=>name.normalize('NFKC').replace(/\s+/g,' ').trim().toLowerCase();
const family=(dish:Dish)=>dish.variantOf||dish.id;
export const sameDish=(a:Dish,b:Dish)=>family(a)===family(b)||[a.name,...a.aliases].some(n=>[b.name,...b.aliases].some(v=>nameKey(n)===nameKey(v)));
export const taskMeals=(state:MealState,task:MealSession)=>task.mealIds.flatMap(id=>state.records[id]?.kind==='meal'?[state.records[id] as Meal]:[]);
export const taskDishes=(state:MealState,task:MealSession)=>[...new Set(taskMeals(state,task).flatMap(m=>m.dishIds))].flatMap(id=>state.records[id]?.kind==='dish'?[state.records[id] as Dish]:[]);
export const usableRecipe=(dish:Dish)=>dish.status==='active'&&dish.durable!==false&&hasRecipeMethod(dish);
export function savedRecipes(state:MealState,dish:Dish){
  return recordsOf(state,'dish').filter(d=>usableRecipe(d)&&sameDish(dish,d)).sort((a,b)=>(b.recipeNumber||1)-(a.recipeNumber||1)||a.id.localeCompare(b.id));
}
// PostgreSQL JSONB reorders object keys. Hash explicit recipe-flow fields rather
// than their serialized object order; option order and actual edits still matter.
function recipeFlowBasis(flow:MealSession['recipeFlow']){
  return flow?[flow.source,flow.steps,flow.ingredients,flow.options,flow.recipe,flow.stock,flow.sentAt,flow.notFound,
    flow.draft?[flow.draft.text,flow.draft.source]:null,flow.cookMessageId||null]:null;
}
export function flowBasis(state:MealState,task:MealSession){
  return fingerprint([task.id,task.date,task.status,taskMeals(state,task).map(m=>[m.id,m.dishIds,m.requirements,m.ingredientsComplete,m.readiness,m.shortages,m.headcount,m.cooking]),
    task.recipeChoices?.map(({source,binding,...c})=>c).sort((a,b)=>a.dishId.localeCompare(b.dishId)),taskDishes(state,task).map(d=>[d.id,recipeFingerprint(d),d.status]),recipeFlowBasis(task.recipeFlow)]);
}
export function handoffReady(state:MealState,task:MealSession,start=false){
  const facts=recipeState(state,task),meals=taskMeals(state,task);
  return !flowHeld(task)&&facts.menu&&facts.ingredients&&meals.every(m=>['ready','missing'].includes(m.readiness))&&facts.method&&(!start||meals.every(m=>m.readiness==='ready'));
}
export function recipeDeliveryBasis(state:MealState,task:MealSession){
  return fingerprint([task.id,task.date,taskMeals(state,task).map(m=>[m.id,m.headcount,m.requirements,m.dishIds]),taskDishes(state,task).map(d=>[d.id,recipeFingerprint(d)])]);
}
export function recipeHandoffText(state:MealState,task:MealSession,language:TextLanguage){
  const words={en:['Selected recipes','Ingredients','Method','Some ingredients are still missing; wait until they are available before cooking.'],hinglish:['Chuni hui recipes','Ingredients','Banane ka tareeka','Kuch ingredients abhi missing hain; sab available hone ke baad hi cooking shuru kijiye.'],hi:['चुनी हुई रेसिपी','सामग्री','बनाने का तरीका','कुछ सामग्री अभी कम है; सब उपलब्ध होने के बाद ही खाना बनाना शुरू करें।'],kn:['ಆಯ್ದ ಪಾಕವಿಧಾನಗಳು','ಪದಾರ್ಥಗಳು','ತಯಾರಿಸುವ ವಿಧಾನ','ಕೆಲವು ಪದಾರ್ಥಗಳು ಇನ್ನೂ ಬೇಕಾಗಿವೆ; ಎಲ್ಲವೂ ಲಭ್ಯವಾದ ನಂತರವೇ ಅಡುಗೆ ಪ್ರಾರಂಭಿಸಿ.'],ta:['தேர்ந்தெடுத்த செய்முறைகள்','பொருட்கள்','செய்முறை','சில பொருட்கள் இன்னும் இல்லை; அனைத்தும் கிடைத்த பின்னரே சமைக்கத் தொடங்குங்கள்.']}[language];
  const rows=[words[0]+': '+taskDishes(state,task).map(d=>d.name).join(', ')];
  for(const meal of taskMeals(state,task))rows.push(`${words[1]}: ${meal.requirements.map(i=>i.name+(i.quantity?' — '+i.quantity:'')).join(', ')}`);
  for(const dish of taskDishes(state,task))rows.push(`${dish.name} · ${words[2]}: ${dish.method}`);
  if(taskMeals(state,task).some(m=>m.readiness!=='ready'))rows.push(words[3]);
  return rows.join('\n');
}
export function recipeHandoffParts(state:MealState,task:MealSession,language:TextLanguage):string[]|undefined{
  let remaining=recipeHandoffText(state,task,language);const parts:string[]=[];
  while(remaining.length){
    if(parts.length===6)return;
    let end=Math.min(1700,remaining.length);
    if(end<remaining.length){const boundary=Math.max(remaining.lastIndexOf('\n',end),remaining.lastIndexOf(' ',end));if(boundary>850)end=boundary;if(/[\uD800-\uDBFF]/.test(remaining[end-1]))end--;}
    parts.push(remaining.slice(0,end).trim());remaining=remaining.slice(end).trimStart();
  }
  return parts;
}
export function shorterRecipeQuestion(language:TextLanguage){
  return {en:'The recipe is saved, but it is too long for this handoff. Could you share a shorter method or a recipe link?',hinglish:'Recipe save hai, lekin handoff ke liye bahut lambi hai. Kya aap chhota method ya recipe link bhej sakte hain?',hi:'रेसिपी सुरक्षित है, लेकिन भेजने के लिए बहुत लंबी है। क्या आप छोटा तरीका या रेसिपी का लिंक साझा कर सकते हैं?',kn:'ಪಾಕವಿಧಾನ ಉಳಿಸಲಾಗಿದೆ, ಆದರೆ ಕಳುಹಿಸಲು ತುಂಬಾ ಉದ್ದವಾಗಿದೆ. ಚಿಕ್ಕ ವಿಧಾನ ಅಥವಾ ಪಾಕವಿಧಾನದ ಲಿಂಕ್ ನೀಡುತ್ತೀರಾ?',ta:'செய்முறை சேமிக்கப்பட்டது, ஆனால் அனுப்புவதற்கு மிகவும் நீளமாக உள்ளது. சுருக்கமான முறை அல்லது செய்முறை இணைப்பைப் பகிர முடியுமா?'}[language];
}
export function cookRecipeQuestion(names:string[],language:TextLanguage){
  const name=names.join(', ');
  return {en:`Please share your recipe for ${name}, including the method and any ingredient changes.`,hinglish:`${name} ki recipe bata dijiye: banane ka tareeka aur ingredients mein koi badlav ho toh woh bhi.`,hi:`${name} की रेसिपी बताइए: बनाने का तरीका और सामग्री में कोई बदलाव हो तो वह भी।`,kn:`${name}ಗೆ ನಿಮ್ಮ ಪಾಕವಿಧಾನ ತಿಳಿಸಿ: ತಯಾರಿಸುವ ವಿಧಾನ ಮತ್ತು ಪದಾರ್ಥಗಳ ಬದಲಾವಣೆಗಳು ಇದ್ದರೆ ಅವುಗಳನ್ನೂ ತಿಳಿಸಿ.`,ta:`${name}க்கான உங்கள் செய்முறையைப் பகிருங்கள்: தயாரிக்கும் முறை மற்றும் பொருட்களில் மாற்றங்கள் இருந்தால் அவற்றையும் கூறுங்கள்.`}[language];
}
// Menu first; afterwards the owner-led recipe flow (recipe-flow.ts) drives every step.
export function ownerGuidance(state:MealState,task:MealSession):OwnerGuidance{
  const meals=taskMeals(state,task),basis=flowBasis(state,task);
  const step=(kind:OwnerStep,mealId:string|null=null):OwnerGuidance=>({step:kind,taskId:task.id,mealId,dishId:null,recipes:[],recipeIds:[],recipeHashes:[],basis});
  if(meals.length&&meals.every(m=>m.cooking==='ready'))return step('complete');
  if(!meals.length||meals.some(m=>!m.dishIds.length))return step('menu',meals.find(m=>!m.dishIds.length)?.id||null);
  return step(recipeFlowStep(task.recipeFlow),meals[0].id);
}

// Native controls describe the delivered question, not free-text keywords. Their
// basis binds the answer to exactly the menu/list/recipe the owner was shown.
const offeredRecipeHash=(dish:Dish)=>fingerprint([recipeFingerprint(dish),dish.status,dish.durable]);
export function promptCurrent(state:MealState,prompt:OwnerPrompt){
  const task=state.records[prompt.taskId];
  return task?.kind==='session'&&flowBasis(state,task)===prompt.basis&&Array.isArray(prompt.recipeHashes)&&prompt.recipeIds.length===prompt.recipeHashes.length&&prompt.recipeIds.every((id,i)=>{const dish=state.records[id];return dish?.kind==='dish'&&offeredRecipeHash(dish)===prompt.recipeHashes[i];});
}
export function promptObservation(state:MealState,original:OwnerPrompt,value:string,source:Source){
  // Buttons sent before the 12 November 2026 flow change may carry the older step names.
  const prompt=original as Omit<OwnerPrompt,'step'>&{step:string};
  const task=state.records[prompt.taskId];
  if(source.role!=='owner'||task?.kind!=='session'||task.ownerBinding!==source.binding||!promptCurrent(state,original))return;
  const evidence=source.key;
  if(prompt.step==='more_ingredients'&&value==='flow:ingredients_done')return {type:'confirm_ingredients',mealId:prompt.mealId,evidence};
  if(prompt.step==='availability'&&value==='flow:stock_ready')return {type:'readiness',mealId:prompt.mealId,state:'ready',shortages:[],evidence};
  if(prompt.step==='recipe_reuse'&&value.startsWith('flow:recipe:')){
    const index=Number(value.slice('flow:recipe:'.length)),recipeId=Number.isInteger(index)&&index>=0?prompt.recipeIds[index]:undefined;
    if(recipeId)return {type:'recipe_choice',dishId:prompt.dishId,choice:'stored',recipeId,evidence};
  }
  if(prompt.step==='recipe_reuse'&&value==='flow:recipe_new')return {type:'recipe_choice',dishId:prompt.dishId,choice:'new',recipeId:null,evidence};
  if(prompt.step==='recipe_source'&&['flow:recipe_owner','flow:recipe_cook'].includes(value))return {type:'recipe_choice',dishId:prompt.dishId,choice:value==='flow:recipe_owner'?'owner':'cook',recipeId:null,evidence};
}

export function selectRecipe(ws:MealWorkspace,task:MealSession,op:any,source:Source){
  if(source.role!=='owner'||source.binding!==task.ownerBinding)throw Error('owner_recipe_choice_required');
  const selected=taskDishes(ws.state,task).find(d=>d.id===op.dishId);if(!selected)throw Error('recipe_choice_outside_menu');
  if(!['stored','new','owner','cook','search'].includes(op.choice)||op.choice!=='stored'&&op.recipeId!==null)throw Error('invalid_recipe_choice');
  let dish=selected,recipeId:string|null=null,recipeHash:string|null=null;
  if(op.choice==='stored'){
    const candidate=ws.state.records[op.recipeId];
    if(candidate?.kind!=='dish'||candidate.status==='retired'||!hasRecipeMethod(candidate)||!sameDish(selected,candidate)||candidate.status==='draft'&&candidate.sessionId!==task.id||candidate.durable===false&&candidate.sessionId!==task.id)throw Error('saved_recipe_unavailable');
    dish=candidate.status==='draft'||candidate.durable===false?ws.put({...candidate,status:'active',durable:true}):candidate;
    recipeId=dish.id;recipeHash=recipeFingerprint(dish);
    for(const meal of taskMeals(ws.state,task))if(meal.dishIds.includes(selected.id)&&selected.id!==dish.id)ws.put({...meal,dishIds:meal.dishIds.map(id=>id===selected.id?dish.id:id)});
  }
  const choice:RecipeChoice={dishId:dish.id,mode:op.choice,recipeId,recipeHash,source:source.key,binding:source.binding};
  task.recipeChoices=[...(task.recipeChoices||[]).filter(c=>c.dishId!==selected.id&&c.dishId!==dish.id),choice];
  task.permissions=task.permissions.filter(p=>!['relay_recipe','start_cooking'].includes(p.action));
  if(op.choice==='stored')reconcileRecipeIngredients(ws,task);
}

export function appendRecipeVariant(ws:MealWorkspace,selected:Dish,op:any,source:Source,sessionId?:string,sourceDraft=false){
  const root=family(selected),id=`dish:${fingerprint([ws.state.home,root,source.key,op.ingredients,op.method,op.references,op.yield]).slice(0,24)}`;
  const existing=ws.state.records[id];
  let dish:Dish;
  if(existing?.kind==='dish')dish=existing;
  else{
    const number=Math.max(0,...recordsOf(ws.state,'dish').filter(d=>family(d)===root&&hasRecipeMethod(d)).map(d=>d.recipeNumber||1))+1;
    const author=ws.source.role;ws.source.role='owner';
    try{dish=ws.apply({...op,id,name:selected.name,aliases:[...new Set([...selected.aliases,...op.aliases||[]])],active:!sourceDraft}) as Dish;}finally{ws.source.role=author;}
    dish=ws.put({...dish,variantOf:root,recipeNumber:number,...sessionId?{sessionId}:{},durable:!sourceDraft});
  }
  return dish;
}
// Each genuinely supplied method is a new row. Never rewrite the old recipe,
// including a previous method from the same conversation or the same dish name.
export function saveRecipeVariant(ws:MealWorkspace,task:MealSession,op:any,source:Source,sourceDraft=false){
  const selected=taskDishes(ws.state,task).find(d=>d.id===op.id)||taskDishes(ws.state,task).find(d=>[d.name,...d.aliases].some(n=>nameKey(n)===nameKey(op.name)));
  if(!selected)throw Error('recipe_choice_outside_menu');
  const prior=task.recipeChoices?.find(c=>c.dishId===selected.id),grant=task.permissions.findLast(p=>['provide_recipe','cook_recipe'].includes(p.action));
  if(source.role==='cook'&&prior?.mode!=='cook'&&!grant)throw Error('cook_recipe_not_delegated');
  const dish=appendRecipeVariant(ws,selected,op,source,task.id,sourceDraft);
  if(sourceDraft)return dish;
  for(const meal of taskMeals(ws.state,task))if(meal.dishIds.includes(selected.id))ws.put({...meal,dishIds:meal.dishIds.map(old=>old===selected.id?dish.id:old)});
  const authority=source.role==='owner'?{source:source.key,binding:source.binding}:prior?.mode==='cook'?prior:{source:grant!.source,binding:task.ownerBinding};
  task.recipeChoices=[...(task.recipeChoices||[]).filter(c=>c.dishId!==selected.id&&c.dishId!==dish.id),{dishId:dish.id,mode:source.role==='owner'?'owner':'cook',recipeId:dish.id,recipeHash:recipeFingerprint(dish),source:authority.source,binding:authority.binding}];
  task.permissions=task.permissions.filter(p=>!['relay_recipe','start_cooking'].includes(p.action));
  reconcileRecipeIngredients(ws,task);return dish;
}

export function reconcileRecipeIngredients(ws:MealWorkspace,task:MealSession){
  for(const meal of taskMeals(ws.state,task)){
    const dishes=meal.dishIds.map(id=>ws.get(id,'dish')),chosen=dishes.filter(d=>chosenRecipe(task,d)&&d.ingredients.length);
    if(!chosen.length)continue;
    const grouped=new Map<string,{name:string;parts:{name:string;quantity:string}[]}>();
    for(const dish of chosen)for(const item of dish.ingredients){const key=nameKey(item.name),row=grouped.get(key)||{name:item.name,parts:[]};row.parts.push({name:dish.name,quantity:item.quantity});grouped.set(key,row);}
    const required:Ingredient[]=[...grouped.values()].map(row=>({name:row.name,quantity:row.parts.length===1?row.parts[0].quantity:row.parts.map(p=>`${p.name}: ${p.quantity||'not specified'}`).join('; ')}));
    const all=chosen.length===dishes.length,items=all?required:meal.requirements.map(i=>({...i}));
    if(!all)for(const item of required){const index=items.findIndex(i=>nameKey(i.name)===nameKey(item.name));if(index<0)items.push(item);else if(item.quantity)items[index]=item;}
    const normalized=(list:Ingredient[])=>list.map(i=>[nameKey(i.name),i.quantity.trim()]).sort((a,b)=>a[0].localeCompare(b[0]));
    if(fingerprint(normalized(items))!==fingerprint(normalized(meal.requirements))){
      const author=ws.source.role;ws.source.role='owner';try{ws.apply({type:'ingredient_list',mealId:meal.id,items,complete:false});}finally{ws.source.role=author;}
    }
  }
}

const menuQuestion:Record<TextLanguage,string>={en:'What would you like for this meal?',hinglish:'Is meal mein kya banana hai?',hi:'इस भोजन में क्या बनाना है?',kn:'ಈ ಊಟಕ್ಕೆ ಏನು ಮಾಡಬೇಕು?',ta:'இந்த உணவுக்கு என்ன சமைக்க வேண்டும்?'};
const completeText:Record<TextLanguage,string>={en:'The cook has been notified about this meal.',hinglish:'Cook ko is meal ke baare mein bata diya gaya hai.',hi:'कुक को इस भोजन के बारे में बता दिया गया है।',kn:'ಈ ಊಟದ ಬಗ್ಗೆ ಅಡುಗೆಯವರಿಗೆ ತಿಳಿಸಲಾಗಿದೆ.',ta:'இந்த உணவு பற்றி சமையல்காரருக்குத் தெரிவிக்கப்பட்டது.'};
export function ownerQuestion(state:MealState,g:OwnerGuidance,language:TextLanguage){
  const {recipes,...prompt}=g,task=state.records[g.taskId];
  if(g.step==='menu'||task?.kind!=='session')return {text:menuQuestion[language],choices:[] as {label:string;value:string}[],prompt};
  const q=recipeFlowQuestion(state,task,language);
  return {text:q.text||completeText[language],choices:q.choices,prompt};
}
