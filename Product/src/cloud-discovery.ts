import {isIP} from 'node:net';
import type {Credential} from 'firebase-admin/app';

export async function registerWorkerEndpoint(credential:Credential,project:string,zone:string,hostname:string,fetcher:typeof fetch=fetch):Promise<void> {
  if(!/^[a-z][a-z0-9-]{4,62}$/.test(project)||!/^[a-z][a-z0-9-]{0,62}$/.test(zone)||!/^[a-z0-9-]+\.pimi\.internal$/.test(hostname))throw Error('Invalid worker discovery configuration.');
  const metadata=await fetcher('http://metadata.google.internal/computeMetadata/v1/instance/network-interfaces/0/ip',{
    headers:{'Metadata-Flavor':'Google'},redirect:'error',signal:AbortSignal.timeout(5000)});
  const ip=(await metadata.text()).trim(),octets=ip.split('.').map(Number);
  if(!metadata.ok||isIP(ip)!==4||!(octets[0]===10||octets[0]===172&&octets[1]>=16&&octets[1]<=31||octets[0]===192&&octets[1]===168))throw Error('Worker private address is unavailable.');
  const token=await credential.getAccessToken(),headers={Authorization:`Bearer ${token.access_token}`,'Content-Type':'application/json'};
  const base=`https://dns.googleapis.com/dns/v1/projects/${project}/managedZones/${zone}`,name=`${hostname}.`;
  const current=await fetcher(`${base}/rrsets?${new URLSearchParams({name,type:'A'})}`,{headers,redirect:'error',signal:AbortSignal.timeout(15000)});
  if(!current.ok)throw Error('Worker endpoint lookup failed.');
  const body=await current.json() as {rrsets?:{name:string;type:string;ttl:number;rrdatas:string[]}[]};
  const records=body.rrsets||[];
  if(records.length>1||records.some(record=>record.name!==name||record.type!=='A'))throw Error('Unexpected worker discovery record.');
  if(records.length===1&&records[0].rrdatas.length===1&&records[0].rrdatas[0]===ip)return;
  const result=await fetcher(`${base}/changes`,{method:'POST',headers,redirect:'error',signal:AbortSignal.timeout(15000),
    body:JSON.stringify({additions:[{name,type:'A',ttl:10,rrdatas:[ip]}],...(records.length?{deletions:records}:{})})});
  if(!result.ok)throw Error('Worker endpoint publication failed.');
}
