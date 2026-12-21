import type {AzureConfig} from './config.ts';
export type MealModelRole='conversation'|'review'|'background';
export function mealModelConfiguration(base:AzureConfig,role:MealModelRole,env:NodeJS.ProcessEnv=process.env):AzureConfig{
  const value=env[`PIMI_AZURE_${role.toUpperCase()}_DEPLOYMENT`];
  if(!value)return base;
  if(!/^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/.test(value))throw Error('invalid_model_role_deployment');
  return {...base,deployment:value};
}
