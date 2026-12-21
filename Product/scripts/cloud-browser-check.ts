// Uses the already-signed-in matching Chrome tab. Cookies remain in the browser;
// only status codes/booleans leave it. Never inspects unrelated tab contents.
import {execFileSync} from 'node:child_process';
import {readFileSync,writeFileSync} from 'node:fs';
import {homedir} from 'node:os';
import {join} from 'node:path';
import {randomBytes} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {copyFromArgs} from './pimi-copies.ts';
const root=join(homedir(),'.config','gcloud','pimi-deploy'),config=JSON.parse(readFileSync(join(root,'bootstrap.json'),'utf8'));
const controlIndex=process.argv.indexOf('--control'),control=controlIndex<0?'pause':process.argv[controlIndex+1];
const freshResetCheck=process.argv.includes('--fresh-reset-check');
const mealStateCheck=process.argv.includes('--meal-state-check');
const mealCheck=process.argv.includes('--meal-check')||freshResetCheck||mealStateCheck;
if([process.argv.includes('--meal-check'),freshResetCheck,mealStateCheck].filter(Boolean).length>1)throw Error('Choose current meal state, blank reset state or original preferences, not more than one.');
if(!['pause','resume'].includes(control||'')||controlIndex>=0&&!process.argv.includes('--approved'))throw Error('Explicit approved pause/resume control required.');
// Two copies (5 November 2026): the operator page of the named copy only.
const copyName=copyFromArgs(process.argv);
const originValue=copyName==='test'?`https://${config.projectId}.web.app`:String(JSON.parse(readFileSync(join(root,'copies','jio','plan.json'),'utf8')).origin);
if(!/^https:\/\/[a-z0-9-]+\.web\.app$/.test(originValue))throw Error('Unexpected operator page address.');
const origin=originValue,marker=`__pimiCheck${randomBytes(8).toString('hex')}`;
function browser(code:string,navigate?:'/'|'/health'):string {
  const script=`tell application "Google Chrome"
repeat with w in windows
repeat with t in tabs of w
if (URL of t) is ${JSON.stringify(origin)} or (URL of t) starts with ${JSON.stringify(origin+'/')} or (URL of t) starts with ${JSON.stringify(origin+'?')} then
${navigate?`set URL of t to ${JSON.stringify(origin+navigate)}\nreturn "navigated"`:`return execute t javascript ${JSON.stringify(code)}`}
end if
end repeat
end repeat
end tell
return "matching_tab_unavailable"`;
  try{return execFileSync('osascript',['-e',script],{encoding:'utf8',stdio:['ignore','pipe','pipe'],timeout:15000}).trim();}
  catch(error){writeFileSync(join(root,'browser-automation-error.json'),JSON.stringify({stderr:(error as {stderr?:string}).stderr}),{mode:0o600});throw Error('Browser automation unavailable; private diagnostics retained.');}
}
try {
  // The scriptless setup page intentionally forbids fetch through its CSP.
  // Use the same-origin JSON health page as the test harness, preserving CSP.
  if(browser('', '/health')!=='navigated')throw Error('Matching signed-in tab unavailable.');
  await delay(1500);
  const started=browser(`(()=>{if(location.origin!==${JSON.stringify(origin)})return 'wrong_origin';
    window[${JSON.stringify(marker)}]=null;(async()=>{
      const paths=['/',...${freshResetCheck||mealStateCheck?"[]":"['/coordination','/coordination/export']"},'/review','/review/export',...${mealCheck?"['/meal-board','/meal-board/export']":"[]"}];const routes=[];let html='',meal=null;
      for(const path of paths){const response=await fetch(path,{credentials:'same-origin',cache:'no-store'});const body=await response.text();routes.push({path,status:response.status,loginRedirect:new URL(response.url).pathname==='/auth/login'});window[${JSON.stringify(marker+'Progress')}]=routes;if(path==='/')html=body;if(path==='/meal-board/export'){const data=JSON.parse(body);meal={policy:data.policy,revision:data.revision,members:data.members.map(m=>({role:m.role,textLanguage:m.textLanguage,audioLanguage:m.audioLanguage})),mealCount:data.meals.length,dishCount:data.dishes.length};}}
      if(routes.some(row=>row.status!==200||row.loginRedirect))throw Error('private_page_failed');
      if(${mealCheck}&&(!meal||meal.policy!=='meal-outcome-v1'||meal.revision<1))throw Error('meal_policy_unavailable');
      if(${mealCheck&&!freshResetCheck&&!mealStateCheck}&&(meal.members.length!==2||!meal.members.some(m=>m.role==='owner'&&m.textLanguage==='en'&&m.audioLanguage===null)||!meal.members.some(m=>m.role==='cook'&&m.textLanguage==='hinglish'&&m.audioLanguage==='hi')))throw Error('initial_household_preferences_differ');
      if(${freshResetCheck}&&(meal.members.length!==2||!meal.members.some(m=>m.role==='owner')||!meal.members.some(m=>m.role==='cook')||meal.members.some(m=>m.textLanguage!==null||m.audioLanguage!==null)||meal.mealCount!==0||meal.dishCount!==0))throw Error('fresh_reset_state_differs');
      const document=new DOMParser().parseFromString(html,'text/html'),csrf=document.querySelector('input[name="csrf"]')?.value;
      if(!csrf)throw Error('csrf_missing');
      const post=value=>fetch('/',{method:'POST',credentials:'same-origin',headers:{'Content-Type':'application/x-www-form-urlencoded'},body:new URLSearchParams({action:'processing_control',control:${JSON.stringify(control)},csrf:value})});
      const rejected=await post('invalid-fixture'),saved=await post(csrf),health=await fetch('/health',{cache:'no-store'}).then(r=>r.json());
      window[${JSON.stringify(marker)}]={routes,invalidCsrfRejected:rejected.status===403,controlSaveVerified:saved.status===200&&new URL(saved.url).searchParams.get('processingSaved')==='1',processingPaused:health.processingPaused===true,control:${JSON.stringify(control)},meal};
    })().catch(error=>{window[${JSON.stringify(marker)}]={failed:true,routes:window[${JSON.stringify(marker+'Progress')}],reason:['private_page_failed','csrf_missing'].includes(error.message)?error.message:'browser_request_failed',errorName:error.name,errorMessage:String(error.message).replace(/https?:[^ ]+/g,'[url]').slice(0,200)};});return 'started';})()`);
  if(started!=='started'){writeFileSync(join(root,'browser-start-diagnostic.json'),JSON.stringify({result:started}),{mode:0o600});throw Error('Matching signed-in tab unavailable.');}
  let result:any;
  for(let i=0;i<60;i++){const value=browser(`JSON.stringify(window[${JSON.stringify(marker)}])`);if(value&&value!=='null'&&value!=='undefined'){result=JSON.parse(value);break;}await delay(1000);}
  browser(`delete window[${JSON.stringify(marker)}];delete window[${JSON.stringify(marker+'Progress')}]; 'cleared'`);
  if(!result||result.failed||!result.invalidCsrfRejected||!result.controlSaveVerified||result.processingPaused!==(control==='pause')){writeFileSync(join(root,'operator-ui-attempt.json'),JSON.stringify(result||{timedOut:true}),{mode:0o600});throw Error('Authenticated browser acceptance did not pass.');}
  const evidence={at:new Date().toISOString(),...result,cookiesExported:false};writeFileSync(join(root,controlIndex<0?'operator-ui-verification.json':`operator-control-${control}-${Date.now()}.json`),JSON.stringify(evidence,null,2),{mode:0o600});console.log(JSON.stringify(evidence,null,2));
} catch(error){console.error((error as Error).message);process.exitCode=1;}
finally {try{browser('', '/');}catch{/* Existing diagnostics preserve a browser failure. */}}
