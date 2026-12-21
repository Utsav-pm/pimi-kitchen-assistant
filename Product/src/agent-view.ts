import type {IncomingMessage,ServerResponse} from 'node:http';
import type {EventStore} from './store.ts';
import type {ParticipantRoles} from './participants.ts';
import {agentState,agentPolicy} from './agent-state.ts';
import type {AgentRecord} from './agent-state.ts';
import {speechScriptVersion} from './speech-script.ts';
import {recipientReviewPolicy} from './recipient-policy.ts';
import {answer} from './webhook.ts';
import {readReceiptPolicy} from './typing.ts';
import {reviewRef} from './review.ts';
import {conversationPolicy,purchaseView} from './coordination-context.ts';
import {threadPolicy,threadProgress} from './coordination-threads.ts';
import {household,localDate} from './households.ts';
import {cookCommunicationPolicy,ownerStockDecision} from './cook-communication.ts';
import {partialStockPolicy} from './partial-stock-policy.ts';
import {memoryPolicy,memoryContractPolicy} from './learned-memory.ts';
import {preferencePolicy,participantPreferences} from './participant-preferences.ts';
import {intentPolicy} from './communication-intents.ts';
const escape=(v:unknown)=>String(v??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]!));
export class AgentView{
  readonly store:EventStore;readonly roles:ParticipantRoles;
  constructor(store:EventStore,roles:ParticipantRoles){this.store=store;this.roles=roles;}
  summary(){const home=this.roles.active('owner')?.householdId;const state=home?agentState(this.store.events,home):undefined;
    return {policyVersion:agentPolicy,conversationPolicy,threadPolicy,cookCommunicationPolicy,partialStockPolicy,memoryPolicy,memoryContractPolicy,preferencePolicy,intentPolicy,defaultTimer:false,initialized:!!state,revision:state?.revision,
      counts:Object.fromEntries(['rule','meal','recipe','task','need','question','message','reminder','thread','memory','setting','delegation'].map(kind=>[kind,state?.records.filter(r=>r.kind===kind).length || 0])),
      learningJobs:this.store.events.filter(e=>e.kind==='memory_job_result'&&e.householdId===home).slice(-10).map(e=>({at:e.at,status:e.status,reason:e.reason})),
      participantPreferences:Object.fromEntries((['owner','cook'] as const).map(role=>{const p=participantPreferences(state?.records||[],this.roles,home||'',role,new Date(this.roles.now()).toISOString());return [role,{language:p.language,media:p.media,contact:p.contact,version:p.version}];})),
      threads:state?.records.filter(r=>r.kind==='thread').map(t=>({reference:reviewRef('thread',t.id),requester:t.requesterRole,responder:t.responderRole,...threadProgress(t,state.records,this.store.events,
        localDate(new Date(this.roles.now()).toISOString(),household(this.store.events,home)?.rules.timezone||'UTC'),{owner:this.roles.active('owner',home)?.bindingKey,cook:this.roles.active('cook',home)?.bindingKey})})),
      supervisorResults:this.store.events.filter(e=>e.kind==='thread_supervisor_result'&&e.householdId===home).slice(-10).map(e=>({at:e.at,reference:reviewRef('thread',e.threadId),status:e.status,reason:e.reason})),
      cookInstructionEdits:this.store.events.filter(e=>e.kind==='model_attempt'&&e.purpose==='cook_instruction_edit'&&e.householdId===home).slice(-10).map(e=>{
        const result=this.store.events.find(r=>r.kind==='model_result'&&r.key===e.key);let decision:string|null=null;
        try{const value=JSON.parse(String(result?.outputText||''));if(['send','revise','omit'].includes(value.decision))decision=value.decision;}catch{/* No raw model content in diagnostics. */}
        return {at:e.at,message:reviewRef('message',e.sourceMessageId),status:result?.status||'attempted',decision};}),
      ownerOutput:participantPreferences(state?.records||[],this.roles,home||'','owner',new Date(this.roles.now()).toISOString()).language,
      cookOutput:participantPreferences(state?.records||[],this.roles,home||'','cook',new Date(this.roles.now()).toISOString()).language,speechPolicy:speechScriptVersion,
      typingPolicy:'read-text-while-processing-v1',recipientReviewPolicy,
      readReceiptPolicy,readReceipts:this.store.events.filter(e=>e.kind==='read_receipt_attempt'&&e.householdId===home).slice(-20).map(e=>{
        const result=this.store.events.find(r=>r.kind==='read_receipt_result'&&r.key===e.key);
        return {message:reviewRef('message',`in:${e.sourceKey}`),at:e.at,role:e.participantRole,status:result?.status||'attempted',
          httpStatus:result?.httpStatus,errorCode:result?.errorCode,reason:result?.reason};}),
      typingResults:this.store.events.filter(e=>e.kind==='typing_result'&&e.householdId===home).slice(-10).map(e=>({at:e.at,role:e.participantRole,status:e.status,httpStatus:e.httpStatus,errorCode:e.errorCode,reason:e.reason})),
      failures:this.store.events.filter(e=>e.kind==='coordination_failure'&&e.householdId===home).slice(-5).map(e=>({at:e.at,reason:e.reason}))};}
  async handle(request:IncomingMessage,response:ServerResponse,url:URL){
    if(request.method!=='GET'){answer(response,405,'Read-only view');return;}
    if(request.headers.origin&&request.headers.origin!==url.origin||request.headers['sec-fetch-site']==='cross-site'){answer(response,403,'Local owner view only');return;}
    if(url.pathname==='/coordination-summary'){answer(response,200,JSON.stringify(this.summary()),'application/json');return;}
    const home=this.roles.active('owner')?.householdId;if(!home||url.searchParams.has('household')&&url.searchParams.get('household')!==home){answer(response,403,'Household unavailable');return;}
    const state=agentState(this.store.events,home);if(!state){answer(response,503,'Coordinator not initialized');return;}
    if(url.pathname==='/coordination/export'){
      const data={...this.summary(),records:state.records,latestReviews:this.store.events.filter(e=>e.kind==='coordination_review'&&e.householdId===home).slice(-20).map(e=>({at:e.at,status:e.status,verdict:e.verdict,draftHash:e.draftHash})),
        latestTools:this.store.events.filter(e=>e.kind==='coordination_tool_result'&&e.householdId===home).slice(-30).map(e=>({at:e.at,tool:e.tool,result:e.result})),
        latestModelRuns:this.store.events.filter(e=>e.kind==='model_result'&&e.householdId===home).slice(-30).map(e=>({at:e.at,status:e.status,durationMs:e.durationMs,usage:e.usage,reason:e.reason})),
        latestFailures:this.store.events.filter(e=>e.kind==='coordination_failure'&&e.householdId===home).slice(-20).map(e=>({at:e.at,reason:e.reason}))};
      answer(response,200,JSON.stringify(data),'application/json');return;
    }
    const describe=(r:AgentRecord)=>r.kind==='memory'?String(r.topic):r.kind==='setting'?'Participant communication settings':r.kind==='delegation'?String(r.capability):r.kind==='meal'?String(r.name):r.kind==='rule'?String(r.title):r.kind==='need'?String(r.name):r.kind==='task'||r.kind==='thread'?String(r.goal):r.kind==='question'?String(r.question):r.kind==='message'?String(r.text):r.kind==='reminder'?String(r.purpose):
      (r.mealIds as string[] || []).map(id=>state.records.find(m=>m.id===id)?.name || id).join(' + ');
    const detail=(r:AgentRecord)=>r.kind==='memory'?{value:r.value,basis:r.basis,audience:r.audience,validUntil:r.validUntil,isTest:r.isTest}:r.kind==='setting'?{preferences:r.preferences,taskId:r.taskId,validUntil:r.validUntil}:r.kind==='delegation'?{capability:r.capability,mealIds:r.mealIds,recipeVersion:r.recipeVersion,taskId:r.taskId,validUntil:r.validUntil}:r.kind==='thread'?{requester:r.requesterRole,responder:r.responderRole,expiresOn:r.expiresOn,answers:r.answers,assessments:r.assessments,
      progress:threadProgress(r,state.records,this.store.events,localDate(new Date(this.roles.now()).toISOString(),household(this.store.events,home)?.rules.timezone||'UTC'),{owner:this.roles.active('owner',home)?.bindingKey,cook:this.roles.active('cook',home)?.bindingKey})}:
      r.kind==='rule'?{instruction:r.instruction,scope:r.scope,confirmed:r.confirmed,unresolved:r.unresolved}:r.kind==='recipe'?{ingredients:r.items}:r.kind==='meal'?{
      category:r.category,usualIngredients:state.records.filter(x=>x.kind==='recipe'&&x.status==='active'&&(x.mealIds as string[]).length===1&&(x.mealIds as string[])[0]===r.id).map(x=>x.items),
      sharedLists:state.records.filter(x=>x.kind==='recipe'&&x.status==='active'&&(x.mealIds as string[]).length>1&&(x.mealIds as string[]).includes(r.id)).map(x=>({meals:(x.mealIds as string[]).map(mid=>state.records.find(m=>m.id===mid)?.name),ingredients:x.items}))}:
      r.kind==='task'?{date:r.date,meals:(r.mealIds as string[]||[]).map(id=>state.records.find(m=>m.id===id)?.name||id),ingredients:r.items,stock:r.stock,purchases:purchaseView(r),
        ownerPlanning:r.ownerPlanning,ownerStockDecision:ownerStockDecision(r),parentTaskId:r.parentTaskId,activeAmendmentId:r.activeAmendmentId,waitingOn:r.waitingOn,note:r.note}:
      r.kind==='need'?{quantity:r.quantity}:r.kind==='message'?{recipient:r.recipientRole,delivery:this.store.events.find(e=>e.kind==='coordination_delivery'&&e.key===r.id)?.status||'queued'}:
      r.kind==='reminder'?{dueAt:r.dueAt,result:this.store.events.find(e=>e.kind==='coordination_wake_result'&&e.key===r.id)?.status||'waiting'}:{waitingOn:r.waitingOn,target:r.targetId};
    const sections=[['memory','Learned household memory'],['setting','Participant preferences'],['delegation','Explicit catalog permissions'],['thread','Coordination threads and return obligations'],['rule','Household instructions'],['meal','Meals'],['recipe','Usual ingredient sets'],['task','Coordination tasks'],['need','Kitchen needs'],['question','Open questions'],['message','Reviewed messages'],['reminder','Requested follow-ups']];
    const html=`<!doctype html><html><meta charset="utf-8"><title>Pimi coordination</title><style>body{font:16px system-ui;margin:32px;color:#17212b}table{border-collapse:collapse;width:100%}td,th{border:1px solid #ddd;padding:10px;text-align:left;vertical-align:top}pre{white-space:pre-wrap;font-size:13px}section{margin:30px 0}</style><h1>Pimi coordination</h1><p>Owner: English text. Cook: Hinglish text and voice. No default stock timer.</p><p><a href="/review">Conversation and delivery evidence</a> · <a href="/coordination/export">Private data view</a> · <a href="/">Setup</a></p>${sections.map(([kind,title])=>`<section><h2>${title}</h2><table><tr><th>Item</th><th>Status / version</th><th>Current details</th></tr>${state.records.filter(r=>r.kind===kind).map(r=>`<tr><td>${escape(describe(r))}</td><td>${escape(r.status)} · ${r.version}</td><td><pre>${escape(JSON.stringify(detail(r),null,2))}</pre></td></tr>`).join('')}</table></section>`).join('')}</html>`;
    response.setHeader('Content-Security-Policy',"default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'");answer(response,200,html,'text/html; charset=utf-8');
  }
}
