import type {Credential} from 'firebase-admin/app';
import type {SecretVault} from './cloud-settings.ts';

export class CloudSecrets implements SecretVault {
  private readonly credential:Credential;
  private readonly fetcher:typeof fetch;
  constructor(credential:Credential,fetcher:typeof fetch=fetch) {this.credential=credential;this.fetcher=fetcher;}
  private async request(resource:string,action:string,body?:object):Promise<any> {
    const token=await this.credential.getAccessToken();
    const response=await this.fetcher(`https://secretmanager.googleapis.com/v1/${resource}:${action}`,{
      method:body?'POST':'GET',headers:{Authorization:`Bearer ${token.access_token}`,'Content-Type':'application/json'},
      body:body?JSON.stringify(body):undefined,redirect:'error',signal:AbortSignal.timeout(15000),
    });
    if(!response.ok)throw Error('Secret Manager operation failed.');
    return response.json();
  }
  async read(version:string):Promise<string> {
    if(!/^projects\/[a-z][a-z0-9-]+\/secrets\/[a-zA-Z0-9_-]+\/versions\/[1-9][0-9]*$/.test(version))throw Error('Invalid secret version.');
    const result=await this.request(version,'access');
    if(typeof result.payload?.data!=='string')throw Error('Secret payload is unavailable.');
    return Buffer.from(result.payload.data,'base64').toString('utf8');
  }
  async add(parent:string,value:string):Promise<string> {
    if(!/^projects\/[a-z][a-z0-9-]+\/secrets\/[a-zA-Z0-9_-]+$/.test(parent))throw Error('Invalid secret parent.');
    const result=await this.request(parent,'addVersion',{payload:{data:Buffer.from(value).toString('base64')}});
    if(typeof result.name!=='string')throw Error('Secret version creation could not be confirmed.');
    // Google canonicalizes a named project to its project number in responses.
    // Keep the caller's approved parent identity, and verify that exact version
    // through it before committing the settings reference.
    const returned=/^projects\/([^/]+)\/secrets\/([^/]+)\/versions\/([1-9][0-9]*)$/.exec(result.name),parts=parent.split('/');
    if(!returned||returned[2]!==parts[3]||(returned[1]!==parts[1]&&!/^[0-9]+$/.test(returned[1])))throw Error('Unexpected secret version identity.');
    const version=`${parent}/versions/${returned[3]}`;
    if(await this.read(version)!==value)throw Error('Secret version readback differs.');
    return version;
  }
}
