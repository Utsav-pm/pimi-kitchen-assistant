// Owner-led recipe flow (owner direction, 12 November 2026). After the menu is
// saved, Pimi itself drives every step with buttons; no model interprets these
// turns. Three recipe sources:
//   Ask cook        → Approve & send → cook makes it with their own recipe.
//   I'll provide it → steps (one message) → ingredients (one message) → availability.
//   Recipe library  → pick (if several) → steps shown → ingredients → availability.
// Availability: All available → Approve & send; Something missing → hold until
// All available. The cook receives only the recipe steps, never the ingredients.
import type {Meal,MealSession,MealState,RecipeFlow,TextLanguage} from './meal-domain.ts';
import {findLibraryRecipes,libraryMethod,libraryRecipeByUrl} from './recipe-library.ts';
import type {LibraryRecipe} from './recipe-library.ts';

export const recipeFlowSteps=['recipe_source','cook_confirm','owner_steps','confirm_steps','owner_ingredients','confirm_ingredients','library_pick','availability','held','send_confirm','complete'] as const;
export type RecipeFlowStep=typeof recipeFlowSteps[number];
export const stepsLimit=1500,ingredientsLimit=800;

export const emptyRecipeFlow=():RecipeFlow=>({source:null,steps:null,ingredients:null,options:[],recipe:null,stock:null,sentAt:null,notFound:false,draft:null,cookMessageId:null});

export function recipeFlowStep(flow:RecipeFlow|undefined):RecipeFlowStep{
  if(!flow?.source)return 'recipe_source';
  if(flow.sentAt)return 'complete';
  if(flow.source==='cook')return 'cook_confirm';
  if(flow.source==='owner'&&!flow.steps)return flow.draft?'confirm_steps':'owner_steps';
  if(flow.source==='owner'&&!flow.ingredients)return flow.draft?'confirm_ingredients':'owner_ingredients';
  if(flow.source==='library'&&!flow.steps)return 'library_pick';
  return flow.stock==='ready'?'send_confirm':flow.stock==='missing'?'held':'availability';
}

type Copy={and:string;when:(occasion:string,date:string)=>string;source:(d:string)=>string;notFound:(d:string)=>string;cookLabel:string;ownerLabel:string;libraryLabel:string;send:string;
  cookConfirm:(d:string,w:string)=>string;ownerSteps:(d:string)=>string;ownerIngredients:string;libraryPick:(d:string)=>string;libraryRecipe:(name:string,steps:string)=>string;
  availability:(d:string,list:string)=>string;ready:string;missing:string;held:string;sendConfirm:(d:string)=>string;doneCook:(d:string,w:string)=>string;doneSteps:(d:string,w:string)=>string;
  tap:string;stale:string;tooLong:(limit:string)=>string;cookOwn:(d:string,w:string)=>string;cookSteps:(d:string,w:string,steps:string)=>string;occasions:Record<string,string>;locale:string;
  confirmSteps:string;confirmIngredients:string;useLabel:string;notLabel:string;noCook:string};

