import {fingerprint,hasRecipeMethod,recipeState} from './meal-domain.ts';
import type {Meal,MealFlowControl,MealSession,MealState,Observation,Source,TextLanguage} from './meal-domain.ts';

export const flowSteps=['menu','ingredients','availability','procurement','recipe'] as const;
export const resumeConditions=['owner_request','step_complete','order_reported','stock_checked','ingredients_available'] as const;
export const flowHeld=(task:MealSession)=>!!task.flowControls?.length;

export function validFlowControls(task:MealSession):boolean{
  const controls=task?.flowControls;if(controls===undefined)return true;
  return Array.isArray(controls)&&controls.length<=flowSteps.length&&new Set(controls.map(c=>c?.step)).size===controls.length&&controls.every(c=>
    c&&flowSteps.includes(c.step)&&['pause','revisit'].includes(c.mode)&&resumeConditions.includes(c.resumeWhen)&&typeof c.note==='string'&&c.note.length<=240&&
    typeof c.source==='string'&&Array.isArray(task.sources)&&task.sources.includes(c.source)&&c.binding===task.ownerBinding);
}

// A control changes only this task's conversation. It never edits ingredients,
// recipes, purchasing facts or permission to contact another participant.
export function applyFlowControl(task:MealSession,op:Observation,source:Source){
  if(source.role!=='owner'||source.binding!==task.ownerBinding||op.evidence!==source.key)throw Error('owner_flow_control_required');
  if(!flowSteps.includes(op.step as any)||!['pause','revisit','resume'].includes(String(op.action))||typeof op.note!=='string'||op.note.length>240)throw Error('invalid_flow_control');
  if(op.action==='resume'&&op.resumeWhen!==null||op.action!=='resume'&&!resumeConditions.includes(op.resumeWhen as any))throw Error('invalid_flow_control');
  const before=task.flowControls||[],others=before.filter(c=>c.step!==op.step);
  const after=op.action==='resume'?others:[...others,{step:op.step,mode:op.action,resumeWhen:op.resumeWhen,note:op.note,source:source.key,binding:source.binding} as MealFlowControl];
  if(fingerprint(before)===fingerprint(after))return false;
  task.flowControls=after;return true;
}

// Only independently accepted observations from the current input are passed
// here. Existing state alone cannot satisfy a newly requested pause.
export function resolveFlowControls(state:MealState,task:MealSession,currentFacts:Observation[],source:Source){
  if(!flowHeld(task))return false;
  const meals=task.mealIds.flatMap(id=>state.records[id]?.kind==='meal'?[state.records[id] as Meal]:[]);
  const relevant=(op:Observation)=>!op.mealId||meals.some(m=>op.mealId===m.id||op.mealId===`meal:${m.date}:${m.occasion}`);
  const facts=currentFacts.filter(relevant),has=(type:string,predicate:(op:Observation)=>boolean=()=>true)=>facts.some(op=>op.type===type&&predicate(op));
  const stockChecked=meals.length>0&&meals.every(m=>['ready','missing'].includes(m.readiness));
  const stockAvailable=meals.length>0&&meals.every(m=>m.readiness==='ready');
  const newStock=has('readiness',op=>['ready','missing'].includes(String(op.state)));
  const newOrder=source.role==='owner'&&has('procurement',op=>['ordered','arrived'].includes(String(op.state)))&&meals.every(m=>['ordered','arrived','not_needed'].includes(m.procurement));
  const completeStep=(step:MealFlowControl['step'])=>{
    if(step==='menu')return source.role==='owner'&&has('set_menu')&&recipeState(state,task).menu;
    if(step==='ingredients')return recipeState(state,task).ingredients&&(has('confirm_ingredients')||has('ingredient_list',op=>op.complete===true)||has('requirements')||meals.some(m=>m.ingredientConfirmationSource===source.key));
    if(step==='availability')return newStock&&stockChecked;
    if(step==='procurement')return newOrder;
    return recipeState(state,task).method&&(has('recipe_choice',op=>op.choice==='stored')||has('dish',op=>op.active===true&&hasRecipeMethod(op as any)));
  };
  const before=task.flowControls!;
  const cooked=source.role==='cook'&&has('cooking',op=>op.state==='ready')&&meals.length>0&&meals.every(m=>m.cooking==='ready');
  task.flowControls=cooked?[]:before.filter(control=>{
    if(control.resumeWhen==='owner_request'||control.mode==='pause'&&control.source===source.key)return true;
    const resolved=control.resumeWhen==='step_complete'?completeStep(control.step):control.resumeWhen==='order_reported'?newOrder:
      control.resumeWhen==='stock_checked'?newStock&&stockChecked:newStock&&stockAvailable;
    return !resolved;
  });
  return before.length!==task.flowControls.length;
}

