import type {ServerOptions} from 'node:https';
import type {SettingsStore} from './config.ts';
import type {EventStore} from './store.ts';
import type {OperatorAuth} from './operator-auth.ts';

export type HostedContext={
  settings:SettingsStore;
  store:EventStore;
  operator:OperatorAuth;
  tls:ServerOptions;
  backup:()=>Promise<{file:string;eventCount:number}|undefined>;
  allowEmptyHousehold?:boolean;
  onReady:(ports:{health:number;internal?:number})=>Promise<void>;
  onStop:()=>Promise<void>;
};
let context:HostedContext|undefined;
export function installHostedContext(value:HostedContext) {if(context)throw Error('Hosted context is already installed.');context=value;}
export function hostedContext():HostedContext|undefined {return context;}