const copy:Record<TextLanguage,Copy>={
  en:{confirmSteps:'Use this as the recipe steps?',confirmIngredients:'Use this as the ingredient list?',useLabel:'Use these',notLabel:'Not the recipe',noCook:'No cook is connected yet, so I can’t send this. Once the cook is connected, tap Approve & send again.',and:' and ',when:(o,d)=>`${o} on ${d}`,locale:'en-GB',occasions:{},
    source:d=>`Who will provide the recipe for ${d}?`,notFound:d=>`I couldn't find ${d} in the recipe library. `,cookLabel:'Ask cook',ownerLabel:'I’ll provide it',libraryLabel:'Recipe library',send:'Approve & send',
    cookConfirm:(d,w)=>`The cook will make ${d} for ${w} using their own recipe. Shall I send this to the cook?`,
    ownerSteps:d=>`Please send the recipe steps for ${d} in one message.`,ownerIngredients:'Got the steps. Now please send the ingredient list in one message.',
    libraryPick:d=>`I found these recipes for ${d} in the recipe library. Which one should we use?`,libraryRecipe:(n,s)=>`📖 Recipe for ${n} (recipe library):\n\n${s}`,
    availability:(d,l)=>`Ingredients for ${d}:\n${l}\n\nAre all of these available?`,ready:'All available',missing:'Something missing',
    held:'Okay, I’ll hold here. Let me know once everything is available.',sendConfirm:d=>`Everything is available. Can I send the recipe steps for ${d} to the cook?`,
    doneCook:(d,w)=>`Done ✅ The cook has been notified to make ${d} for ${w} using their own recipe.`,doneSteps:(d,w)=>`Done ✅ The cook has been sent the recipe steps for ${d} for ${w}.`,
    tap:'Please choose one of the options below.',stale:'That option is no longer current.',tooLong:l=>`That's too long to send in one message. Please send a shorter version (under ${l} characters).`,
    cookOwn:(d,w)=>`Please make ${d} for ${w} using your own recipe.`,cookSteps:(d,w,s)=>`Please make ${d} for ${w} using these steps:\n\n${s}`},
  hinglish:{confirmSteps:'Kya ise recipe ke steps maan loon?',confirmIngredients:'Kya ise ingredients ki list maan loon?',useLabel:'Haan, yahi',notLabel:'Recipe nahi hai',noCook:'Abhi koi cook connected nahi hai, isliye main yeh nahi bhej sakti. Cook connect hone ke baad Approve & send dobara dabaiye.',and:' aur ',when:(o,d)=>`${d} ke ${o}`,locale:'en-GB',occasions:{},
    source:d=>`${d} ki recipe kaun dega?`,notFound:d=>`${d} recipe library mein nahi mili. `,cookLabel:'Cook se poochho',ownerLabel:'Meri recipe',libraryLabel:'Recipe library',send:'Approve & send',
    cookConfirm:(d,w)=>`Cook ${w} ke liye ${d} apni recipe se banayenge. Kya main cook ko bhej doon?`,
    ownerSteps:d=>`${d} ki recipe ke steps ek hi message mein bhej dijiye.`,ownerIngredients:'Steps mil gaye. Ab ingredients ki list ek message mein bhej dijiye.',
    libraryPick:d=>`Recipe library mein ${d} ki yeh recipes mili hain. Kaunsi use karein?`,libraryRecipe:(n,s)=>`📖 ${n} ki recipe (recipe library):\n\n${s}`,
    availability:(d,l)=>`${d} ke ingredients:\n${l}\n\nKya yeh sab available hain?`,ready:'Sab available hai',missing:'Kuch missing hai',
    held:'Theek hai, main yahin rukti hoon. Sab available ho jaaye toh bata dijiye.',sendConfirm:d=>`Sab available hai. Kya main ${d} ki recipe ke steps cook ko bhej doon?`,
    doneCook:(d,w)=>`Ho gaya ✅ Cook ko bata diya hai ki ${w} ke liye ${d} apni recipe se banayein.`,doneSteps:(d,w)=>`Ho gaya ✅ Cook ko ${w} ke liye ${d} ki recipe ke steps bhej diye hain.`,
    tap:'Neeche diye options mein se ek chuniye.',stale:'Yeh option ab current nahi hai.',tooLong:l=>`Yeh ek message ke liye bahut lamba hai. Chhota version bhejiye (${l} characters se kam).`,
    cookOwn:(d,w)=>`${w} ke liye ${d} apni recipe se banaiye.`,cookSteps:(d,w,s)=>`${w} ke liye ${d} in steps se banaiye:\n\n${s}`},
  hi:{confirmSteps:'क्या इसे रेसिपी के स्टेप्स मान लूँ?',confirmIngredients:'क्या इसे सामग्री की सूची मान लूँ?',useLabel:'हाँ, यही',notLabel:'यह रेसिपी नहीं',noCook:'अभी कोई कुक जुड़ा नहीं है, इसलिए मैं यह नहीं भेज सकती। कुक जुड़ने के बाद “मंज़ूर, भेजें” फिर से दबाइए।',and:' और ',when:(o,d)=>`${d} के ${o}`,locale:'hi-IN',occasions:{dinner:'रात के खाने',lunch:'दोपहर के खाने',breakfast:'नाश्ते'},
    source:d=>`${d} की रेसिपी कौन देगा?`,notFound:d=>`रेसिपी लाइब्रेरी में ${d} नहीं मिली। `,cookLabel:'कुक से पूछें',ownerLabel:'मेरी रेसिपी',libraryLabel:'रेसिपी लाइब्रेरी',send:'मंज़ूर, भेजें',
    cookConfirm:(d,w)=>`कुक ${w} के लिए ${d} अपनी रेसिपी से बनाएँगे। क्या मैं कुक को भेज दूँ?`,
    ownerSteps:d=>`कृपया ${d} की रेसिपी के स्टेप्स एक ही संदेश में भेजें।`,ownerIngredients:'स्टेप्स मिल गए। अब सामग्री की सूची एक संदेश में भेजें।',
    libraryPick:d=>`रेसिपी लाइब्रेरी में ${d} की ये रेसिपी मिलीं। कौन-सी इस्तेमाल करें?`,libraryRecipe:(n,s)=>`📖 ${n} की रेसिपी (रेसिपी लाइब्रेरी):\n\n${s}`,
    availability:(d,l)=>`${d} की सामग्री:\n${l}\n\nक्या ये सब उपलब्ध हैं?`,ready:'सब उपलब्ध है',missing:'कुछ कम है',
    held:'ठीक है, मैं यहीं रुकती हूँ। सब उपलब्ध हो जाए तो बताइए।',sendConfirm:d=>`सब उपलब्ध है। क्या मैं ${d} की रेसिपी के स्टेप्स कुक को भेज दूँ?`,
    doneCook:(d,w)=>`हो गया ✅ कुक को बता दिया है कि ${w} के लिए ${d} अपनी रेसिपी से बनाएँ।`,doneSteps:(d,w)=>`हो गया ✅ कुक को ${w} के लिए ${d} की रेसिपी के स्टेप्स भेज दिए हैं।`,
    tap:'कृपया नीचे दिए विकल्पों में से एक चुनें।',stale:'यह विकल्प अब मान्य नहीं है।',tooLong:l=>`यह एक संदेश के लिए बहुत लंबा है। कृपया छोटा संस्करण भेजें (${l} अक्षरों से कम)।`,
    cookOwn:(d,w)=>`${w} के लिए ${d} अपनी रेसिपी से बनाइए।`,cookSteps:(d,w,s)=>`${w} के लिए ${d} इन स्टेप्स से बनाइए:\n\n${s}`},
  kn:{confirmSteps:'ಇದನ್ನು ಪಾಕವಿಧಾನದ ಹಂತಗಳಾಗಿ ಬಳಸಲೇ?',confirmIngredients:'ಇದನ್ನು ಪದಾರ್ಥಗಳ ಪಟ್ಟಿಯಾಗಿ ಬಳಸಲೇ?',useLabel:'ಇದನ್ನೇ ಬಳಸಿ',notLabel:'ಇದು ಪಾಕವಿಧಾನವಲ್ಲ',noCook:'ಇನ್ನೂ ಯಾವುದೇ ಅಡುಗೆಯವರು ಸಂಪರ್ಕದಲ್ಲಿಲ್ಲ, ಹಾಗಾಗಿ ಇದನ್ನು ಕಳುಹಿಸಲು ಆಗುವುದಿಲ್ಲ. ಅಡುಗೆಯವರು ಸಂಪರ್ಕಗೊಂಡ ನಂತರ ಮತ್ತೆ “ಒಪ್ಪಿ ಕಳುಹಿಸಿ” ಒತ್ತಿರಿ.',and:' ಮತ್ತು ',when:(o,d)=>`${d} ${o}`,locale:'kn-IN',occasions:{dinner:'ರಾತ್ರಿ ಊಟ',lunch:'ಮಧ್ಯಾಹ್ನದ ಊಟ',breakfast:'ಬೆಳಗಿನ ಉಪಾಹಾರ'},
    source:d=>`${d} ಪಾಕವಿಧಾನವನ್ನು ಯಾರು ಕೊಡುತ್ತಾರೆ?`,notFound:d=>`ಪಾಕವಿಧಾನ ಸಂಗ್ರಹದಲ್ಲಿ ${d} ಸಿಗಲಿಲ್ಲ. `,cookLabel:'ಅಡುಗೆಯವರನ್ನು ಕೇಳಿ',ownerLabel:'ನಾನು ಕೊಡುತ್ತೇನೆ',libraryLabel:'ಪಾಕವಿಧಾನ ಸಂಗ್ರಹ',send:'ಒಪ್ಪಿ ಕಳುಹಿಸಿ',
    cookConfirm:(d,w)=>`ಅಡುಗೆಯವರು ${w}ಕ್ಕೆ ${d} ಅನ್ನು ತಮ್ಮದೇ ಪಾಕವಿಧಾನದಲ್ಲಿ ಮಾಡುತ್ತಾರೆ. ಅಡುಗೆಯವರಿಗೆ ಕಳುಹಿಸಲೇ?`,
    ownerSteps:d=>`ದಯವಿಟ್ಟು ${d} ಪಾಕವಿಧಾನದ ಹಂತಗಳನ್ನು ಒಂದೇ ಸಂದೇಶದಲ್ಲಿ ಕಳುಹಿಸಿ.`,ownerIngredients:'ಹಂತಗಳು ಸಿಕ್ಕಿವೆ. ಈಗ ಪದಾರ್ಥಗಳ ಪಟ್ಟಿಯನ್ನು ಒಂದೇ ಸಂದೇಶದಲ್ಲಿ ಕಳುಹಿಸಿ.',
    libraryPick:d=>`ಪಾಕವಿಧಾನ ಸಂಗ್ರಹದಲ್ಲಿ ${d} ಗೆ ಈ ಪಾಕವಿಧಾನಗಳು ಸಿಕ್ಕಿವೆ. ಯಾವುದನ್ನು ಬಳಸೋಣ?`,libraryRecipe:(n,s)=>`📖 ${n} ಪಾಕವಿಧಾನ (ಪಾಕವಿಧಾನ ಸಂಗ್ರಹ):\n\n${s}`,
    availability:(d,l)=>`${d} ಗೆ ಬೇಕಾದ ಪದಾರ್ಥಗಳು:\n${l}\n\nಇವೆಲ್ಲ ಲಭ್ಯವಿದೆಯೇ?`,ready:'ಎಲ್ಲಾ ಲಭ್ಯವಿದೆ',missing:'ಏನೋ ಕಡಿಮೆ ಇದೆ',
    held:'ಸರಿ, ನಾನು ಇಲ್ಲೇ ಕಾಯುತ್ತೇನೆ. ಎಲ್ಲವೂ ಲಭ್ಯವಾದಾಗ ತಿಳಿಸಿ.',sendConfirm:d=>`ಎಲ್ಲವೂ ಲಭ್ಯವಿದೆ. ${d} ಪಾಕವಿಧಾನದ ಹಂತಗಳನ್ನು ಅಡುಗೆಯವರಿಗೆ ಕಳುಹಿಸಲೇ?`,
    doneCook:(d,w)=>`ಆಯಿತು ✅ ${w}ಕ್ಕೆ ${d} ಅನ್ನು ತಮ್ಮದೇ ಪಾಕವಿಧಾನದಲ್ಲಿ ಮಾಡಲು ಅಡುಗೆಯವರಿಗೆ ತಿಳಿಸಲಾಗಿದೆ.`,doneSteps:(d,w)=>`ಆಯಿತು ✅ ${w}ಕ್ಕೆ ${d} ಪಾಕವಿಧಾನದ ಹಂತಗಳನ್ನು ಅಡುಗೆಯವರಿಗೆ ಕಳುಹಿಸಲಾಗಿದೆ.`,
    tap:'ದಯವಿಟ್ಟು ಕೆಳಗಿನ ಆಯ್ಕೆಗಳಲ್ಲಿ ಒಂದನ್ನು ಆರಿಸಿ.',stale:'ಈ ಆಯ್ಕೆ ಈಗ ಮಾನ್ಯವಿಲ್ಲ.',tooLong:l=>`ಇದು ಒಂದೇ ಸಂದೇಶಕ್ಕೆ ತುಂಬಾ ಉದ್ದವಾಗಿದೆ. ದಯವಿಟ್ಟು ಚಿಕ್ಕದಾಗಿ ಕಳುಹಿಸಿ (${l} ಅಕ್ಷರಗಳೊಳಗೆ).`,
    cookOwn:(d,w)=>`${w}ಕ್ಕೆ ${d} ಅನ್ನು ನಿಮ್ಮದೇ ಪಾಕವಿಧಾನದಲ್ಲಿ ಮಾಡಿ.`,cookSteps:(d,w,s)=>`${w}ಕ್ಕೆ ${d} ಅನ್ನು ಈ ಹಂತಗಳಂತೆ ಮಾಡಿ:\n\n${s}`},
  ta:{confirmSteps:'இதை செய்முறை படிகளாகப் பயன்படுத்தட்டுமா?',confirmIngredients:'இதை பொருட்கள் பட்டியலாகப் பயன்படுத்தட்டுமா?',useLabel:'இதையே பயன்படுத்து',notLabel:'இது செய்முறை அல்ல',noCook:'இன்னும் எந்த சமையல்காரரும் இணைக்கப்படவில்லை, அதனால் இதை அனுப்ப முடியாது. சமையல்காரர் இணைந்த பிறகு மீண்டும் “ஒப்புதல், அனுப்பு” அழுத்துங்கள்.',and:' மற்றும் ',when:(o,d)=>`${d} ${o}`,locale:'ta-IN',occasions:{dinner:'இரவு உணவு',lunch:'மதிய உணவு',breakfast:'காலை உணவு'},
    source:d=>`${d} செய்முறையை யார் தருவார்கள்?`,notFound:d=>`செய்முறை நூலகத்தில் ${d} கிடைக்கவில்லை. `,cookLabel:'சமையல்காரரிடம் கேள்',ownerLabel:'நான் தருகிறேன்',libraryLabel:'செய்முறை நூலகம்',send:'ஒப்புதல், அனுப்பு',
    cookConfirm:(d,w)=>`சமையல்காரர் ${w}க்கு ${d} தங்கள் சொந்த செய்முறையில் செய்வார். சமையல்காரருக்கு அனுப்பட்டுமா?`,
    ownerSteps:d=>`${d} செய்முறையின் படிகளை ஒரே செய்தியில் அனுப்புங்கள்.`,ownerIngredients:'படிகள் கிடைத்தன. இப்போது பொருட்களின் பட்டியலை ஒரே செய்தியில் அனுப்புங்கள்.',
    libraryPick:d=>`செய்முறை நூலகத்தில் ${d} க்கு இந்த செய்முறைகள் கிடைத்தன. எதைப் பயன்படுத்தலாம்?`,libraryRecipe:(n,s)=>`📖 ${n} செய்முறை (செய்முறை நூலகம்):\n\n${s}`,
    availability:(d,l)=>`${d} க்கான பொருட்கள்:\n${l}\n\nஇவை அனைத்தும் உள்ளனவா?`,ready:'அனைத்தும் உள்ளன',missing:'ஏதோ இல்லை',
    held:'சரி, இங்கே நிறுத்தி வைக்கிறேன். எல்லாம் கிடைத்ததும் சொல்லுங்கள்.',sendConfirm:d=>`எல்லாம் உள்ளன. ${d} செய்முறையின் படிகளை சமையல்காரருக்கு அனுப்பட்டுமா?`,
    doneCook:(d,w)=>`முடிந்தது ✅ ${w}க்கு ${d} தங்கள் சொந்த செய்முறையில் செய்ய சமையல்காரருக்குத் தெரிவிக்கப்பட்டது.`,doneSteps:(d,w)=>`முடிந்தது ✅ ${w}க்கு ${d} செய்முறையின் படிகள் சமையல்காரருக்கு அனுப்பப்பட்டன.`,
    tap:'கீழே உள்ள விருப்பங்களில் ஒன்றைத் தேர்ந்தெடுங்கள்.',stale:'இந்த விருப்பம் இப்போது செல்லாது.',tooLong:l=>`இது ஒரே செய்திக்கு மிக நீளமாக உள்ளது. சுருக்கமாக அனுப்புங்கள் (${l} எழுத்துகளுக்குள்).`,
    cookOwn:(d,w)=>`${w}க்கு ${d} உங்கள் சொந்த செய்முறையில் செய்யுங்கள்.`,cookSteps:(d,w,s)=>`${w}க்கு ${d} இந்த படிகளின்படி செய்யுங்கள்:\n\n${s}`},
};

