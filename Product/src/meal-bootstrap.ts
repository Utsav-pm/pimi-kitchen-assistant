import type {EventStore} from './store.ts';
import type {ParticipantRoles} from './participants.ts';
import {MealWorkspace,stateOf,profileOf,commitMeal} from './meal-domain.ts';

// Deployment-supplied operator approvals, never model output or inferred locale.
// Each approval is consumed once so a later human correction survives restart.
export async function applyTimezoneApprovals(store:EventStore,roles:ParticipantRoles,raw=process.env.PIMI_HOUSEHOLD_TIMEZONE_APPROVALS){
  if(!raw)return;
  const approvals=JSON.parse(raw);if(!Array.isArray(approvals)||approvals.length>20)throw Error('invalid_timezone_approvals');
  for(const a of approvals){
    if(!a||Object.keys(a).sort().join('|')!=='approvalId|home|timezone'||typeof a.home!=='string'||typeof a.timezone!=='string'||typeof a.approvalId!=='string'||!/^[-a-zA-Z0-9_]{1,80}$/.test(a.approvalId))throw Error('invalid_timezone_approval');
    new Intl.DateTimeFormat('en',{timeZone:a.timezone});
    const key=`timezone-approval:${a.approvalId}:${a.home}`;if(store.has('meal_commit',key))continue;
    const before=stateOf(store,a.home),p=profileOf(before),owner=roles.active('owner',a.home);if(!p||!owner)throw Error('timezone_household_unavailable');
    if(p.timezoneConfirmed&&p.timezone!==a.timezone)throw Error('timezone_changed_since_approval');
    const ws=new MealWorkspace(before,{key,role:'owner',binding:owner.bindingKey,text:'Operator-recorded household timezone approval',at:new Date(roles.now()).toISOString(),isTest:false});
    if(!p.timezoneConfirmed||p.timezone!==a.timezone)ws.apply({type:'profile',timezone:a.timezone});
    await commitMeal(store,before,[...ws.changed.values()],key);
  }
}
