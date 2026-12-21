// Disposable cluster only. Never starts or connects to the owner's original database.
import {mkdtempSync,mkdirSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir,userInfo} from 'node:os';
import {execFileSync,spawn} from 'node:child_process';
import {createServer} from 'node:net';
import type {AddressInfo} from 'node:net';
import pg from 'pg';
import {postgresBin} from '../src/local-database.ts';
import {Settings} from '../src/config.ts';
const root=mkdtempSync(join(tmpdir(),'pimi-pg-')),data=join(root,'cluster'),socket=join(root,'postgres-socket');mkdirSync(socket,{mode:0o700});
const listener=createServer();await new Promise<void>(r=>listener.listen(0,'127.0.0.1',r));const port=(listener.address() as AddressInfo).port;await new Promise<void>(r=>listener.close(()=>r()));
let started=false;
try{
  execFileSync(postgresBin('initdb'),['-D',data,'-A','trust','--no-locale','-E','UTF8'],{stdio:'ignore',timeout:60000});
  execFileSync(postgresBin('pg_ctl'),['-D',data,'-l',join(root,'postgres.log'),'-o',`-h 127.0.0.1 -p ${port} -k ${socket}`,'-w','start'],{stdio:'ignore',timeout:60000});started=true;
  const admin=new pg.Client({host:'127.0.0.1',port,user:userInfo().username,database:'postgres'});await admin.connect();
  await admin.query("CREATE ROLE kitchen_app LOGIN PASSWORD 'isolated-fixture' NOSUPERUSER NOCREATEDB NOCREATEROLE");await admin.query('CREATE DATABASE kitchen_assistant OWNER kitchen_app');await admin.end();
  const connection=`postgresql://kitchen_app:isolated-fixture@127.0.0.1:${port}/kitchen_assistant`;
  new Settings(root,{}).update({databaseUrl:connection,storageBackend:'postgres',azureEnabled:false,voiceEnabled:false});
  const env={...process.env,KITCHEN_DATA_DIR:root,PGPORT:String(port),KITCHEN_PG_TEST:'1',PIMI_MEAL_TEST_DB:connection,PIMI_MEAL_HOUSEHOLDS:''};
  const files=process.argv.slice(2);const args=['--test',...(files.length?files:['test/meal-postgres.test.ts'])];
  const code=await new Promise<number>(resolve=>{const child=spawn(process.execPath,args,{env,stdio:'inherit'});child.once('exit',c=>resolve(c??1));child.once('error',()=>resolve(1));});
  process.exitCode=code;
}finally{if(started)execFileSync(postgresBin('pg_ctl'),['-D',data,'-m','immediate','-w','stop'],{stdio:'ignore',timeout:30000});rmSync(root,{recursive:true,force:true});}
