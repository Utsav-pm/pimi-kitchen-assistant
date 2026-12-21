// Explicit live operator checks and pause/resume, using only the existing matching Chrome tab.
import {execFileSync} from 'node:child_process';
import {readFileSync,writeFileSync} from 'node:fs';
import {homedir} from 'node:os';
import {join} from 'node:path';
import {randomBytes} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
const root=join(homedir(),'.config','gcloud','pimi-deploy'),path=join(root,'live-plan.json'),plan=JSON.parse(readFileSync(path,'utf8')),mode=process.argv[2];
if(!['verify-paused','activate','verify-live','pause','resume','check-token','test-token-rejection'].includes(mode||'')||!plan.cutoverStarted)throw Error('Select a deployed live operator check.');
if(mode==='activate'&&(!process.argv.includes('--approved')||plan.phase!=='callback_applied'))throw Error('Verified callback and explicit activation approval required.');
if(['pause','resume','check-token','test-token-rejection'].includes(mode!)&&(!process.argv.includes('--approved')||plan.phase!=='live'))throw Error('Live maintenance requires explicit approval.');
const origin=plan.origin,marker=`__pimiLive${randomBytes(6).toString('hex')}`;
function browser(code:string,navigate?:string){
  const script=`tell application "Google Chrome"
repeat with w in windows
repeat with t in tabs of w
if (URL of t) is ${JSON.stringify(origin)} or (URL of t) starts with ${JSON.stringify(origin+'/')} then
${navigate?`set URL of t to ${JSON.stringify(origin+navigate)}\nreturn "navigated"`:`return execute t javascript ${JSON.stringify(code)}`}
end if
end repeat
end repeat
end tell
return "matching_tab_unavailable"`;
  try{return execFileSync('osascript',['-e',script],{encoding:'utf8',stdio:['ignore','pipe','pipe'],timeout:15000}).trim();}
  catch{throw Error('Existing operator browser session unavailable.');}
}
try{
  if(browser('','/health')!=='navigated')throw Error('Open and sign into the live operator page.');await delay(1500);
  const started=browser(`(()=>{if(location.origin!==${JSON.stringify(origin)})return 'wrong_origin';window[${JSON.stringify(marker)}]=null;(async()=>{
    const routes=[];let setup='',review='';
    for(const path of ['/','/coordination','/coordination/export','/review','/review/export']){const r=await fetch(path,{credentials:'same-origin',cache:'no-store'});const text=await r.text();routes.push({path,status:r.status,loginRedirect:new URL(r.url).pathname==='/auth/login'});if(path==='/')setup=text;if(path==='/review')review=text;}
    if(routes.some(r=>r.status!==200||r.loginRedirect))throw Error('private_routes_failed');
    const doc=new DOMParser().parseFromString(setup,'text/html'),csrf=doc.querySelector('input[name="csrf"]')?.value;if(!csrf)throw Error('csrf_missing');
    const invalid=await fetch('/',{method:'POST',credentials:'same-origin',body:new URLSearchParams({action:'processing_control',control:'pause',csrf:'invalid-test'})});
    let saved=null;${['activate','pause','resume'].includes(mode!)?`const response=await fetch('/',{method:'POST',credentials:'same-origin',body:new URLSearchParams({action:'processing_control',control:${JSON.stringify(mode==='pause'?'pause':'resume')},csrf})});saved=response.status===200&&new URL(response.url).searchParams.get('processingSaved')==='1';`:''}
    let tokenAction=null;${mode==='check-token'?`const response=await fetch('/',{method:'POST',credentials:'same-origin',body:new URLSearchParams({action:'verify_saved_token',csrf})});tokenAction={checked:new URL(response.url).searchParams.get('tokenChecked')==='1'};`:''}
    ${mode==='test-token-rejection'?`const phone=doc.querySelector('input[name="phone"]')?.value;if(!phone)throw Error('owner_field_missing');const response=await fetch('/',{method:'POST',credentials:'same-origin',body:new URLSearchParams({phone,accessToken:'invalid-token-verification-test',csrf})});tokenAction={rejected:['invalid','expired','permission_denied'].includes(new URL(response.url).searchParams.get('tokenError'))};`:''}
    const latest=new DOMParser().parseFromString(await fetch('/',{credentials:'same-origin',cache:'no-store'}).then(r=>r.text()),'text/html');
    const tokenStatus=latest.querySelector('#token-status')?.textContent,tokenExpiry=latest.querySelector('#token-expiry')?.textContent,tokenCheckedAt=latest.querySelector('#token-checked-at')?.textContent;
    const audio=new DOMParser().parseFromString(review,'text/html').querySelector('audio[src]')?.getAttribute('src');let audioStatus=null;if(audio){const response=await fetch(audio,{credentials:'same-origin',headers:{Range:'bytes=0-255'}});audioStatus=response.status;await response.arrayBuffer();}
    const health=await fetch('/health',{cache:'no-store'}).then(r=>r.json()),summary=await fetch('/coordination-summary',{credentials:'same-origin',cache:'no-store'}).then(r=>r.json());
    window[${JSON.stringify(marker)}]={routes,invalidCsrfRejected:invalid.status===403,activationSaved:saved,processingPaused:health.processingPaused,policy:summary.conversationPolicy,revision:summary.revision,recordedAudioRangeStatus:audioStatus,tokenStatus,tokenExpiry,tokenCheckedAt,tokenAction,whatsappSaveLabel:latest.querySelector('#whatsapp-settings-form button')?.textContent};
  })().catch(()=>{window[${JSON.stringify(marker)}]={failed:true};});return 'started';})()`);
  if(started!=='started')throw Error('Browser check did not start.');let result:any;
  for(let i=0;i<90;i++){const value=browser(`JSON.stringify(window[${JSON.stringify(marker)}])`);if(value&&value!=='null'&&value!=='undefined'){result=JSON.parse(value);break;}await delay(1000);}
  browser(`delete window[${JSON.stringify(marker)}];'cleared'`);
  const evidence={at:new Date().toISOString(),mode,...result,cookiesExported:false};writeFileSync(join(root,`live-browser-${mode}-${Date.now()}.json`),JSON.stringify(evidence,null,2),{mode:0o600});console.log(JSON.stringify(evidence));
  const tokenMode=['check-token','test-token-rejection'].includes(mode!);
  if(!result||result.failed||!result.invalidCsrfRejected||result.policy!=='current-action-relevance-v2'||(!tokenMode&&result.processingPaused!==['verify-paused','pause'].includes(mode!))||(['activate','pause','resume'].includes(mode!)&&!result.activationSaved)||
    (mode==='check-token'&&!result.tokenAction?.checked)||(mode==='test-token-rejection'&&!result.tokenAction?.rejected)||(tokenMode&&(!result.tokenStatus||result.whatsappSaveLabel!=='Save WhatsApp settings')))throw Error('Live browser acceptance incomplete.');
  if(mode==='activate'){plan.phase='live';plan.activatedAt=new Date().toISOString();writeFileSync(path,JSON.stringify(plan,null,2),{mode:0o600});}
}catch(error){console.error((error as Error).message);process.exitCode=1;}
finally{try{browser('','/');}catch{}}
