import type {IncomingMessage,ServerResponse} from 'node:http';
import type {EventStore} from './store.ts';
import type {ParticipantRoles} from './participants.ts';
import {stateOf,recordsOf,mealPolicy} from './meal-domain.ts';
import {answer} from './webhook.ts';
const escape=(v:unknown)=>String(v??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]!));
export class MealView{
  readonly store:EventStore;readonly roles:ParticipantRoles;
  constructor(store:EventStore,roles:ParticipantRoles){this.store=store;this.roles=roles;}
  async handle(_req:IncomingMessage,res:ServerResponse,url:URL){
    const owner=this.roles.baseConfig().allowedSenders[0],allowed=this.roles.bindings().filter(b=>b.identity===owner&&b.role==='owner').map(b=>b.householdId);
    const home=url.searchParams.get('household')||allowed[0];if(!allowed.includes(home)){answer(res,403,'Household unavailable');return;}
    const state=stateOf(this.store,home);
    const view={policy:mealPolicy,revision:state.revision,profile:state.records.profile||null,members:recordsOf(state,'member'),meals:recordsOf(state,'meal'),dishes:recordsOf(state,'dish').filter(d=>d.status!=='retired'),memory:recordsOf(state,'memory').filter(m=>m.status==='active'&&(m.audience==='shared'||this.roles.bindings().find(b=>b.bindingKey===m.binding)?.identity===owner))};
    if(url.pathname.endsWith('/export')){answer(res,200,JSON.stringify(view),'application/json');return;}
    answer(res,200,`<!doctype html><meta charset="utf-8"><title>Pimi meal board</title><style>body{font:16px system-ui;max-width:1100px;margin:40px auto;padding:0 20px}td,th{text-align:left;padding:10px;border-bottom:1px solid #ddd}table{width:100%}</style><h1>Pimi meal board</h1><p><a href="/">Setup</a> · <a href="/meal-board/export">Export</a></p><p>Policy ${mealPolicy} · revision ${state.revision}. Ready means reported ready; ordering is separate.</p><table><tr><th>Date / meal</th><th>People</th><th>Ingredients</th><th>Procurement</th><th>Cooking</th><th>Waiting on</th></tr>${view.meals.map(m=>`<tr><td>${escape(m.date)} / ${escape(m.occasion)}${m.needed?'':' (skipped)'}</td><td>${escape(m.headcount||'Unknown')}</td><td>${escape(m.readiness)}</td><td>${escape(m.procurement)}</td><td>${escape(m.cooking)}</td><td>${escape(m.nextActor||'—')} ${escape(m.question||'')}</td></tr>`).join('')}</table><h2>Household dishes</h2>${view.dishes.map(d=>`<details><summary>${escape(d.name)} (${escape(d.status)})</summary><p>${escape(d.ingredients.map(i=>`${i.name} ${i.quantity}`).join(', ')||'Ingredients not yet established')}</p><p>${escape(d.method)}</p></details>`).join('')}`,'text/html; charset=utf-8');
  }
}