const meals=(state:MealState,task:MealSession)=>task.mealIds.flatMap(id=>state.records[id]?.kind==='meal'?[state.records[id] as Meal]:[]);
export const flowDishNames=(state:MealState,task:MealSession)=>[...new Set(meals(state,task).flatMap(m=>m.dishIds))].flatMap(id=>{const d=state.records[id];return d?.kind==='dish'?[d.name]:[];});
const dishesText=(state:MealState,task:MealSession,language:TextLanguage)=>flowDishNames(state,task).join(copy[language].and);
function whenText(task:MealSession,language:TextLanguage){
  const c=copy[language],date=new Intl.DateTimeFormat(c.locale,{weekday:'short',day:'numeric',month:'short',timeZone:'UTC'}).format(new Date(task.date+'T12:00:00Z'));
  return c.when(c.occasions[task.occasion.toLowerCase()]||task.occasion,date);
}
const cut=(text:string,max:number)=>text.length<=max?text:text.slice(0,max-1).trimEnd()+'…';
export const libraryIngredients=(recipe:LibraryRecipe)=>recipe.ingredients.map(i=>`• ${i.item}${[i.quantity,i.unit].filter(Boolean).length?' — '+[i.quantity,i.unit].filter(Boolean).join(' '):''}`).join('\n');

