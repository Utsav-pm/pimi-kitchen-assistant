import {readFileSync,statSync} from 'node:fs';
import {isAbsolute} from 'node:path';
import {createSecureContext,TLSSocket} from 'node:tls';
import type {IncomingMessage} from 'node:http';

export type InternalTlsBundle={ca:string;cert:string;key:string;serverName:string};
export function restoreGatewayContext(request:IncomingMessage):boolean {
  const socket=request.socket;
  if(!(socket instanceof TLSSocket)||!socket.authorized||socket.getPeerCertificate().subject?.CN!=='pimi-gateway')return false;
  const host=request.headers['x-pimi-original-host'];if(typeof host!=='string'||!host)return false;
  request.headers.host=host;delete request.headers['x-pimi-original-host'];return true;
}
export function readInternalTls(path:string):InternalTlsBundle {
  if(!isAbsolute(path)||statSync(path).size>100000)throw Error('Invalid TLS bundle path or size.');
  return parseInternalTls(readFileSync(path,'utf8'));
}
export function parseInternalTls(value:string):InternalTlsBundle {
  if(Buffer.byteLength(value)>100000)throw Error('Invalid TLS bundle size.');
  const bundle=JSON.parse(value) as InternalTlsBundle;
  if(!bundle||typeof bundle.ca!=='string'||typeof bundle.cert!=='string'||typeof bundle.key!=='string'||
    !/^[a-z0-9-]+\.pimi\.internal$/.test(bundle.serverName))throw Error('Invalid internal TLS configuration.');
  try {createSecureContext({ca:bundle.ca,cert:bundle.cert,key:bundle.key,minVersion:'TLSv1.2'});}
  catch {throw Error('Internal TLS credentials could not be validated.');}
  return bundle;
}
