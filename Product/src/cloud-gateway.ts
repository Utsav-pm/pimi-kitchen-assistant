import {Agent,request as httpsRequest} from 'node:https';
import type {IncomingHttpHeaders,IncomingMessage,ServerResponse} from 'node:http';
import {answer} from './webhook.ts';
import type {InternalTlsBundle} from './internal-tls.ts';

const hopByHop=new Set(['connection','keep-alive','proxy-authenticate','proxy-authorization','te','trailer','transfer-encoding','upgrade']);
function forwardedHeaders(headers:IncomingHttpHeaders):IncomingHttpHeaders {
  const omit=new Set([...hopByHop,...String(headers.connection||'').split(',').map(value=>value.trim().toLowerCase())]);
  return Object.fromEntries(Object.entries(headers).filter(([key])=>!omit.has(key)&&key!=='host'&&!key.startsWith('x-pimi-')));
}
export class CloudGateway {
  private readonly backend:URL;
  private readonly agent:Agent;
  private readonly serverName:string;
  private readonly publicHost?:string;
  constructor(backend:string,tls:InternalTlsBundle,publicOrigin?:string) {
    const url=new URL(backend);
    if(url.protocol!=='https:'||url.username||url.password||url.pathname!=='/'||url.search||url.hash||
      !(url.hostname==='127.0.0.1'||/^[a-z0-9-]+\.pimi\.internal$/.test(url.hostname)))throw Error('A private HTTPS worker endpoint is required.');
    this.backend=url;
    if(publicOrigin){const origin=new URL(publicOrigin);if(origin.protocol!=='https:'||origin.username||origin.password||origin.pathname!=='/'||origin.search||origin.hash)throw Error('Invalid gateway public origin.');this.publicHost=origin.host;}
    this.serverName=tls.serverName;
    this.agent=new Agent({ca:tls.ca,cert:tls.cert,key:tls.key,servername:tls.serverName,rejectUnauthorized:true,minVersion:'TLSv1.2',keepAlive:true,maxSockets:32});
  }
  handle(request:IncomingMessage,response:ServerResponse):void {
    if(!request.url?.startsWith('/')||request.url.startsWith('//')){answer(response,400,'Invalid request target');return;}
    if(!['GET','POST','HEAD'].includes(request.method||'')){answer(response,405,'Method not allowed');return;}
    if(!request.headers.host){answer(response,400,'Missing request host');return;}
    if(Number(request.headers['content-length'])>1048576){answer(response,413,'Payload too large');return;}
    const headers=forwardedHeaders(request.headers);
    // Hosting rewrites Host to the Run backend. Accept only the configured
    // canonical forwarded host, never arbitrary proxy header values. This is
    // routing context, not authentication: worker sessions and CSRF still apply.
    headers['x-pimi-original-host']=this.publicHost&&request.headers['x-forwarded-host']===this.publicHost?this.publicHost:request.headers.host;
    let tooLarge=false,size=0;
    const upstream=httpsRequest(this.backend,{agent:this.agent,servername:this.serverName,method:request.method,path:request.url,headers},backend=>{
      const returned=forwardedHeaders(backend.headers);
      response.writeHead(backend.statusCode||502,returned);backend.pipe(response);
      backend.once('end',()=>clearTimeout(deadline));backend.once('error',()=>{clearTimeout(deadline);response.destroy();});
    });
    const deadline=setTimeout(()=>upstream.destroy(Error('Worker request deadline exceeded.')),55000);
    upstream.once('error',()=>{
      clearTimeout(deadline);if(tooLarge)return;
      if(!response.headersSent)answer(response,503,'Worker temporarily unavailable');else response.destroy();
    });
    request.on('data',chunk=>{
      size+=chunk.length;if(size<=1048576||tooLarge)return;
      tooLarge=true;request.unpipe(upstream);upstream.destroy();
      if(!response.headersSent){response.setHeader('Connection','close');response.writeHead(413,{'Content-Type':'text/plain','Cache-Control':'no-store'});response.end('Payload too large',()=>request.destroy());}
    });
    request.once('aborted',()=>{clearTimeout(deadline);upstream.destroy();});
    response.once('close',()=>{clearTimeout(deadline);if(!response.writableFinished)upstream.destroy();});
    request.pipe(upstream);
  }
  close():void {this.agent.destroy();}
}
