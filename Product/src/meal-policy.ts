// A build is not a deployment. Only explicitly selected households use the new path.
import type {EventStore} from './store.ts';
export function mealHouseholds(env:NodeJS.ProcessEnv=process.env):Set<string>{
  const values=(env.PIMI_MEAL_HOUSEHOLDS||'').split(',').map(v=>v.trim()).filter(Boolean);
  if(values.some(v=>!/^home:[a-zA-Z0-9:_-]{1,100}$/.test(v)))throw Error('invalid_meal_policy_selection');
  return new Set(values);
}
export function usesMealPolicy(store:EventStore,selected:Set<string>,home:string):boolean{
  // New households explicitly provisioned in meal mode opt in through the
  // authenticated operator flow; existing households still need release selection.
  return selected.has(home)||store.events.some(e=>e.kind==='meal_home_ready'&&e.householdId===home&&e.key===`meal-trial:${home}`);
}
