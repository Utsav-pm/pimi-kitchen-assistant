// Owner-authorized local sign-in/preflight only. Never print OAuth URLs, tokens,
// account addresses, billing identifiers or raw provider errors.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

process.umask(0o077);
const directory = join(homedir(), '.config', 'gcloud', 'pimi-deploy');
const bootstrapPath = join(directory, 'bootstrap.json');
type Bootstrap = {account:string;projectId:string;region:string};
const mode = process.argv[2];
if (!['login', 'check', 'prepare-firebase', 'check-permissions', 'check-operator-login', 'prepare-operator'].includes(mode || '')) throw Error('Choose login, check, check-permissions, check-operator-login, prepare-operator or prepare-firebase.');
if (!existsSync(bootstrapPath)) throw Error('Save approved account/project details in the private bootstrap file first.');
const bootstrap = JSON.parse(readFileSync(bootstrapPath, 'utf8')) as Bootstrap;
if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(bootstrap.account) || !/^[a-z][a-z0-9-]{4,62}$/.test(bootstrap.projectId) || !/^[a-z]+-[a-z]+\d$/.test(bootstrap.region)) {
  throw Error('Invalid private account/project configuration.');
}
mkdirSync(directory, {recursive:true, mode:0o700});
const env = {...process.env, CLOUDSDK_CONFIG:directory, CLOUDSDK_CORE_DISABLE_PROMPTS:'1', CLOUDSDK_CORE_DISABLE_USAGE_REPORTING:'true'};
let currentStep = 'configuration';
function gcloud(args:string[]):any {
  currentStep = args.slice(0,2).join('_');
  const result = execFileSync('gcloud', [...args, '--format=json', '--quiet'], {env, encoding:'utf8', timeout:45000, stdio:['ignore','pipe','pipe']});
  return JSON.parse(result);
}
function firebase(args:string[]):any {
  currentStep = args[0];
  const firebaseEnv = {...env, GOOGLE_APPLICATION_CREDENTIALS:join(directory,'application_default_credentials.json'),
    GOOGLE_CLOUD_QUOTA_PROJECT:bootstrap.projectId, XDG_CONFIG_HOME:join(directory,'firebase-config')};
  // A token or cached Firebase login from another project must not override the
  // explicitly selected, isolated Application Default Credentials.
  delete (firebaseEnv as NodeJS.ProcessEnv).FIREBASE_TOKEN;
  const result = execFileSync('firebase', [...args, '--json', '--non-interactive'], {
    env:firebaseEnv,
    cwd:directory, encoding:'utf8', timeout:120000, stdio:['ignore','pipe','pipe'],
  });
  const parsed = JSON.parse(result);
  if (parsed.status !== 'success') throw Error('firebase_command_failed');
  return parsed.result;
}
function accountsMatch():boolean {
  const accounts = gcloud(['auth','list']) as {account:string;status:string}[];
  return accounts.some(account => account.account === bootstrap.account && account.status === 'ACTIVE');
}
function outcome(status:Record<string,unknown>) {
  const result = {at:new Date().toISOString(),...status};
  writeFileSync(join(directory,'preflight.json'), JSON.stringify(result,null,2)+'\n', {mode:0o600});
  console.log(JSON.stringify(result,null,2));
}
const shellQuote = (value:string) => `'${value.replaceAll("'", "'\\''")}'`;
function savePrivateOnce(name:string,value:object) {
  const path=join(directory,name),contents=JSON.stringify(value,null,2)+'\n';
  if(existsSync(path)) {
    if(JSON.stringify(JSON.parse(readFileSync(path,'utf8')))!==JSON.stringify(value))throw Error('private_configuration_changed');
    return;
  }
  writeFileSync(path,contents,{mode:0o600,flag:'wx'});
}

