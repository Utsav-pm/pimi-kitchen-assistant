// Git checks for the release order: Test builds only from a committed state;
// Jio only receives a version already merged into GitHub main.
import {execFileSync} from 'node:child_process';

export const runtimePaths=['src','migrations','package.json','package-lock.json','Dockerfile'];
export type Git=(args:string[])=>string;
export const git:Git=args=>execFileSync('git',args,{encoding:'utf8',stdio:['ignore','pipe','pipe'],timeout:120000}).trim();

export function committedRuntime(run:Git=git){
  const dirty=run(['status','--porcelain','--untracked-files=all','--',...runtimePaths]);
  if(dirty)throw Error('Commit the runtime code (src, migrations, package files, Dockerfile) locally before Deploy to Test.');
  const commit=run(['rev-parse','HEAD']);if(!/^[0-9a-f]{40}$/.test(commit))throw Error('Current Git commit unreadable.');
  return commit;
}
export function createLocalTag(version:string,name:string,commit:string,run:Git=git){
  if(run(['tag','--list',version]))throw Error(`Git tag ${version} already exists; versions are never reused.`);
  run(['tag','-a',version,'-m',`${version} ${name}`,commit]);
}
export function onGitHubMain(version:string,commit:string,run:Git=git){
  run(['fetch','--quiet','origin','main','--tags']);
  const remoteTag=run(['ls-remote','--tags','origin',`refs/tags/${version}^{}`]).split(/\s+/)[0]||run(['ls-remote','--tags','origin',`refs/tags/${version}`]).split(/\s+/)[0];
  if(remoteTag!==commit)return false;
  try{run(['merge-base','--is-ancestor',commit,'origin/main']);return true;}catch{return false;}
}
export function gitUser(run:Git=git){try{return run(['config','user.name'])||'unknown';}catch{return 'unknown';}}
