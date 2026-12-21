// Runs only in the disposable test image. No host files or provider credentials.
import {execFileSync,spawnSync} from 'node:child_process';
import {mkdtempSync,mkdirSync,readdirSync,rmSync,writeFileSync,readFileSync} from 'node:fs';
import {join} from 'node:path';
import {randomBytes} from 'node:crypto';
import {userInfo} from 'node:os';
import pg from 'pg';

if(process.platform!=='linux'||process.getuid?.()===0)throw Error('Run the isolated Linux test image as its unprivileged user.');
process.umask(0o077);
const root=mkdtempSync('/tmp/pimi-tests-'),data=join(root,'postgres'),socket=join(root,'postgres-socket'),bin='/usr/lib/postgresql/18/bin';
mkdirSync(socket,{mode:0o700});
const env:NodeJS.ProcessEnv={...process.env,KITCHEN_DATA_DIR:root,KITCHEN_TEST_TMPDIR:root,KITCHEN_PG_TEST:'1',PIMI_CONTAINER_TEST:'1',PIMI_POSTGRES_BIN:bin};
const run=(name:string,args:string[])=>execFileSync(join(bin,name),args,{env,stdio:'ignore',timeout:60000});
let started=false;
try {
  run('initdb',['-D',data,'--encoding=UTF8','--locale=C','--auth-local=trust','--auth-host=scram-sha-256']);
  run('pg_ctl',['-D',data,'-o',`-p 54329 -k ${socket} -h 127.0.0.1`,'-l',join(root,'postgres.log'),'-w','start']);started=true;
  const admin=new pg.Client({host:socket,port:54329,user:userInfo().username,database:'postgres'});await admin.connect();
  const password=randomBytes(24).toString('hex');
  await admin.query(`CREATE ROLE kitchen_app LOGIN PASSWORD '${password}' NOSUPERUSER NOCREATEDB NOCREATEROLE`);
  await admin.query('CREATE DATABASE kitchen_assistant OWNER kitchen_app');await admin.end();
  const databaseUrl=`postgresql://kitchen_app:${password}@127.0.0.1:54329/kitchen_assistant`;
  env.PIMI_MEAL_TEST_DB=databaseUrl;env.PIMI_MEAL_HOUSEHOLDS='';
  writeFileSync(join(root,'settings.json'),JSON.stringify({verifyToken:'synthetic-fixture',storageBackend:'postgres',databaseUrl}),{mode:0o600});
  // adminClient uses the default port with Unix sockets; keep the test cluster's
  // normal socket name available by selecting its port explicitly in the env.
  env.PGPORT='54329';
  const typecheck=spawnSync('npm',['run','typecheck'],{env,stdio:'inherit'});
  if(typecheck.status!==0)throw Error('Container typecheck failed.');
  const selected=process.env.PIMI_TEST_FILE;
  if(selected&&!/^[a-z0-9-]+\.test\.ts$/.test(selected))throw Error('Invalid selected test file.');
  const files=readdirSync('test').filter(name=>name.endsWith('.test.ts')&&(!selected||name===selected)).map(name=>join('test',name));
  if(!files.length)throw Error('No matching test files.');
  const tests=spawnSync(process.execPath,['--test','--test-concurrency=1',...process.argv.slice(2),...files],{env,stdio:'inherit'});
  const memoryEvents=Object.fromEntries(readFileSync('/sys/fs/cgroup/memory.events','utf8').trim().split('\n').map(line=>line.split(' ')).filter(([name])=>['oom','oom_kill'].includes(name)));
  console.log(JSON.stringify({containerMemoryEvents:memoryEvents}));
  if(tests.status!==0)throw Error('Container regression tests failed.');
  console.log('Isolated Linux regression suite completed; no live providers were used.');
} finally {if(started)run('pg_ctl',['-D',data,'-m','fast','-w','stop']);rmSync(root,{recursive:true,force:true});}
