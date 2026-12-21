// Isolated test-image bootstrap. This file is excluded from the runtime image.
import {readFileSync,writeFileSync} from 'node:fs';
import {PostgresStore} from '../../src/postgres.ts';
import {CloudSettings} from '../../src/cloud-settings.ts';
import {OperatorAuth} from '../../src/operator-auth.ts';
import type {DecodedIdToken} from 'firebase-admin/auth';
import {readInternalTls} from '../../src/internal-tls.ts';
import {installHostedContext} from '../../src/hosted-context.ts';

if(process.env.PIMI_CONTAINER_TEST!=='1')throw Error('Container fixture only.');
const config=JSON.parse(readFileSync(process.argv[2],'utf8')) as {connection:string;tls:string;ready:string};
const store=await PostgresStore.open(config.connection);
const fields=['verifyToken','appSecret','accessToken','azureApiKey','elevenApiKey'] as const;
const parents=Object.fromEntries(fields.map(field=>[field,`projects/demo-pimi/secrets/${field}`])) as Record<typeof fields[number],string>;
const settings=await CloudSettings.open(store,{read:async()=> 'synthetic-no-provider-access',add:async()=>{throw Error('No secret mutation expected');}},parents,config.connection,
  {WHATSAPP_PHONE_NUMBER_ID:'10001',WHATSAPP_WABA_ID:'10002'},
  {metadata:{allowedSenders:['10000000001'],pendingCookPhone:'10000000002',pendingCookIsTest:true,processingPaused:true},
    secrets:{verifyToken:`${parents.verifyToken}/versions/1`,appSecret:`${parents.appSecret}/versions/1`,accessToken:`${parents.accessToken}/versions/1`}});
const user={uid:'operator',sub:'operator',aud:'demo-pimi',iss:'fixture',iat:0,exp:9999999999,auth_time:0,email_verified:true,firebase:{identities:{},sign_in_provider:'google.com'}} as DecodedIdToken;
const operator=new OperatorAuth({verifyIdToken:async()=>{throw Error('No login expected');},createSessionCookie:async()=>{throw Error('No login expected');},
  verifySessionCookie:async token=>{if(token!=='fixture-operator')throw Error('Unauthorized');return user;},revokeRefreshTokens:async()=>{}},
  'https://operator.example.test',['operator'],{projectId:'demo-pimi',authDomain:'demo-pimi.firebaseapp.com',apiKey:'fixture-browser-api-key',appId:'1:123:web:fixture'});
installHostedContext({settings,store,operator,tls:readInternalTls(config.tls),allowEmptyHousehold:true,backup:async()=>undefined,onStop:async()=>{},
  onReady:async ports=>{writeFileSync(config.ready,JSON.stringify(ports),{mode:0o600});}});
await import('../../src/main.ts');
