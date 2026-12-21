import type { Category } from './households.ts';
import { addDays } from './households.ts';

const months=['January','February','March','April','May','June','July','August','September','October','November','December'];
const hindiMonths=['जनवरी','फ़रवरी','मार्च','अप्रैल','मई','जून','जुलाई','अगस्त','सितंबर','अक्टूबर','नवंबर','दिसंबर'];
const days=['','एक','दो','तीन','चार','पाँच','छह','सात','आठ','नौ','दस','ग्यारह','बारह','तेरह','चौदह','पंद्रह','सोलह','सत्रह','अठारह','उन्नीस','बीस','इक्कीस','बाईस','तेईस','चौबीस','पच्चीस','छब्बीस','सत्ताईस','अट्ठाईस','उनतीस','तीस','इकतीस'];

// ISO dates remain in storage. Never feed them directly to spoken replies.
export function mealPhrase(date:string,categories:Category[],today:string):{text:string;speech:string} {
  let written:string,spoken:string;
  if (date===today) {written='Aaj';spoken='आज';}
  else if (date===addDays(today,1)) {written='Kal';spoken='कल';}
  else {
    const [,month,day]=date.split('-').map(Number);
    written=`${day} ${months[month-1]} ko`;spoken=`${days[day]} ${hindiMonths[month-1]} को`;
  }
  return {text:`${written} ${categories.join(' aur ')} ke liye`,speech:`${spoken} ${categories.join(' और ')} के लिए`};
}
export function spokenDish(name:string):string {return name.replace(/\s*\+\s*/g,' और ').replace(/\s*\/\s*/g,' या ').replace(/[–—]/g,' ');}
