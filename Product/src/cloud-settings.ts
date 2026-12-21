import {azureConfiguration,runtimeConfiguration,voiceConfiguration} from './config.ts';
import type {SettingsData,SettingsStore} from './config.ts';
import {checkTokenUpdate,isTokenCheck,tokenFingerprint,TokenSettingsConflict} from './whatsapp-token.ts';

export const secretFields=['verifyToken','appSecret','accessToken','azureApiKey','elevenApiKey'] as const;
export type SecretField=typeof secretFields[number];
export type SettingsDocument={metadata:Partial<SettingsData>;secrets:Partial<Record<SecretField,string>>};
export interface RuntimeSettingsStore {
  loadRuntimeSettings():Promise<{revision:number;document:SettingsDocument}|undefined>;
  saveRuntimeSettings(document:SettingsDocument,expectedRevision:number):Promise<number>;
}
export interface SecretVault {
  read(version:string):Promise<string>;
  add(parent:string,value:string):Promise<string>;
}
const metadataFields=new Set(['allowedSenders','publicBaseUrl','azureEndpoint','azureDeployment','azureEnabled','elevenVoiceId','elevenVoiceName','voiceEnabled','pendingCookPhone','pendingCookIsTest','processingPaused','whatsappTokenCheck']);

export class CloudSettings implements SettingsStore {
  private queue:Promise<unknown>=Promise.resolve();
  private data!:SettingsData;
  private document!:SettingsDocument;
  private revision=0;
  private readonly store:RuntimeSettingsStore;
  private readonly vault:SecretVault;
  private readonly parents:Record<SecretField,string>;
  private readonly connection:string;
  private readonly env:NodeJS.ProcessEnv;
  private constructor(store:RuntimeSettingsStore,vault:SecretVault,parents:Record<SecretField,string>,connection:string,env:NodeJS.ProcessEnv) {
    this.store=store;this.vault=vault;this.parents=parents;this.connection=connection;this.env=env;
  }

  static async open(store:RuntimeSettingsStore,vault:SecretVault,parents:Record<SecretField,string>,connection:string,env:NodeJS.ProcessEnv,
    bootstrap?:SettingsDocument):Promise<CloudSettings> {
    if(!connection)throw Error('Hosted PostgreSQL configuration is required.');
    for(const field of secretFields)if(!/^projects\/[a-z][a-z0-9-]+\/secrets\/[a-zA-Z0-9_-]+$/.test(parents[field]))throw Error('Invalid hosted secret configuration.');
    const settings=new CloudSettings(store,vault,parents,connection,{...env});
    const existing=await store.loadRuntimeSettings(),document=existing?.document||bootstrap;
    if(!document)throw Error('Hosted settings must be initialized explicitly.');
    const data=await settings.resolve(document);
    const revision=existing?.revision??await store.saveRuntimeSettings(document,0);
    settings.document=structuredClone(document);settings.data=data;settings.revision=revision;return settings;
  }
  private validReference(field:SecretField,reference:string):boolean {
    const prefix=`${this.parents[field]}/versions/`;
    return reference.startsWith(prefix)&&/^[1-9][0-9]*$/.test(reference.slice(prefix.length));
  }
  private validate(document:SettingsDocument) {
    if(!document||typeof document.metadata!=='object'||!document.metadata||typeof document.secrets!=='object'||!document.secrets)throw Error('Invalid hosted settings.');
    if(Object.keys(document.metadata).some(key=>!metadataFields.has(key)))throw Error('Hosted metadata contains an unsupported or secret field.');
    if(document.metadata.processingPaused!==undefined&&typeof document.metadata.processingPaused!=='boolean')throw Error('Invalid processing control.');
    if(document.metadata.whatsappTokenCheck!==undefined&&!isTokenCheck(document.metadata.whatsappTokenCheck))throw Error('Invalid token verification metadata.');
    for(const [field,reference] of Object.entries(document.secrets)) {
      if(!secretFields.includes(field as SecretField)||typeof reference!=='string'||!this.validReference(field as SecretField,reference))throw Error('Unapproved secret version reference.');
    }
    if(!document.secrets.verifyToken)throw Error('Hosted verification secret is required.');
  }
  private async resolve(document:SettingsDocument):Promise<SettingsData> {
    this.validate(document);
    const data={...structuredClone(document.metadata),storageBackend:'postgres'} as SettingsData;
    for(const field of secretFields)if(document.secrets[field])data[field]=await this.vault.read(document.secrets[field]!);
    if(!data.verifyToken)throw Error('Hosted verification secret is empty.');
    return data;
  }
  read():SettingsData {return {...structuredClone(this.data),databaseUrl:this.connection,storageBackend:'postgres'};}
  config(){return runtimeConfiguration(this.read(),{...this.env,META_APP_SECRET:undefined,WHATSAPP_ACCESS_TOKEN:undefined,WHATSAPP_ALLOWED_SENDERS:undefined});}
  azure(){return azureConfiguration(this.data);}
  voice(){return voiceConfiguration(this.data);}
  databaseUrl(){return this.connection;}
  storageBackend(){return 'postgres' as const;}
  update(patch:Partial<SettingsData>,expectedTokenFingerprint?:string):Promise<void> {
    const input=structuredClone(patch);
    const run=this.queue.then(async()=>{
      if(expectedTokenFingerprint!==undefined&&tokenFingerprint(this.config())!==expectedTokenFingerprint)throw new TokenSettingsConflict();
      const next=structuredClone(this.document),data=structuredClone(this.data);
      for(const [field,value] of Object.entries(input)) {
        if(secretFields.includes(field as SecretField)) {
          const secret=field as SecretField;
          // Empty secret inputs retain the current value, matching setup forms.
          if(value===undefined||value==='')continue;
          if(typeof value!=='string'||Buffer.byteLength(value)>65536)throw Error('Invalid secret value.');
          if(value===data[secret])continue;
          const reference=await this.vault.add(this.parents[secret],value);
          if(!this.validReference(secret,reference))throw Error('Unapproved secret version reference.');
          next.secrets[secret]=reference;data[secret]=value;
        } else {
          if(!metadataFields.has(field))throw Error('Bootstrap settings cannot be changed through this form.');
          Object.assign(next.metadata,{[field]:value});Object.assign(data,{[field]:value});
        }
      }
      const check=checkTokenUpdate(this.config(),runtimeConfiguration(data,{...this.env,META_APP_SECRET:undefined,WHATSAPP_ACCESS_TOKEN:undefined,WHATSAPP_ALLOWED_SENDERS:undefined}),data.whatsappTokenCheck,Object.hasOwn(input,'whatsappTokenCheck'),expectedTokenFingerprint);
      next.metadata.whatsappTokenCheck=check;data.whatsappTokenCheck=check;
      // JSON round-trip gives undefined the same deletion semantics as local settings.
      const document=JSON.parse(JSON.stringify(next)) as SettingsDocument;this.validate(document);
      if(JSON.stringify(document)===JSON.stringify(this.document))return;
      const revision=await this.store.saveRuntimeSettings(document,this.revision);
      this.document=document;this.data=JSON.parse(JSON.stringify(data)) as SettingsData;this.revision=revision;
    });
    this.queue=run.catch(()=>{});return run;
  }
}