// Used only when no independently usable current-speaker response exists. A
// normal model/reviewer acknowledgement is preserved instead of replaced here.
export function flowFallback(task:MealSession,language:TextLanguage,role:Source['role']='owner'){
  const control=task.flowControls?.at(-1);if(!control)return;
  if(role==='cook')return {en:'The owner is still reviewing this meal. Please wait for the final instructions.',hinglish:'Owner abhi meal plan dekh rahe hain. Final instructions ka intezaar kijiye.',hi:'ओनर अभी भोजन योजना देख रहे हैं। अंतिम निर्देशों का इंतज़ार करें।',kn:'ಮಾಲೀಕರು ಇನ್ನೂ ಊಟದ ಯೋಜನೆಯನ್ನು ಪರಿಶೀಲಿಸುತ್ತಿದ್ದಾರೆ. ಅಂತಿಮ ಸೂಚನೆಗಳಿಗಾಗಿ ಕಾಯಿರಿ.',ta:'உரிமையாளர் உணவுத் திட்டத்தை இன்னும் பரிசீலிக்கிறார். இறுதி அறிவுறுத்தல்களுக்காகக் காத்திருக்கவும்.'}[language];
  const copy={
    en:{topics:['menu','ingredients','ingredient availability','purchases','recipe'],revisit:'What would you like to change about the {step}?',owner:'Okay—we can return to the {step} when you’re ready.',order:'Okay—arrange the order first. We can return to the {step} after you confirm it is ordered.',stock:'Okay—check the stock first. We can return to the {step} after your update.',available:'Okay—we can return to the {step} when the ingredients are available.'},
    hinglish:{topics:['menu','ingredients','ingredients ki availability','kharidari','recipe'],revisit:'{step} mein kya badalna chahenge?',owner:'Theek hai—jab aap taiyar hon, {step} par wapas aa sakte hain.',order:'Theek hai—pehle order arrange kar lijiye. Order confirm karne ke baad {step} par wapas aayenge.',stock:'Theek hai—pehle stock check kar lijiye. Aapke update ke baad {step} par wapas aayenge.',available:'Theek hai—ingredients available hone par {step} par wapas aayenge.'},
    hi:{topics:['मेन्यू','सामग्री','सामग्री की उपलब्धता','खरीदारी','रेसिपी'],revisit:'{step} में क्या बदलना चाहेंगे?',owner:'ठीक है—आप तैयार हों तो {step} पर वापस आ सकते हैं।',order:'ठीक है—पहले ऑर्डर कर लीजिए। ऑर्डर की पुष्टि के बाद {step} पर वापस आएँगे।',stock:'ठीक है—पहले स्टॉक जाँच लीजिए। आपके अपडेट के बाद {step} पर वापस आएँगे।',available:'ठीक है—सामग्री उपलब्ध होने पर {step} पर वापस आएँगे।'},
    kn:{topics:['ಮೆನು','ಪದಾರ್ಥಗಳು','ಪದಾರ್ಥಗಳ ಲಭ್ಯತೆ','ಖರೀದಿ','ಪಾಕವಿಧಾನ'],revisit:'{step} ಬಗ್ಗೆ ಏನು ಬದಲಿಸಬೇಕೆಂದು ಬಯಸುತ್ತೀರಿ?',owner:'ಸರಿ—ನೀವು ಸಿದ್ಧರಾದಾಗ {step} ಬಗ್ಗೆ ಮತ್ತೆ ಮಾತನಾಡಬಹುದು.',order:'ಸರಿ—ಮೊದಲು ಆರ್ಡರ್ ಮಾಡಿ. ಆರ್ಡರ್ ಮಾಡಿದುದನ್ನು ಖಚಿತಪಡಿಸಿದ ನಂತರ {step} ಬಗ್ಗೆ ಮುಂದುವರಿಯೋಣ.',stock:'ಸರಿ—ಮೊದಲು ದಾಸ್ತಾನು ಪರಿಶೀಲಿಸಿ. ನಿಮ್ಮ ಮಾಹಿತಿಯ ನಂತರ {step} ಬಗ್ಗೆ ಮುಂದುವರಿಯೋಣ.',available:'ಸರಿ—ಪದಾರ್ಥಗಳು ಲಭ್ಯವಾದಾಗ {step} ಬಗ್ಗೆ ಮುಂದುವರಿಯೋಣ.'},
    ta:{topics:['உணவுப் பட்டியல்','பொருட்கள்','பொருட்களின் இருப்பு','வாங்குதல்','செய்முறை'],revisit:'{step} பற்றி என்ன மாற்ற விரும்புகிறீர்கள்?',owner:'சரி—நீங்கள் தயாரானதும் {step} பற்றி மீண்டும் பேசலாம்.',order:'சரி—முதலில் ஆர்டர் செய்யுங்கள். ஆர்டர் செய்ததை உறுதிப்படுத்திய பிறகு {step} பற்றி தொடரலாம்.',stock:'சரி—முதலில் இருப்பைச் சரிபாருங்கள். உங்கள் தகவலுக்குப் பிறகு {step} பற்றி தொடரலாம்.',available:'சரி—பொருட்கள் கிடைத்ததும் {step} பற்றி தொடரலாம்.'},
  }[language];
  const template=control.mode==='revisit'?copy.revisit:control.resumeWhen==='order_reported'?copy.order:control.resumeWhen==='stock_checked'?copy.stock:control.resumeWhen==='ingredients_available'?copy.available:copy.owner;
  return template.replace('{step}',copy.topics[flowSteps.indexOf(control.step)]);
}