export type FlowMessage={text:string;choices:{label:string;value:string}[];step:RecipeFlowStep|null};

// The question for the current step. A held flow repeats the hold with only "All available".
export function recipeFlowQuestion(state:MealState,task:MealSession,language:TextLanguage):FlowMessage{
  const c=copy[language],flow=task.recipeFlow,step=recipeFlowStep(flow),d=dishesText(state,task,language);
  if(step==='recipe_source')return {step,text:(flow?.notFound?c.notFound(d):'')+c.source(d),choices:[{label:c.cookLabel,value:'rflow:cook'},{label:c.ownerLabel,value:'rflow:owner'},{label:c.libraryLabel,value:'rflow:library'}]};
  if(step==='cook_confirm')return {step,text:c.cookConfirm(d,whenText(task,language)),choices:[{label:c.send,value:'rflow:send'}]};
  if(step==='owner_steps')return {step,text:c.ownerSteps(d),choices:[]};
  if(step==='owner_ingredients')return {step,text:c.ownerIngredients,choices:[]};
  if(step==='confirm_steps'||step==='confirm_ingredients'){
    // Typed text is used only after the owner confirms it; a WhatsApp button body holds 1024 characters.
    const label=step==='confirm_steps'?c.confirmSteps:c.confirmIngredients;
    return {step,text:`${label}\n\n${cut(flow!.draft!.text,Math.max(100,1000-label.length))}`,choices:[{label:c.useLabel,value:'rflow:use'},{label:c.notLabel,value:'rflow:not_recipe'}]};
  }
  if(step==='library_pick')return {step,text:c.libraryPick(d),choices:flow!.options.map((url,i)=>({label:cut(libraryRecipeByUrl(url)?.name||String(i+1),60),value:`rflow:pick:${i}`}))};
  if(step==='availability'){
    // WhatsApp button bodies are limited to 1024 characters.
    const room=1000-c.availability(d,'').length;
    return {step,text:c.availability(d,cut(flow!.ingredients||'',Math.max(100,room))),choices:[{label:c.ready,value:'rflow:ready'},{label:c.missing,value:'rflow:missing'}]};
  }
  if(step==='held')return {step,text:c.held,choices:[{label:c.ready,value:'rflow:ready'}]};
  if(step==='send_confirm')return {step,text:c.sendConfirm(d),choices:[{label:c.send,value:'rflow:send'}]};
  return {step:null,text:'',choices:[]};
}

