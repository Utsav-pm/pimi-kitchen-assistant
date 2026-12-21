import {execFileSync} from 'node:child_process';
import {existsSync,mkdirSync,readFileSync,readdirSync,writeFileSync} from 'node:fs';
import {homedir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {randomBytes} from 'node:crypto';
import type {InternalTlsBundle} from '../src/internal-tls.ts';

export function createInternalCertificates(directory:string,serverName='worker.pimi.internal',openssl=process.env.PIMI_OPENSSL_BIN||'openssl') {
  if(!/^[a-z0-9-]+\.pimi\.internal$/.test(serverName))throw Error('Invalid private worker name.');
  if(existsSync(directory)&&readdirSync(directory).length)throw Error('Certificate directory must be new and empty.');
  mkdirSync(directory,{recursive:true,mode:0o700});
  const previous=process.umask(0o077);
  const run=(args:string[])=>execFileSync(openssl,args,{cwd:directory,stdio:'ignore',timeout:30000});
  try {
    run(['req','-x509','-newkey','rsa:2048','-nodes','-sha256','-days','3650','-subj','/CN=Pimi private gateway CA',
      '-addext','basicConstraints=critical,CA:TRUE','-addext','keyUsage=critical,keyCertSign,cRLSign','-keyout','ca.key','-out','ca.crt']);
    for(const role of ['worker','gateway'] as const) {
      run(['req','-new','-newkey','rsa:2048','-nodes','-sha256','-subj',`/CN=pimi-${role}`,'-keyout',`${role}.key`,'-out',`${role}.csr`]);
      writeFileSync(join(directory,`${role}.ext`),`basicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature,keyEncipherment\nextendedKeyUsage=${role==='worker'?'serverAuth':'clientAuth'}\n${role==='worker'?`subjectAltName=DNS:${serverName}\n`:''}`,{mode:0o600,flag:'wx'});
      run(['x509','-req','-in',`${role}.csr`,'-CA','ca.crt','-CAkey','ca.key','-CAcreateserial','-days','365','-sha256','-extfile',`${role}.ext`,'-out',`${role}.crt`]);
      const bundle:InternalTlsBundle={ca:readFileSync(join(directory,'ca.crt'),'utf8'),cert:readFileSync(join(directory,`${role}.crt`),'utf8'),key:readFileSync(join(directory,`${role}.key`),'utf8'),serverName};
      writeFileSync(join(directory,`${role}.json`),JSON.stringify(bundle),{mode:0o600,flag:'wx'});
    }
    return {worker:join(directory,'worker.json'),gateway:join(directory,'gateway.json')};
  } finally {process.umask(previous);}
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href) {
  const root=join(homedir(),'.config','gcloud','pimi-deploy','tls',`${Date.now()}-${randomBytes(6).toString('hex')}`);
  createInternalCertificates(root,process.argv[2]||'worker.pimi.internal');
  console.log(JSON.stringify({created:true,directory:root,privateCaRetainedLocally:true}));
}
