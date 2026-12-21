import assert from 'node:assert/strict';
import {test} from 'node:test';
import {CloudSettings,secretFields} from '../src/cloud-settings.ts';
import type {SettingsDocument,SecretField,SecretVault,RuntimeSettingsStore} from '../src/cloud-settings.ts';
import {tokenFingerprint} from '../src/whatsapp-token.ts';
import type {WhatsAppTokenCheck} from '../src/whatsapp-token.ts';

const parents=Object.fromEntries(secretFields.map(field=>[field,`projects/demo-pimi/secrets/${field}`])) as Record<SecretField,string>;
class Documents implements RuntimeSettingsStore {
  rows:SettingsDocument[]=[];fail=false;
  async loadRuntimeSettings(){return this.rows.length?{revision:this.rows.length,document:structuredClone(this.rows.at(-1)!)}:undefined;}
  async saveRuntimeSettings(document:SettingsDocument,expected:number){
    if(this.fail||expected!==this.rows.length)throw Error('write_failed');
    this.rows.push(structuredClone(document));return this.rows.length;
  }
}
class Vault implements SecretVault {
  versions=new Map<string,string>();
  async read(version:string){const value=this.versions.get(version);if(value===undefined)throw Error('secret_unavailable');return value;}
  async add(parent:string,value:string){const ref=`${parent}/versions/${this.versions.size+1}`;this.versions.set(ref,value);return ref;}
}
async function fixture(){
  const store=new Documents(),vault=new Vault();
  const bootstrap:SettingsDocument={metadata:{allowedSenders:['10000000001'],azureEnabled:true,azureEndpoint:'https://fixture.openai.azure.com/openai/v1/',azureDeployment:'fixture'},secrets:{
    verifyToken:await vault.add(parents.verifyToken,'fixture-verify'),azureApiKey:await vault.add(parents.azureApiKey,'fixture-azure'),
  }};
  const open=()=>CloudSettings.open(store,vault,parents,'postgres://fixture', {WHATSAPP_PHONE_NUMBER_ID:'10001',WHATSAPP_WABA_ID:'10002',WHATSAPP_ACCESS_TOKEN:'unapproved-env-token'},bootstrap);
  return {store,vault,bootstrap,open,settings:await open()};
}

test('hosted settings keep keys out of SQL, serialize changes, and preserve provider configuration on restart',async()=>{
  const f=await fixture();assert.equal(f.settings.config().accessToken,'');
  await Promise.all([f.settings.update({accessToken:'fixture-meta-token'}),f.settings.update({voiceEnabled:true,elevenVoiceId:'fixture-voice'})]);
  assert.equal(f.settings.config().accessToken,'fixture-meta-token');assert.equal(f.settings.voice().enabled,true);
  assert.equal(f.settings.azure().apiKey,'fixture-azure');assert.equal(f.settings.storageBackend(),'postgres');
  const saved=JSON.stringify(f.store.rows);assert.ok(!saved.includes('fixture-meta-token'));assert.ok(!saved.includes('fixture-azure'));
  const restarted=await f.open();assert.deepEqual(restarted.read(),f.settings.read());
  restarted.config().allowedSenders.length=0;assert.deepEqual(restarted.config().allowedSenders,['10000000001']);
  const count=f.vault.versions.size;await restarted.update({accessToken:''});assert.equal(f.vault.versions.size,count);
  assert.equal(restarted.config().accessToken,'fixture-meta-token');
});

test('a settings write failure retains the old active secret even if a new version was created',async()=>{
  const f=await fixture(),before=f.settings.read(),versions=f.vault.versions.size;
  f.store.fail=true;await assert.rejects(f.settings.update({azureApiKey:'new-uncommitted-key'}));
  assert.equal(f.vault.versions.size,versions+1);assert.deepEqual(f.settings.read(),before);
  assert.equal((await f.open()).azure().apiKey,'fixture-azure');
  f.store.fail=false;await f.settings.update({azureApiKey:'new-committed-key'});
  assert.equal((await f.open()).azure().apiKey,'new-committed-key');
});

test('hosted bootstrap rejects foreign/latest secret references and plaintext secret metadata',async()=>{
  const f=await fixture();
  const open=(doc:SettingsDocument)=>CloudSettings.open(new Documents(),f.vault,parents,'postgres://fixture',{},doc);
  await assert.rejects(open({...f.bootstrap,secrets:{verifyToken:'projects/foreign/secrets/verify/versions/1'}}),/Unapproved/);
  await assert.rejects(open({...f.bootstrap,secrets:{verifyToken:`${parents.verifyToken}/versions/latest`}}),/Unapproved/);
  await assert.rejects(open({...f.bootstrap,metadata:{...f.bootstrap.metadata,azureApiKey:'plain-secret'}}),/secret field/);
  await assert.rejects(f.settings.update({storageBackend:'journal'}),/Bootstrap settings/);
  await f.settings.update({pendingCookPhone:'10000000002'});await f.settings.update({pendingCookPhone:undefined});
  assert.equal(Object.hasOwn(f.settings.read(),'pendingCookPhone'),false);
});

test('verified token and metadata persist together and stale concurrent checks cannot replace a newer secret',async()=>{
  const f=await fixture(),old=tokenFingerprint(f.settings.config()),token='verified-private-token';
  const check:WhatsAppTokenCheck={version:1,binding:tokenFingerprint({...f.settings.config(),accessToken:token}),checkedAt:new Date().toISOString(),status:'valid',expiryKind:'none',expiresAt:null,reason:null};
  await f.settings.update({accessToken:token,whatsappTokenCheck:check},old);
  assert.deepEqual((await f.open()).read().whatsappTokenCheck,check);assert.ok(!JSON.stringify(f.store.rows).includes(token));
  const versions=f.vault.versions.size;await assert.rejects(f.settings.update({accessToken:'late'},old));assert.equal(f.vault.versions.size,versions);
  f.store.fail=true;await assert.rejects(f.settings.update({accessToken:'failed-new',whatsappTokenCheck:{...check,binding:tokenFingerprint({...f.settings.config(),accessToken:'failed-new'})}},tokenFingerprint(f.settings.config())));
  assert.equal(f.settings.config().accessToken,token);assert.deepEqual(f.settings.read().whatsappTokenCheck,check);
  f.store.fail=false;await f.settings.update({accessToken:'new-without-status'});assert.equal(f.settings.read().whatsappTokenCheck,undefined);
});
