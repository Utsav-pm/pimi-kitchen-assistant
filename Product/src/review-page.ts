import type { IncomingMessage,ServerResponse } from 'node:http';
import type { ReviewData } from './review-data.ts';
import { projectReview,reviewFilters,reviewRef } from './review.ts';
import type { ReviewView } from './review.ts';
import { loadMedia,maxMediaBytes } from './media.ts';
import { productName, productSlug } from './identity.ts';

const escape=(v:unknown)=>String(v ?? '').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]!));
const pretty=(v:unknown)=>escape(JSON.stringify(v,null,2));
const friendly=(value:string|null)=>(({check:'Stock check',shopping:'Final shopping list',stock_input:'Cook stock report',fact:'Memory fact',restock:'Household essential',cycle:'Meal request',notice:'Planned message',meal:'Saved option',stt:'Speech recognition',tts:'Speech generation',encode:'Audio conversion',upload:'Audio upload',download:'Audio download',kitchen_interpret:'Understanding',devanagari_speech:'Devanagari speech script'} as Record<string,string>)[value || ''] || value || 'Unknown');
const badge=(s:unknown)=>`<span class="badge">${escape(s)}</span>`;
function explain(reason:string|null){return ({recipient_window_closed:'The recipient’s WhatsApp reply window was closed.',owner_window_closed:'The owner’s WhatsApp reply window was closed.',outside_service_window:'The reply window was no longer open.',
  participant_binding_changed:'The contact binding changed before sending.',binding_or_version_changed:'The contact or saved checklist version changed before sending.',
  invalid_or_ambiguous_interpretation:'The interpretation needed clarification; the unsafe update was not applied.',speech_conversion_interrupted:'Speech conversion was interrupted and was not blindly repeated.',
  invalid_devanagari_script:'The speech script failed script/quantity validation.',voice_stage_interrupted:'An audio stage was interrupted; inspect its saved result.',
  relative_date_expired:'The date changed before delivery, so stale relative-date wording was held.',checklist_audio_unconfirmed:'The primary checklist audio could not be confirmed, so the timer did not start.'} as Record<string,string>)[reason || ''] || '';}
