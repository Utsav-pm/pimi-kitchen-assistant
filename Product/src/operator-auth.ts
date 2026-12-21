import {createHmac,randomBytes,timingSafeEqual} from 'node:crypto';
import type {IncomingMessage,ServerResponse} from 'node:http';
import type {Auth,DecodedIdToken} from 'firebase-admin/auth';
import {answer,readBody} from './webhook.ts';
import {productName} from './identity.ts';

export type OperatorIdentity=Pick<Auth,'verifyIdToken'|'verifySessionCookie'|'createSessionCookie'|'revokeRefreshTokens'>;
export type OperatorWebConfig={apiKey:string;authDomain:string;projectId:string;appId:string};
export const operatorWebSdkVersion='13.0.0';
const sessionSeconds=86400;
function equal(a:string,b:string):boolean {const x=Buffer.from(a),y=Buffer.from(b);return x.length===y.length&&timingSafeEqual(x,y);}
function session(request:IncomingMessage):string|undefined {
  const values=(request.headers.cookie||'').split(';').map(v=>v.trim()).filter(v=>v.startsWith('__session='));
  if(values.length!==1)return;
  const value=values[0].slice('__session='.length);return value&&value.length<8192?value:undefined;
}
function cookie(value:string,seconds:number):string {return `__session=${value}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${seconds}`;}

