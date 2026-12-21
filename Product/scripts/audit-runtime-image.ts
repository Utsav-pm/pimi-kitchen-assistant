import {execFileSync} from 'node:child_process';
import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {resolve} from 'node:path';
import {loadEnvironment,privateDirectory,Settings} from '../src/config.ts';

const image=process.argv[2];if(!image||!/^[a-zA-Z0-9./:@_-]+$/.test(image))throw Error('Specify the built runtime image.');
const inspection=`const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');const files=[];
function visit(relative){for(const name of fs.readdirSync('/app/'+relative)){const file=path.posix.join(relative,name),info=fs.lstatSync('/app/'+file);if(info.isSymbolicLink())throw Error('Unexpected application symlink');if(info.isDirectory())visit(file);else files.push({path:file,sha256:crypto.createHash('sha256').update(fs.readFileSync('/app/'+file)).digest('hex')});}}
visit('src');visit('migrations');for(const file of ['package.json','package-lock.json'])files.push({path:file,sha256:crypto.createHash('sha256').update(fs.readFileSync('/app/'+file)).digest('hex')});
console.log(JSON.stringify({user:process.getuid(),node:process.version,architecture:process.arch,top:fs.readdirSync('/app').sort(),files}));`;
const result=JSON.parse(execFileSync(process.execPath,['scripts/container-runtime.ts','docker','run','--rm','--network','none','--platform','linux/amd64',
  '--entrypoint','node',image,'-e',inspection],{encoding:'utf8',stdio:['ignore','pipe','pipe'],timeout:60000}));
const expected=['migrations','node_modules','package-lock.json','package.json','src'];
if(result.user===0||result.architecture!=='x64'||JSON.stringify(result.top)!==JSON.stringify(expected))throw Error('Runtime image boundary check failed.');
loadEnvironment();const settings=new Settings(privateDirectory()),data=settings.read();
const secrets=[data.verifyToken,data.appSecret,data.accessToken,data.azureApiKey,data.elevenApiKey,process.env.META_APP_SECRET,process.env.WHATSAPP_ACCESS_TOKEN];
try {secrets.push(decodeURIComponent(new URL(settings.databaseUrl()).password));}catch{/* No database credential to compare. */}
for(const file of result.files as {path:string;sha256:string}[]) {
  if(!/^(src\/[^.][\w/.-]+\.ts|migrations\/[^.][\w.-]+\.sql|package(?:-lock)?\.json)$/.test(file.path)||file.path.includes('..'))throw Error('Unexpected image application path.');
  const bytes=readFileSync(resolve(file.path));
  if(createHash('sha256').update(bytes).digest('hex')!==file.sha256)throw Error('Image source does not match current files.');
  const text=bytes.toString('utf8');if(secrets.some(value=>typeof value==='string'&&value.length>=12&&text.includes(value)))throw Error('Known private credential found in build sources.');
}
console.log(JSON.stringify({runtimeImageVerified:true,nonRoot:true,architecture:result.architecture,node:result.node,
  applicationFilesMatched:result.files.length,privateConfigurationAndResearchExcluded:true,knownProviderCredentialsAbsent:true},null,2));
