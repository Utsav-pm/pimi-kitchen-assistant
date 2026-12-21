// Dedicated local test VM. Keep even OS-default tool caches inside the approved
// Colima directory, with no host-home mounts, SSH-agent forwarding or global
// Docker-context activation.
import {execFileSync} from 'node:child_process';
import {existsSync,mkdirSync,readFileSync,writeFileSync,renameSync} from 'node:fs';
import {homedir} from 'node:os';
import {join} from 'node:path';

const home=homedir(),root=join(home,'.colima','pimi-tools'),marker=join(root,'owner.json'),mode=process.argv[2];
if(!['start','stop','status','docker'].includes(mode||''))throw Error('Choose start, stop, status or docker.');
const owner={purpose:'pimi-cloud-rehearsal',profile:'pimi'};
if(existsSync(marker)&&JSON.stringify(JSON.parse(readFileSync(marker,'utf8')))!==JSON.stringify(owner))throw Error('Container profile ownership differs.');
if(!existsSync(marker)&&existsSync(join(root,'pimi')))throw Error('An unrecognized container profile already exists.');
for(const path of [root,join(root,'home'),join(root,'cache'),join(root,'docker')])mkdirSync(path,{recursive:true,mode:0o700});
if(!existsSync(marker))writeFileSync(marker,JSON.stringify(owner)+'\n',{mode:0o600,flag:'wx'});
const dockerConfig=join(root,'docker','config.json');
const config=existsSync(dockerConfig)?JSON.parse(readFileSync(dockerConfig,'utf8')):{};
if(config.cliPluginsExtraDirs!==undefined&&!Array.isArray(config.cliPluginsExtraDirs))throw Error('Unexpected Docker plugin configuration.');
if(!config.cliPluginsExtraDirs?.includes('/opt/homebrew/lib/docker/cli-plugins')) {
  config.cliPluginsExtraDirs=[...(config.cliPluginsExtraDirs||[]),'/opt/homebrew/lib/docker/cli-plugins'];
  const temporary=`${dockerConfig}.${process.pid}.tmp`;writeFileSync(temporary,JSON.stringify(config,null,2)+'\n',{mode:0o600,flag:'wx'});renameSync(temporary,dockerConfig);
}
const inherited=Object.fromEntries(['PATH','USER','LOGNAME','SHELL','LANG','LC_ALL','TZ','TERM','HTTP_PROXY','HTTPS_PROXY','NO_PROXY','http_proxy','https_proxy','no_proxy']
  .filter(key=>process.env[key]!==undefined).map(key=>[key,process.env[key]]));
const env:NodeJS.ProcessEnv={...inherited,HOME:join(root,'home'),TMPDIR:'/private/tmp/',COLIMA_HOME:root,COLIMA_CACHE_HOME:join(root,'cache'),
  LIMA_HOME:join(root,'_lima'),DOCKER_CONFIG:join(root,'docker'),CLOUDSDK_CONFIG:join(home,'.config','gcloud','pimi-deploy')};
delete env.DOCKER_HOST;delete env.DOCKER_CONTEXT;
try {
  if(mode==='docker') {
    const result=execFileSync('docker',['context','inspect','colima-pimi'],{env,encoding:'utf8',stdio:['ignore','pipe','pipe']});
    const contexts=JSON.parse(result);
    if(contexts.length!==1||!String(contexts[0].Endpoints?.docker?.Host).startsWith(`unix://${root}/`))throw Error('Unexpected container endpoint.');
    execFileSync('docker',['--context','colima-pimi',...process.argv.slice(3)],{env,stdio:'inherit',timeout:1800000});
  } else {
    const args=mode==='start'?['start','pimi','--cpu','2','--memory','4','--disk','20','--root-disk','20','--mount','none',
      '--ssh-config=false','--activate=false','--vm-type','vz']: [mode,'--profile','pimi'];
    execFileSync('colima',args,{env,stdio:'inherit',timeout:600000});
  }
} catch {console.error('Dedicated container operation did not complete successfully.');process.exitCode=1;}