try {
  if (mode === 'login') {
    // CLOUDSDK_CONFIG isolates both the gcloud profile and --update-adc output
    // from any existing default account or Application Default Credentials.
    if (accountsMatch() && existsSync(join(directory,'application_default_credentials.json'))) {
      outcome({step:'login',status:'already_authenticated'});
    } else {
      const command = `env CLOUDSDK_CONFIG=${shellQuote(directory)} CLOUDSDK_CORE_DISABLE_USAGE_REPORTING=true gcloud auth login ${shellQuote(bootstrap.account)} --brief --update-adc`;
      execFileSync('osascript', ['-e', `tell application "Terminal" to do script ${JSON.stringify(command)}`], {stdio:['ignore','pipe','pipe'],timeout:15000});
      outcome({step:'login',status:'authorization_terminal_opened',next:'Complete Google browser sign-in in the opened terminal session, then run check.'});
    }
  } else if (!accountsMatch()) {
    outcome({step:'account',status:'awaiting_expected_account_login'}); process.exitCode=2;
  } else {
    const project = gcloud(['projects','describe',bootstrap.projectId,'--account',bootstrap.account]);
    if (project.projectId !== bootstrap.projectId || project.lifecycleState !== 'ACTIVE') throw Error('project_unavailable');
    const billing = gcloud(['billing','projects','describe',bootstrap.projectId,'--account',bootstrap.account]);
    const billingAccount = typeof billing.billingAccountName === 'string' && billing.billingAccountName.startsWith('billingAccounts/')
      ? gcloud(['billing','accounts','describe',billing.billingAccountName.slice('billingAccounts/'.length),'--account',bootstrap.account]) : undefined;
    if (mode === 'prepare-operator') {
      const apps=firebase(['apps:list','WEB','--project',bootstrap.projectId]);
      if(!Array.isArray(apps))throw Error('unexpected_firebase_app_list');
      let matches=apps.filter((app:{displayName?:string})=>app.displayName==='Pimi Operator');
      if(matches.length>1)throw Error('ambiguous_operator_web_app');
      const created=matches.length===0;
      if(created)matches=[firebase(['apps:create','WEB','Pimi Operator','--project',bootstrap.projectId])];
      const sdk=firebase(['apps:sdkconfig','WEB',matches[0].appId,'--project',bootstrap.projectId]).sdkConfig;
      if(sdk?.projectId!==bootstrap.projectId||sdk?.appId!==matches[0].appId||typeof sdk.apiKey!=='string'||typeof sdk.authDomain!=='string')throw Error('unexpected_web_configuration');
      savePrivateOnce('operator-web-config.json',{apiKey:sdk.apiKey,authDomain:sdk.authDomain,projectId:sdk.projectId,appId:sdk.appId});
      currentStep='operator_identity';
      process.env.GOOGLE_APPLICATION_CREDENTIALS=join(directory,'application_default_credentials.json');
      process.env.GOOGLE_CLOUD_QUOTA_PROJECT=bootstrap.projectId;
      const {initializeApp,applicationDefault,deleteApp}=await import('firebase-admin/app');
      const {getAuth}=await import('firebase-admin/auth');
      const app=initializeApp({projectId:bootstrap.projectId,credential:applicationDefault()});
      try {
        const auth=getAuth(app);let user,identityCreated=false;
        try {user=await auth.getUserByEmail(bootstrap.account);}
        catch(error) {if((error as {code?:string}).code!=='auth/user-not-found')throw error;user=await auth.createUser({email:bootstrap.account});identityCreated=true;}
        if(user.email?.toLowerCase()!==bootstrap.account.toLowerCase()||user.disabled)throw Error('operator_identity_mismatch');
        savePrivateOnce('operator-identity.json',{projectId:bootstrap.projectId,uid:user.uid});
        outcome({step:'operator_setup',status:'verified',webAppCreated:created,webConfigurationSavedPrivately:true,
          operatorIdentityCreated:identityCreated,operatorUidSavedPrivately:true,passwordOrEmailSendRequested:false,
          realBrowserSessionAcceptance:'pending'});
      } finally {await deleteApp(app);}
    } else if (mode === 'check-operator-login') {
      currentStep = 'operator_google_provider';
      const token = execFileSync('gcloud',['auth','print-access-token','--account',bootstrap.account,'--quiet'],{env,encoding:'utf8',timeout:30000,stdio:['ignore','pipe','pipe']}).trim();
      const response = await fetch(`https://identitytoolkit.googleapis.com/admin/v2/projects/${bootstrap.projectId}/defaultSupportedIdpConfigs/google.com`,{
        headers:{Authorization:`Bearer ${token}`,'x-goog-user-project':bootstrap.projectId},signal:AbortSignal.timeout(30000),
      });
      const result = await response.json() as {enabled?:boolean;clientId?:string};
      outcome({step:'operator_google_provider',status:response.ok&&result.enabled===true?'verified':'not_verified',http:response.status,
        googleSignInEnabled:result.enabled===true,oauthClientConfigured:typeof result.clientId==='string'&&result.clientId.length>0});
    } else if (mode === 'check-permissions') {
      const policy = gcloud(['projects','get-iam-policy',bootstrap.projectId,'--account',bootstrap.account]);
      const roles = (policy.bindings || []).filter((b:{members?:string[]}) => b.members?.includes(`user:${bootstrap.account}`)).map((b:{role:string}) => b.role);
      currentStep = 'required_firebase_permissions';
      const permissions = ['firebase.projects.update','resourcemanager.projects.get','serviceusage.services.enable','serviceusage.services.get'];
      const token = execFileSync('gcloud',['auth','print-access-token','--account',bootstrap.account,'--quiet'],{env,encoding:'utf8',timeout:30000,stdio:['ignore','pipe','pipe']}).trim();
      const response = await fetch(`https://cloudresourcemanager.googleapis.com/v1/projects/${bootstrap.projectId}:testIamPermissions`,{
        method:'POST',headers:{Authorization:`Bearer ${token}`,'Content-Type':'application/json'},body:JSON.stringify({permissions}),signal:AbortSignal.timeout(30000),
      });
      const result = await response.json() as {permissions?:string[]};
      if (!response.ok || !Array.isArray(result.permissions)) throw Error('permission_check_failed');
      outcome({step:'firebase_permissions',status:'checked',authenticatedAccountMatches:true,projectMatchesApproved:true,roles,
        requiredPermissionsGranted:permissions.every(p=>result.permissions!.includes(p)),missingPermissions:permissions.filter(p=>!result.permissions!.includes(p))});
    } else if (mode === 'prepare-firebase') {
      if (billing.billingEnabled !== true || billingAccount?.open !== true) throw Error('billing_unavailable');
      currentStep = 'application_credentials_quota';
      execFileSync('gcloud', ['auth','application-default','set-quota-project',bootstrap.projectId,'--quiet'], {env,encoding:'utf8',timeout:45000,stdio:['ignore','pipe','pipe']});
      currentStep = 'required_api_enablement';
      execFileSync('gcloud', ['services','enable','firebase.googleapis.com','firebasehosting.googleapis.com','identitytoolkit.googleapis.com',
        '--project',bootstrap.projectId,'--account',bootstrap.account,'--quiet'], {env,encoding:'utf8',timeout:120000,stdio:['ignore','pipe','pipe']});
      const before = firebase(['projects:list']);
      if (!Array.isArray(before)) throw Error('unexpected_firebase_project_list');
      const existed = before.some((p:{projectId:string}) => p.projectId === bootstrap.projectId);
      if (!existed) firebase(['projects:addfirebase',bootstrap.projectId]);
      const after = firebase(['projects:list']);
      if (!Array.isArray(after) || !after.some((p:{projectId:string}) => p.projectId === bootstrap.projectId)) throw Error('firebase_project_not_verified');
      outcome({step:'firebase_setup',status:'verified',authenticatedAccountMatches:true,projectMatchesApproved:true,
        firebaseProjectAvailable:true,firebaseProjectAdded:!existed,billingLinked:true,billingAccountOpen:true,
        noComputeOrDatabaseCreationAttempted:true});
    } else {
    outcome({step:'account_and_project',status:'checked',authenticatedAccountMatches:true,projectMatchesApproved:true,
      projectActive:true,billingLinked:billing.billingEnabled===true,billingAccountOpen:billingAccount?.open===true,
      isolatedApplicationCredentialsAvailable:existsSync(join(directory,'application_default_credentials.json')),
      creditBalance:'Not exposed by this check; owner screenshot is the recorded evidence.',cloudResourcesCreated:false});
    }
  }
} catch (error) {
  const failure = error as {message?:string;status?:number};
  outcome({step:mode,operation:currentStep,status:'not_verified',exitStatus:failure.status,
    reason:failure.message && /^[a-z_]+$/.test(failure.message) ? failure.message : 'Command did not complete successfully; inspect private local tool diagnostics.'});
  process.exitCode=1;
}