function time(at:string|null,timezone:string){return at?new Intl.DateTimeFormat('en-IN',{timeZone:timezone,dateStyle:'medium',timeStyle:'medium'}).format(new Date(at)):'Unknown';}
function url(path:string,params:URLSearchParams){return `${path}?${params}`;}
export function renderReview(view:ReviewView,params:URLSearchParams,homes:string[]):string {
  const query=new URLSearchParams(params);query.set('household',view.household);query.set('asOf',view.filters.asOf);query.set('offset',String(view.filters.offset));query.set('limit',String(view.filters.limit));
  const link=(ref:string)=>{const p=new URLSearchParams({household:view.household,message:ref});return escape(url('/review',p));};
  const audio=(ref:string)=>escape(url('/review/audio',new URLSearchParams({household:view.household,artifact:ref})));
  const artifact=(a:ReviewView['messages'][number]['artifacts'][number])=>`<div class="artifact"><b>${escape(friendly(a.kind))}</b>${a.durationSeconds!==null?` · ${a.durationSeconds.toFixed(1)} seconds`:''}
    ${a.text!==null?`<pre>${escape(a.text)}</pre>`:''}${a.hasAudio?`<audio controls preload="none" src="${audio(a.ref)}"></audio><a href="${audio(a.ref)}">Open recorded audio</a><small>Integrity and availability are checked when opened.</small>`:''}</div>`;
  const messageCards=view.messages.map(m=>`<article class="message ${m.direction}" id="${escape(m.ref)}"><header><strong>${escape(m.direction==='incoming'?`${m.role} → ${productName}`:`${productName} → ${m.role}`)}</strong>
    ${m.previousBinding?badge('Historical binding'):''}${badge(m.type)}${m.send?badge(`API ${m.send.status || 'unknown'}`):''}<small>${escape(time(m.recordedAt,view.timezone))}</small></header>
    ${m.text!==null?`<pre>${escape(m.text)}</pre>`:m.template?`<p>Template: ${escape(m.template)}</p>`:`<p class="muted">${m.type==='audio'?'Recorded voice message':'No saved text body'}</p>`}
    ${m.source?`<p><a href="${link(m.source)}">View source message</a></p>`:''}
    ${m.attachedAudio?artifact(m.attachedAudio):''}
    ${m.artifacts.filter(a=>['incoming_audio','transcript','corrected_transcript'].includes(a.kind)).map(artifact).join('')}
    ${m.failures.length?`<div class="warning"><b>Needs review</b><ul>${m.failures.map(f=>`<li>${escape(f.area)}: ${escape(f.status)}${f.reason?` — ${escape(f.reason)}`:''}${explain(f.reason)?`<small>${escape(explain(f.reason))}</small>`:''}</li>`).join('')}</ul>${m.send?.errorCode===190 && m.send.errorSubcode===463?'<p>Meta recorded an expired access token for this historical send.</p>':''}</div>`:''}
    ${m.delivery.length?`<details><summary>Delivery callbacks (${m.delivery.length})</summary><table><tr><th>Outcome</th><th>Provider time</th><th>Recorded time</th></tr>${m.delivery.map(d=>`<tr><td>${escape(d.status || 'Unknown')}${d.errorCode?` · code ${d.errorCode}`:''}</td><td>${escape(time(d.providerAt,view.timezone))}</td><td>${escape(time(d.recordedAt,view.timezone))}</td></tr>`).join('')}</table></details>`:''}
    ${m.models.length?`<details><summary>Saved model interpretations / scripts (${m.models.length})</summary>${m.models.map(r=>`<section><b>${escape(friendly(r.purpose))}</b> ${badge(r.status)}<small>${escape(r.model)} · ${escape(r.policyVersion)} · ${r.durationMs===null?'timing unknown':`${r.durationMs} ms`} · input ${r.inputTokens??'unknown'} / output ${r.outputTokens??'unknown'} tokens</small><pre>${pretty(r.interpretation)}</pre>${r.failure?`<p>${escape(r.failure)}</p>`:''}</section>`).join('')}</details>`:''}
    ${m.stages.length?`<details><summary>Audio stages (${m.stages.length})</summary><table><tr><th>Stage</th><th>Outcome</th><th>Time / usage</th></tr>${m.stages.map(s=>`<tr><td>${escape(friendly(s.stage))}</td><td>${escape(s.status)} ${escape(s.failure || '')}</td><td>${s.durationMs===null?'unknown':`${s.durationMs} ms`}${s.submittedAudioSeconds!==null?` · ${s.submittedAudioSeconds.toFixed(1)} submitted seconds`:''}${s.requestedSpeechCharacters!==null?` · ${s.requestedSpeechCharacters} requested characters`:''}</td></tr>`).join('')}</table></details>`:''}
    ${m.activity.length?`<details><summary>Processing / mode decisions</summary><pre>${pretty(m.activity)}</pre></details>`:''}
    <details><summary>Message reference and send evidence</summary><pre>${pretty({reference:m.ref,recordedAt:m.recordedAt,providerAt:m.providerAt,send:m.send})}</pre></details></article>`).join('');
  const selectedRecords=view.records.filter(r=>['check','shopping','stock_input','fact','restock'].includes(String(r.kind)) || (r.kind==='notice' && r.outcome!=='accepted'));
  const prev=new URLSearchParams(query),next=new URLSearchParams(query);prev.set('offset',String(Math.max(0,view.filters.offset-view.filters.limit)));next.set('offset',String(view.coverage.nextOffset || 0));
  return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${productName} — Owner review</title>
  <style>body{font:15px system-ui;line-height:1.55;max-width:1150px;margin:32px auto;padding:0 20px;color:#17212b;background:#f7f8fa}a{color:#195c88}header small,small{display:block;color:#586574}h1,h2{line-height:1.2}.top,.stats,.filters{display:flex;gap:18px;flex-wrap:wrap}.top{justify-content:space-between;align-items:center}.stat,.message,.panel{background:white;border:1px solid #dde2e7;border-radius:9px;padding:16px;margin:14px 0}.stat{min-width:150px}.stat strong{font-size:22px;display:block}.message{border-left:4px solid #90a7b6}.message.outgoing{border-left-color:#5d997a}pre{white-space:pre-wrap;overflow-wrap:anywhere;font:14px ui-monospace,monospace;background:#f5f7f9;padding:12px;border-radius:5px}.badge{display:inline-block;font-size:12px;background:#edf1f4;border-radius:4px;padding:2px 7px;margin:3px}table{border-collapse:collapse;width:100%;font-size:13px}th,td{padding:7px;border-bottom:1px solid #e2e6ea;text-align:left}details{margin:12px 0}summary{cursor:pointer;font-weight:600}.warning{background:#fff4dd;padding:12px;border-radius:6px}.muted{color:#586574}label{display:block;font-size:13px}input,select,button{font:inherit;padding:7px;max-width:100%}.filters{align-items:end}audio{display:block;width:100%;max-width:450px;margin:8px 0}.artifact{margin:12px 0}section{border-top:1px solid #e2e6ea;padding-top:12px}</style>
  <div class="top"><h1>${productName} — Owner review</h1><nav><a href="/">Local setup</a> · <a href="/evidence">Safe diagnostics</a> · <a href="${escape(url('/review/export',query))}">Download this view as JSON</a></nav></div>
  <p>Private local evidence. Reviewing or playing saved audio does not call the model or resend messages. Times shown in ${escape(view.timezone)}.</p>
  <form method="get" class="filters"><label>Household<select name="household">${homes.map((h,n)=>`<option value="${escape(h)}"${h===view.household?' selected':''}>Household ${n+1}</option>`).join('')}</select></label>
  <label>Conversation<select name="role">${['all','owner','cook'].map(r=>`<option${r===view.filters.role?' selected':''}>${r}</option>`).join('')}</select></label>
  <label>From<input type="date" name="from" value="${escape(view.filters.from)}"></label><label>Through<input type="date" name="to" value="${escape(view.filters.to)}"></label>
  <label>Meal cycle<select name="cycle"><option value="">All cycles</option>${view.cycles.map(c=>`<option value="${c.ref}"${c.ref===view.filters.cycle?' selected':''}>${escape(`${c.date} · ${c.categories.join(' + ')} · ${c.stockState || c.state}`)}</option>`).join('')}</select></label>
  <button>Apply / refresh</button></form>
  <p>Current household baseline: <b>${!view.rulesRecorded?'No saved household rule profile':view.currentRules.inventoryBaselineMode==='needed'?'Changes only — untouched items are needed':'Unconfirmed unless checked'}</b>. Historical lists keep the rule used when they were frozen.</p>
  ${view.coverage.truncatedTables.length?`<p class="warning">Read limit reached for ${escape(view.coverage.truncatedTables.join(', '))}. This view/export is partial; older database evidence has not been deleted.</p>`:''}
  ${view.coverage.cycleLinking?`<p class="muted">${escape(view.coverage.cycleLinking)}</p>`:''}
  <div class="stats"><div class="stat"><strong>${view.coverage.shown}</strong>of ${view.coverage.matchingMessages} matching messages</div><div class="stat"><strong>${view.usage.reportedInputTokens+view.usage.reportedOutputTokens}</strong>reported model tokens<small>${view.usage.unknownTokenRuns} runs lack token counts</small></div><div class="stat"><strong>${view.usage.submittedAudioSeconds.toFixed(1)}s</strong>known submitted speech<small>${view.usage.unknownAudioDurationRuns} requests lack duration; ${view.usage.requestedSpeechCharacters} known TTS characters (${view.usage.unknownSpeechCharacterRuns} requests lack character counts)</small></div><div class="stat"><strong>Cost unknown</strong><small>${view.usage.knownModelEstimateUsd!==null?`Known model subset estimate: $${view.usage.knownModelEstimateUsd.toFixed(4)}. `:''}${view.usage.unknownModelCostRuns} model runs have no verified estimate; audio/complete cost not verified.</small></div></div>
  <small>${escape(view.usage.note)} Export coverage: ${escape(view.coverage.exportScope)}</small>
  <h2>Conversation</h2>${messageCards || '<p>No messages match these filters.</p>'}
  <nav>${view.filters.offset?`<a href="${escape(url('/review',prev))}">← Newer page</a>`:''} ${view.coverage.nextOffset!==null?`<a href="${escape(url('/review',next))}">Older page →</a>`:''}</nav>
  <h2>Linked workflow / memory state</h2>${selectedRecords.map(r=>`<div class="panel"><b>${escape(friendly(r.kind))}</b> ${badge(r.outcome || r.status)}${r.reason?`<p class="warning">${escape(explain(r.reason) || r.reason)}</p>`:''}${r.baselineMode?`<p>Snapshot baseline mode: ${escape(r.baselineMode)}${r.baselineMode!==view.currentRules.inventoryBaselineMode?' — historical; different from the current household rule':''}.</p>`:''}
    ${r.kind==='check'?`<p>Audio delivered: ${escape(time(r.startedAt,view.timezone))}<br>Cutoff: ${escape(time(r.deadline,view.timezone))}<br>Saved duration: ${escape(r.durationSeconds)} seconds</p>${r.finalSend?`<p>Final send attempted: ${escape(time(r.finalSend.attemptedAt,view.timezone))}. ${r.finalSend.afterCutoff===true?`${escape(r.finalSend.secondsAfterCutoff)} seconds after cutoff.`:r.finalSend.afterCutoff===false?'ATTENTION: attempt preceded cutoff.':'Cutoff comparison unavailable.'} ${r.finalSend.message?`<a href="${link(r.finalSend.message)}">Delivery evidence</a>`:''}</p>`:'<p>No final-send attempt recorded.</p>'}`:''}
    ${r.kind==='stock_input'?`<p>${r.status==='late'?'Received after cutoff; not applied to the frozen list.':'Recorded stock interpretation; check the final snapshot for its effect.'}</p><table><tr><th>Report</th><th>Item</th><th>Original phrase</th></tr>${(r.actions as {action:string;item:{label:string};sourceQuote:string}[]).map(a=>`<tr><td>${escape(a.action)}</td><td>${escape(a.item.label)}</td><td>${escape(a.sourceQuote)}</td></tr>`).join('')}</table>`:''}
    ${r.text?`<pre>${escape(r.text)}</pre>`:''}<details><summary>Saved record and source references</summary><pre>${pretty(r)}</pre></details></div>`).join('') || '<p>No linked state on this page.</p>'}
  <details class="panel"><summary>Household rule versions</summary><pre>${pretty(view.ruleHistory)}</pre></details>
  <details class="panel"><summary>Applied changes and version history (${view.changes.length})</summary>${view.changes.map(c=>`<section><b>${escape(time(c.at,view.timezone))}</b> ${escape(c.actor)} ${badge(c.phase || c.intent || 'settings')}${c.source?` <a href="${link(c.source)}">Source</a>`:''}<pre>${pretty(c.records)}</pre></section>`).join('')}</details>
  <details class="panel"><summary>Service / backup history</summary><pre>${pretty(view.service)}</pre><small>A quiet period is not automatically a hosting failure. Only recorded events are shown.</small></details>
  <small>Updated ${escape(time(view.generatedAt,view.timezone))}. Incoming-message cutoff ${escape(time(view.filters.asOf,view.timezone))}. Acceptance is not delivery; a shopping list is not an order.</small></html>`;
}

export class OwnerReview {
  readonly allowedHouseholds:()=>string[];readonly load:(household:string)=>Promise<ReviewData>;readonly mediaRoot?:string;
  constructor(allowedHouseholds:()=>string[],load:(household:string)=>Promise<ReviewData>,mediaRoot?:string){this.allowedHouseholds=allowedHouseholds;this.load=load;this.mediaRoot=mediaRoot;}
  async handle(request:IncomingMessage,response:ServerResponse,urlValue:URL):Promise<void>{
    const path=urlValue.pathname;
    const send=(status:number,body:string,type='text/plain; charset=utf-8')=>{response.writeHead(status,{'Content-Type':type});response.end(body);};
    response.setHeader('Cache-Control','no-store');response.setHeader('X-Content-Type-Options','nosniff');response.setHeader('Cross-Origin-Resource-Policy','same-origin');
    response.setHeader('Referrer-Policy','no-referrer');response.setHeader('Content-Security-Policy',"default-src 'none'; style-src 'unsafe-inline'; media-src 'self'; form-action 'self'; frame-ancestors 'none'");
    if(request.headers['sec-fetch-site']==='cross-site' || (request.headers.origin && request.headers.origin!==urlValue.origin)){send(403,'Private owner review only.');return;}
    if(!['/review','/review/export','/review/audio'].includes(path)){send(404,'Not found');return;}
    if(request.method!=='GET' && !(path==='/review/audio' && request.method==='HEAD')){response.setHeader('Allow',path==='/review/audio'?'GET, HEAD':'GET');send(405,'Read-only review.');return;}
    const homes=this.allowedHouseholds(),requested=urlValue.searchParams.get('household');
    const home=requested?homes.find(h=>reviewRef('household',h)===requested):homes[0];
    if(!home){send(403,'No authorized household for this review.');return;}
    let data:ReviewData;
    try{data=await this.load(home);}catch{send(503,'Review data unavailable. Existing workflow records are unchanged.');return;}
    if(data.householdId!==home){send(403,'Household mismatch.');return;}
    if(path==='/review/audio'){
      const ref=urlValue.searchParams.get('artifact') || '';
      if(!/^artifact-[a-f0-9]{24}$/.test(ref)){send(400,'Invalid audio reference.');return;}
      const a=data.artifacts.find(a=>a.household_id===home && data.ownedMessageIds.includes(a.source_message_id) && reviewRef('artifact',a.id)===ref);
      if(!a?.storage_key){send(404,'Recorded audio is unavailable.');return;}
      if(!Number.isSafeInteger(Number(a.size_bytes)) || Number(a.size_bytes)<1 || Number(a.size_bytes)>maxMediaBytes){send(404,'Recorded audio metadata is invalid.');return;}
      let bytes:Buffer;
      try{bytes=await loadMedia({storageKey:a.storage_key,sha256:a.sha256,sizeBytes:Number(a.size_bytes),mimeType:a.mime_type,durationSeconds:Number(a.duration_seconds)},this.mediaRoot);}
      catch{send(404,'Recorded audio is missing or failed its integrity check.');return;}
      const mime=typeof a.mime_type==='string' && /^audio\/[a-zA-Z0-9.+-]+(?:;[ a-zA-Z0-9=+-]+)?$/.test(a.mime_type)?a.mime_type:'application/octet-stream';
      let start=0,end=bytes.length-1,status=200;
      if(request.headers.range){
        const range=/^bytes=(\d*)-(\d*)$/.exec(request.headers.range);
        if(!range || (!range[1]&&!range[2])){response.setHeader('Content-Range',`bytes */${bytes.length}`);send(416,'Invalid audio range.');return;}
        start=range[1]?Number(range[1]):Math.max(0,bytes.length-Number(range[2]));end=range[1]&&range[2]?Math.min(Number(range[2]),end):end;
        if(!Number.isSafeInteger(start)||!Number.isSafeInteger(end)||start>end||start<0||start>=bytes.length){response.setHeader('Content-Range',`bytes */${bytes.length}`);send(416,'Invalid audio range.');return;}
        status=206;response.setHeader('Content-Range',`bytes ${start}-${end}/${bytes.length}`);
      }
      response.setHeader('Accept-Ranges','bytes');response.setHeader('Content-Length',end-start+1);
      response.setHeader('Content-Disposition',`${mime==='application/octet-stream'?'attachment':'inline'}; filename="recorded-audio${a.storage_key.endsWith('.ogg')?'.ogg':a.storage_key.endsWith('.mp3')?'.mp3':'.audio'}"`);
      response.writeHead(status,{'Content-Type':mime});response.end(request.method==='HEAD'?undefined:bytes.subarray(start,end+1));return;
    }
    let view:ReviewView;
    try{view=projectReview(data,reviewFilters(urlValue.searchParams));}catch{send(400,'Invalid or unavailable review filters.');return;}
    if(path==='/review/export'){
      response.setHeader('Content-Disposition',`attachment; filename="${productSlug}-review.json"`);send(200,JSON.stringify(view,null,2),'application/json; charset=utf-8');return;
    }
    send(200,renderReview(view,urlValue.searchParams,homes.map(h=>reviewRef('household',h))),'text/html; charset=utf-8');
  }
}