export class OperatorAuth {
  readonly origin:string;
  private readonly identity:OperatorIdentity;
  private readonly operators:Set<string>;
  private readonly web:OperatorWebConfig;
  private readonly key=randomBytes(32);
  private readonly identities=new WeakMap<IncomingMessage,Promise<DecodedIdToken|undefined>>();
  constructor(identity:OperatorIdentity,origin:string,operatorUids:string[],web:OperatorWebConfig) {
    const url=new URL(origin);
    if(url.protocol!=='https:'||url.username||url.password||url.pathname!=='/'||url.search||url.hash)throw Error('A canonical HTTPS operator origin is required.');
    if(!operatorUids.length||operatorUids.some(uid=>!uid||uid.length>128))throw Error('Explicit operator identities are required.');
    if(!/^[A-Za-z0-9_-]{20,100}$/.test(web.apiKey)||!/^[A-Za-z0-9:_-]{1,200}$/.test(web.appId)||
      !/^[a-z][a-z0-9-]{4,62}$/.test(web.projectId)||web.authDomain!==`${web.projectId}.firebaseapp.com`)throw Error('Invalid operator web configuration.');
    this.identity=identity;this.origin=url.origin;this.operators=new Set(operatorUids);this.web={...web};
  }
  private mac(value:string):string {return createHmac('sha256',this.key).update(value).digest('base64url');}
  private sameOrigin(request:IncomingMessage):boolean {
    return request.headers.origin===this.origin&&request.headers['sec-fetch-site']!=='cross-site';
  }
  private user(request:IncomingMessage):Promise<DecodedIdToken|undefined> {
    let known=this.identities.get(request);if(known)return known;
    known=(async()=>{
      const value=session(request);if(!value||value.startsWith('login.'))return;
      try {
        const user=await this.identity.verifySessionCookie(value,true);
        if(this.operators.has(user.uid)&&user.firebase?.sign_in_provider==='google.com'&&user.email_verified===true)return user;
      } catch { /* Private data remains unavailable when verification fails. */ }
    })();this.identities.set(request,known);return known;
  }
  async authorize(request:IncomingMessage):Promise<boolean> {return !!await this.user(request);}
  formCsrf(request:IncomingMessage):string {return this.mac(`form:${session(request)||''}`);}
  private loginProof(request:IncomingMessage,csrf:string):boolean {
    const parts=session(request)?.split('.');if(!parts||parts.length!==4||parts[0]!=='login')return false;
    const age=Date.now()-Number(parts[1]);
    return Number.isFinite(age)&&age>=-30000&&age<=600000&&equal(parts[2],csrf)&&equal(parts[3],this.mac(`login.${parts[1]}.${parts[2]}`));
  }
  async handle(request:IncomingMessage,response:ServerResponse):Promise<boolean> {
    const url=new URL(request.url||'/',this.origin),path=url.pathname;
    if(!['/auth/login','/auth/session','/auth/logout'].includes(path))return false;
    response.setHeader('Cache-Control','no-store');response.setHeader('X-Content-Type-Options','nosniff');
    if(url.origin!==this.origin||request.headers.host!==new URL(this.origin).host){answer(response,403,'Untrusted operator host');return true;}
    if(path==='/auth/login'&&request.method==='GET') {
      if(await this.authorize(request)){response.writeHead(303,{Location:'/'});response.end();return true;}
      const csrf=randomBytes(32).toString('base64url'),challenge=`login.${Date.now()}.${csrf}`,nonce=randomBytes(24).toString('base64url');
      response.setHeader('Set-Cookie',cookie(`${challenge}.${this.mac(challenge)}`,600));
      response.setHeader('Content-Security-Policy',`default-src 'none'; script-src 'nonce-${nonce}' https://www.gstatic.com https://apis.google.com; style-src 'unsafe-inline'; connect-src 'self' https://identitytoolkit.googleapis.com https://securetoken.googleapis.com https://${this.web.authDomain}; frame-src https://${this.web.authDomain}; base-uri 'none'; form-action 'self'; frame-ancestors 'none'`);
      response.setHeader('Referrer-Policy','same-origin');
      const config=JSON.stringify(this.web).replaceAll('<','\\u003c');
      answer(response,200,`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${productName} operator sign-in</title>
<style>body{max-width:36rem;margin:12vh auto;padding:1rem;font:18px system-ui}button{padding:.8rem 1.2rem;font:inherit}</style>
<h1>${productName}</h1><p>Sign in to the private operator console.</p><button id="login" data-csrf="${csrf}">Sign in with Google</button><p id="status" role="status"></p>
<script type="module" nonce="${nonce}">
import{initializeApp}from'https://www.gstatic.com/firebasejs/${operatorWebSdkVersion}/firebase-app.js';
import{getAuth,GoogleAuthProvider,signInWithPopup,signOut}from'https://www.gstatic.com/firebasejs/${operatorWebSdkVersion}/firebase-auth.js';
const auth=getAuth(initializeApp(${config})),button=document.querySelector('#login'),status=document.querySelector('#status');
button.onclick=async()=>{button.disabled=true;status.textContent='Signing in…';try{const result=await signInWithPopup(auth,new GoogleAuthProvider());const idToken=await result.user.getIdToken();
const response=await fetch('/auth/session',{method:'POST',credentials:'same-origin',headers:{'Content-Type':'application/json'},body:JSON.stringify({idToken,csrf:button.dataset.csrf})});
await signOut(auth);if(!response.ok)throw Error();location.assign('/');}catch{status.textContent='Sign-in was not completed or this account is not an authorized operator. Please reload and try again.';button.disabled=false;}};
</script></html>`,'text/html; charset=utf-8');return true;
    }
    if(request.method!=='POST'){answer(response,405,'Method not allowed');return true;}
    if(!this.sameOrigin(request)){answer(response,403,'Invalid origin');return true;}
    if(path==='/auth/session') {
      let body:{idToken?:string;csrf?:string};
      try {if(!String(request.headers['content-type']).startsWith('application/json'))throw Error();body=JSON.parse((await readBody(request,16384)).toString('utf8'));}
      catch {answer(response,400,'Invalid sign-in request');return true;}
      if(typeof body.csrf!=='string'||!this.loginProof(request,body.csrf)){answer(response,403,'Reload sign-in and try again');return true;}
      if(typeof body.idToken!=='string'||body.idToken.length>12000){answer(response,400,'Invalid sign-in token');return true;}
      try {
        const user=await this.identity.verifyIdToken(body.idToken,true),age=Date.now()/1000-user.auth_time;
        if(!this.operators.has(user.uid)||user.email_verified!==true||user.firebase?.sign_in_provider!=='google.com'||!Number.isFinite(age)||age< -30||age>300){answer(response,403,'A recent authorized Google sign-in is required');return true;}
        const value=await this.identity.createSessionCookie(body.idToken,{expiresIn:sessionSeconds*1000});
        response.setHeader('Set-Cookie',cookie(value,sessionSeconds));response.writeHead(204);response.end();
      } catch {answer(response,401,'Sign-in could not be verified');}
      return true;
    }
    if(path==='/auth/logout') {
      const user=await this.user(request);if(!user){answer(response,401,'Operator sign-in required');return true;}
      let csrf:string|null;
      try {csrf=new URLSearchParams((await readBody(request,2048)).toString('utf8')).get('csrf');}
      catch {answer(response,400,'Invalid logout request');return true;}
      if(!csrf||!equal(csrf,this.formCsrf(request))){answer(response,403,'Reload and try again');return true;}
      try {await this.identity.revokeRefreshTokens(user.uid);response.setHeader('Set-Cookie',cookie('',0));response.writeHead(303,{Location:'/auth/login'});response.end();}
      catch {answer(response,503,'Sign-out could not be completed; try again');}
      return true;
    }
    answer(response,405,'Method not allowed');return true;
  }
}
