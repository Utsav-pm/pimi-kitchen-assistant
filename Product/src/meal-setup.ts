import {blankMember,blankProfile,profileOf,memberOf,recordsOf,textLanguages,newId,fingerprint} from './meal-domain.ts';
import type {MealState,MealWorkspace,Member,Outgoing,TextLanguage} from './meal-domain.ts';
import type {ParticipantRoles} from './participants.ts';

const labels:Record<TextLanguage,string>={en:'English',hinglish:'Hinglish (Roman)',hi:'हिन्दी',kn:'ಕನ್ನಡ',ta:'தமிழ்'};
const copy:Record<TextLanguage,{text:string;cookText:string;audio:string;cookAudio:string;none:string;done:string;stale:string}>={
  en:{text:'Which language would you prefer for text messages?',cookText:'Which text language would your cook prefer?',audio:'Would you also like audio? Choose a spoken language or text only.',cookAudio:'Would your cook like audio too? Choose a spoken language or text only.',none:'Text only',done:'Your communication preferences are saved. Tell me about the meals you would like help with.',stale:'That choice is no longer current. Please use the latest options.'},
  hinglish:{text:'Text messages kis language mein chahiye?',cookText:'Cook ko text messages kis language mein chahiye?',audio:'Audio bhi chahiye? Boli jaane wali language chuniye, ya sirf text.',cookAudio:'Cook ko audio bhi chahiye? Language chuniye, ya sirf text.',none:'Sirf text',done:'Communication preferences yaad rakh li hain. Ab bataiye, meals mein kya help chahiye?',stale:'Yeh purana option hai. Latest options mein se chuniye.'},
  hi:{text:'आप लिखित संदेश किस भाषा में चाहेंगे?',cookText:'आपकी रसोइया लिखित संदेश किस भाषा में चाहेंगी?',audio:'क्या आप ऑडियो भी चाहेंगे? उसकी भाषा चुनें या केवल लिखित संदेश रखें।',cookAudio:'क्या रसोइया को ऑडियो भी चाहिए? भाषा चुनें या केवल लिखित संदेश रखें।',none:'केवल लिखित संदेश',done:'आपकी भाषा की पसंद याद रख ली है। भोजन की व्यवस्था में क्या मदद चाहिए?',stale:'यह विकल्प पुराना हो गया है। कृपया नए विकल्पों से चुनें।'},
  kn:{text:'ನಿಮಗೆ ಪಠ್ಯ ಸಂದೇಶಗಳು ಯಾವ ಭಾಷೆಯಲ್ಲಿ ಬೇಕು?',cookText:'ಅಡುಗೆ ಮಾಡುವವರಿಗೆ ಪಠ್ಯ ಸಂದೇಶಗಳು ಯಾವ ಭಾಷೆಯಲ್ಲಿ ಬೇಕು?',audio:'ಧ್ವನಿ ಸಂದೇಶಗಳೂ ಬೇಕೇ? ಭಾಷೆಯನ್ನು ಆರಿಸಿ ಅಥವಾ ಪಠ್ಯ ಮಾತ್ರ ಆಯ್ಕೆಮಾಡಿ.',cookAudio:'ಅಡುಗೆ ಮಾಡುವವರಿಗೆ ಧ್ವನಿ ಸಂದೇಶಗಳೂ ಬೇಕೇ? ಭಾಷೆಯನ್ನು ಆರಿಸಿ.',none:'ಪಠ್ಯ ಮಾತ್ರ',done:'ನಿಮ್ಮ ಭಾಷೆಯ ಆಯ್ಕೆಗಳನ್ನು ಉಳಿಸಿದ್ದೇನೆ. ಊಟದ ವ್ಯವಸ್ಥೆಯಲ್ಲಿ ಯಾವ ಸಹಾಯ ಬೇಕು?',stale:'ಈ ಆಯ್ಕೆ ಹಳೆಯದು. ದಯವಿಟ್ಟು ಹೊಸ ಆಯ್ಕೆ ಬಳಸಿ.'},
  ta:{text:'எந்த மொழியில் எழுத்துச் செய்திகள் வேண்டும்?',cookText:'சமையல்காரருக்கு எந்த மொழியில் எழுத்துச் செய்திகள் வேண்டும்?',audio:'குரல் செய்திகளும் வேண்டுமா? மொழியைத் தேர்ந்தெடுக்கவும் அல்லது எழுத்து மட்டும் தேர்வு செய்யவும்.',cookAudio:'சமையல்காரருக்குக் குரல் செய்திகளும் வேண்டுமா? மொழியைத் தேர்ந்தெடுக்கவும்.',none:'எழுத்து மட்டும்',done:'உங்கள் மொழி விருப்பங்களைச் சேமித்துவிட்டேன். உணவு ஏற்பாடுகளில் என்ன உதவி வேண்டும்?',stale:'இந்தத் தேர்வு பழையது. புதிய தேர்வைப் பயன்படுத்தவும்.'},
};
export function setupCopy(language:TextLanguage|null|undefined){return copy[language||'en'];}
export function nextSetup(state:MealState,binding:string,roles:ParticipantRoles):{member:Member;field:'text'|'audio'|'confirm'}|null{
  const actor=roles.bindings().find(b=>b.bindingKey===binding&&b.householdId===state.home);if(!actor)return null;
  const self=memberOf(state,binding)||blankMember(binding,actor.role);
  if(!self.textLanguage)return {member:self,field:'text'};
  if(!self.confirmed)return {member:self,field:'audio'};
  if(actor.role==='owner'){const cook=roles.active('cook',state.home);if(cook){const m=memberOf(state,cook.bindingKey)||blankMember(cook.bindingKey,'cook');if(!m.textLanguage)return {member:m,field:'text'};if(!m.confirmed)return {member:m,field:'audio'};}}
  if(actor.role==='owner'&&!profileOf(state)?.communicationConfirmed)return {member:self,field:'confirm'};
  return null;
}
export function setupMessage(ws:MealWorkspace,binding:string,roles:ParticipantRoles,audioLanguages:string[],page=0):Outgoing|null{
  const next=nextSetup(ws.state,binding,roles);if(!next)return null;
  const self=memberOf(ws.state,binding),c=setupCopy(self?.textLanguage),other=next.member.binding!==binding;
  const summary=recordsOf(ws.state,'member').map(m=>`${m.role}: ${labels[m.textLanguage||'en']}${m.audioLanguage?` + audio (${m.audioLanguage})`:''}`).join('\n');
  const text=next.field==='confirm'?`${c.done}\n${summary}`:next.field==='text'?(other?c.cookText:c.text):(other?c.cookAudio:c.audio);
  const values=next.field==='confirm'?[{label:'✓',value:'confirm'},{label:`✎ ${labels[self?.textLanguage||'en']}`,value:'edit_self'},{label:'✎ Cook',value:'edit_cook'}]:next.field==='text'?textLanguages.map(value=>({label:labels[value],value})):[{label:c.none,value:'none'},...audioLanguages.map(value=>({label:new Intl.DisplayNames([self?.textLanguage==='hinglish'?'en':self?.textLanguage||'en'],{type:'language'}).of(value)||value,value}))];
  const choices=values.slice(page,page+8).map(v=>({id:newId('choice'),...v}));
  if(page+8<values.length)choices.push({id:newId('choice'),label:'More languages',value:`page:${page+8}`});
  const id=newId('setup');
  return ws.put({id,kind:'outgoing',version:0,source:'',updatedAt:'',binding,role:ws.source.role,mealId:null,mealVersion:null,topic:'setup',text,speech:'',choices,reaction:null,replyTo:null,intent:fingerprint([binding,'setup',next.member.binding,next.field,next.member.version,page]),preferenceVersion:self?.version||0,setup:{target:next.member.binding,field:next.field,targetVersion:next.member.version}});
}
export function applySetupChoice(ws:MealWorkspace,origin:Outgoing,value:string,roles:ParticipantRoles,audioLanguages:string[]):number{
  const setup=origin.setup;if(!setup||origin.binding!==ws.source.binding)throw Error('invalid_setup_choice');
  const target=roles.bindings().find(b=>b.bindingKey===setup.target&&b.householdId===ws.state.home);if(!target)throw Error('setup_participant_changed');
  const old=memberOf(ws.state,setup.target)||blankMember(setup.target,target.role);
  if(old.version!==setup.targetVersion)throw Error('stale_setup_choice');
  if(setup.target!==ws.source.binding&&(ws.source.role!=='owner'||target.role!=='cook'||old.confirmed&&old.configuredBy===old.binding))throw Error('setup_authority_required');
  if(value.startsWith('page:')){const page=Number(value.slice(5));if(!Number.isInteger(page)||page<0||page>audioLanguages.length)throw Error('invalid_setup_page');return page;}
  if(setup.field==='confirm'){
    if(value==='confirm')ws.put({...profileOf(ws.state)||blankProfile(),communicationConfirmed:true});
    else {const binding=value==='edit_self'?ws.source.binding:value==='edit_cook'?roles.active('cook',ws.state.home)?.bindingKey:undefined;if(!binding)throw Error('invalid_setup_choice');const m=memberOf(ws.state,binding);if(!m)throw Error('setup_member_missing');ws.put({...m,textLanguage:null,audioLanguage:null,confirmed:false});}
  }else if(setup.field==='text'){
    if(!textLanguages.includes(value as TextLanguage))throw Error('unsupported_text_language');
    ws.put({...old,textLanguage:value as TextLanguage,confirmed:false,configuredBy:ws.source.binding});
  }else{
    if(value!=='none'&&!audioLanguages.includes(value))throw Error('unsupported_audio_language');
    ws.put({...old,audioLanguage:value==='none'?null:value,confirmed:true,configuredBy:ws.source.binding});
  }
  return 0;
}
export function findChoice(state:MealState,id:string){for(const message of recordsOf(state,'outgoing')){const choice=message.choices.find(c=>c.id===id);if(choice)return {message,choice};}return null;}