export const recipeFlowStale=(language:TextLanguage)=>copy[language].stale;

// rehandle: the owner said a typed message was not the recipe, so it is handled as a normal message.
export type FlowOutcome={flow:RecipeFlow;owner:FlowMessage[];cook:string|null;rehandle?:{text:string;source:string}};

// Applies one owner input (a button value or typed text) to the flow. Unexpected
// input repeats the current question; nothing advances without the expected answer.
export function advanceRecipeFlow(state:MealState,task:MealSession,input:{value?:string;text?:string;source?:string;stale?:boolean},ownerLanguage:TextLanguage,cookLanguage:TextLanguage|null,now:string):FlowOutcome{
  const c=copy[ownerLanguage],flow:RecipeFlow={...emptyRecipeFlow(),...task.recipeFlow,options:[...task.recipeFlow?.options||[]]},step=recipeFlowStep(task.recipeFlow);
  const ask=(f:RecipeFlow,prefix='')=>{const q=recipeFlowQuestion(state,{...task,recipeFlow:f},ownerLanguage);return {...q,text:prefix?`${prefix}\n\n${q.text}`:q.text};};
  const repeat=(prefix:string):FlowOutcome=>({flow,owner:[ask(flow,step==='held'?'':prefix)],cook:null});
  const choose=(recipe:LibraryRecipe):FlowOutcome=>{
    const next={...emptyRecipeFlow(),source:'library' as const,recipe:cut(recipe.name,300),steps:cut(libraryMethod(recipe),stepsLimit),ingredients:cut(libraryIngredients(recipe),4000)};
    return {flow:next,owner:[{step:null,text:c.libraryRecipe(recipe.name,next.steps),choices:[]},ask(next)],cook:null};
  };
  if(input.stale)return repeat(c.stale);
  const value=input.value,text=input.text?.trim()||'';
  if(step==='recipe_source'&&value&&['rflow:cook','rflow:owner','rflow:library'].includes(value)){
    if(value!=='rflow:library'){const next={...emptyRecipeFlow(),source:value==='rflow:cook'?'cook' as const:'owner' as const};return {flow:next,owner:[ask(next)],cook:null};}
    const found=findLibraryRecipes(flowDishNames(state,task)).map(m=>m.recipe);
    if(!found.length){const next={...emptyRecipeFlow(),notFound:true};return {flow:next,owner:[ask(next)],cook:null};}
    if(found.length===1)return choose(found[0]);
    const next={...emptyRecipeFlow(),source:'library' as const,options:found.slice(0,3).map(r=>r.source.url)};return {flow:next,owner:[ask(next)],cook:null};
  }
  if(step==='library_pick'&&value?.startsWith('rflow:pick:')){
    const recipe=libraryRecipeByUrl(flow.options[Number(value.slice('rflow:pick:'.length))]||'');
    if(recipe)return choose(recipe);
  }
  if(step==='owner_steps'&&!value&&text&&input.source){
    if(text.length>stepsLimit)return {flow,owner:[{step,text:c.tooLong(stepsLimit.toLocaleString('en-IN')),choices:[]}],cook:null};
    const next={...flow,draft:{text,source:input.source}};return {flow:next,owner:[ask(next)],cook:null};
  }
  if(step==='owner_ingredients'&&!value&&text&&input.source){
    if(text.length>ingredientsLimit)return {flow,owner:[{step,text:c.tooLong(String(ingredientsLimit)),choices:[]}],cook:null};
    const next={...flow,draft:{text,source:input.source}};return {flow:next,owner:[ask(next)],cook:null};
  }
  if((step==='confirm_steps'||step==='confirm_ingredients')&&flow.draft&&value==='rflow:use'){
    const next={...flow,...step==='confirm_steps'?{steps:flow.draft.text}:{ingredients:flow.draft.text},draft:null};return {flow:next,owner:[ask(next)],cook:null};
  }
  if((step==='confirm_steps'||step==='confirm_ingredients')&&flow.draft&&value==='rflow:not_recipe'){
    // The question for the step is asked again after Pimi's normal reply to that message.
    return {flow:{...flow,draft:null},owner:[],cook:null,rehandle:flow.draft};
  }
  if(['cook_confirm','send_confirm'].includes(step)&&value==='rflow:send'&&!cookLanguage)return {flow,owner:[ask(flow,c.noCook)],cook:null};
  if(['availability','held'].includes(step)&&value==='rflow:ready'){const next={...flow,stock:'ready' as const};return {flow:next,owner:[ask(next)],cook:null};}
  if(step==='availability'&&value==='rflow:missing'){const next={...flow,stock:'missing' as const};return {flow:next,owner:[ask(next)],cook:null};}
  if(['cook_confirm','send_confirm'].includes(step)&&value==='rflow:send'&&cookLanguage){
    const k=copy[cookLanguage],d=dishesText(state,task,cookLanguage),w=whenText(task,cookLanguage),od=dishesText(state,task,ownerLanguage),ow=whenText(task,ownerLanguage);
    const next={...flow,sentAt:now};
    return step==='cook_confirm'
      ?{flow:next,owner:[{step:null,text:c.doneCook(od,ow),choices:[]}],cook:k.cookOwn(d,w)}
      :{flow:next,owner:[{step:null,text:c.doneSteps(od,ow),choices:[]}],cook:cut(k.cookSteps(d,w,flow.steps||''),1700)};
  }
  return repeat(['owner_steps','owner_ingredients'].includes(step)?'':c.tap);
}

export const recipeFlowCopy=(language:TextLanguage)=>copy[language];
