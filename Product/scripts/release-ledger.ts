// Release versions and the Test → GitHub → Jio order (owner rule, 5 November 2026).
// Pure logic: the ledger is stored privately in Google Cloud and mirrored to RELEASES.md.
// Never holds secrets, phone numbers or runtime data.

export type CopyName='test'|'jio';
export type Rollback={copy:CopyName;at:string;from:string;to:string};
export type Release={
  version:string;release:number;name:string;major:boolean;commit:string;tag:string;image:string;deployedBy:string;
  testPublishedAt:string;testDeployedAt?:string;abandoned?:boolean;result?:{passed:boolean;recordedAt:string};githubAt?:string;jioDeployedAt?:string;
};
export type Ledger={schema:1;releases:Release[];current:{test:string|null;jio:string|null};rollbacks:Rollback[]};

const versionPattern=/^v(\d{1,3})\.(\d{2})$/;
export function parseVersion(value:string){
  const m=versionPattern.exec(value);if(!m)throw Error(`Invalid version "${value}"; use vMAJOR.MINOR with two minor digits, e.g. v1.04.`);
  const major=Number(m[1]),minor=Number(m[2]);if(major<1)throw Error('Major version starts at 1.');return {major,minor};
}
export function formatVersion(major:number,minor:number){
  if(!Number.isInteger(major)||major<1||!Number.isInteger(minor)||minor<0||minor>99)throw Error('Version out of range.');
  return `v${major}.${String(minor).padStart(2,'0')}`;
}
export function label(r:Pick<Release,'version'|'release'|'name'>){return `${r.version} · #${r.release} · "${r.name}"`;}

export function baselineLedger(input:{image:string;commit:string;deployedAt:string;githubAt:string}):Ledger{
  const release:Release={version:'v1.00',release:1,name:'Baseline before versioning',major:true,commit:input.commit,tag:'v1.00',image:input.image,
    deployedBy:'baseline',testPublishedAt:input.deployedAt,testDeployedAt:input.deployedAt,githubAt:input.githubAt};
  return validate({schema:1,releases:[release],current:{test:'v1.00',jio:null},rollbacks:[]});
}

export function validate(ledger:Ledger):Ledger{
  if(!ledger||ledger.schema!==1||!Array.isArray(ledger.releases)||!ledger.current||!Array.isArray(ledger.rollbacks))throw Error('Unreadable release ledger.');
  const seen=new Set<string>();
  ledger.releases.forEach((r,i)=>{parseVersion(r.version);if(seen.has(r.version))throw Error('Duplicate version in ledger.');seen.add(r.version);
    if(r.release!==i+1)throw Error('Release numbers must count 1, 2, 3… without gaps.');
    if(i>0&&compare(r.version,ledger.releases[i-1].version)<=0)throw Error('Versions must increase.');});
  for(const copy of ['test','jio'] as const){const v=ledger.current[copy];if(v!==null&&!seen.has(v))throw Error(`Current ${copy} version is not in the ledger.`);}
  return ledger;
}
export function compare(a:string,b:string){const x=parseVersion(a),y=parseVersion(b);return x.major-y.major||x.minor-y.minor;}
export function find(ledger:Ledger,version:string){const r=ledger.releases.find(r=>r.version===version);if(!r)throw Error(`Version ${version} is not in the release ledger.`);return r;}

export function nextVersion(ledger:Ledger,major:boolean){
  const last=ledger.releases.at(-1);if(!last)return formatVersion(1,0);
  const v=parseVersion(last.version);
  if(major)return formatVersion(v.major+1,0);
  if(v.minor>=99)throw Error('Minor numbers are used up for this major version; this release must be a major change.');
  return formatVersion(v.major,v.minor+1);
}

const nameOk=(n:string)=>typeof n==='string'&&n.trim().length>=2&&n.trim().length<=40&&!/["\n\r`|]/.test(n);
// Deploy to Test, step 1: reserve the next number before the image is installed.
export function allocateTestRelease(ledger:Ledger,input:{name:string;major:boolean;commit:string;image:string;deployedBy:string;at:string;replaceUntested?:boolean}){
  const next=structuredClone(validate(ledger));
  if(!nameOk(input.name))throw Error('Give the version a short name (2–40 characters, no quotes).');
  if(!/^[0-9a-f]{40}$/.test(input.commit))throw Error('A full Git commit is required.');
  if(!/@sha256:[a-f0-9]{64}$/.test(input.image))throw Error('A pinned image digest is required.');
  const pending=next.releases.find(r=>!r.testDeployedAt&&!r.abandoned);
  if(pending)throw Error(`${label(pending)} was prepared for Test but not installed; finish or abandon it first.`);
  const onTest=next.current.test?find(next,next.current.test):undefined;
  if(onTest&&!onTest.result&&onTest.version!=='v1.00'&&!input.replaceUntested)
    throw Error(`${label(onTest)} is on Test without a recorded test result (deployed by ${onTest.deployedBy}); the owner must confirm replacing it.`);
  const version=nextVersion(next,input.major);
  const release:Release={version,release:next.releases.length+1,name:input.name.trim(),major:input.major,commit:input.commit,tag:version,image:input.image,deployedBy:input.deployedBy,testPublishedAt:input.at};
  next.releases.push(release);return {ledger:validate(next),release};
}
export function abandonPrepared(ledger:Ledger,version:string){
  const next=structuredClone(validate(ledger)),r=find(next,version);
  if(r.testDeployedAt||r.abandoned||next.releases.at(-1)!==r)throw Error('Only the newest prepared, never-installed version can be abandoned.');
  // Keep the number used (never reused): record it as failed without installation.
  r.abandoned=true;return validate(next);
}
export function markTestDeployed(ledger:Ledger,version:string,at:string){
  const next=structuredClone(validate(ledger)),r=find(next,version);
  if(r.testDeployedAt||r.abandoned)throw Error(`${version} is already installed or abandoned.`);
  r.testDeployedAt=at;next.current.test=version;return validate(next);
}
// The owner's answer to "Have you done the human testing on vX.XX, and did it pass?"
export function recordResult(ledger:Ledger,version:string,passed:boolean,at:string){
  const next=structuredClone(validate(ledger)),r=find(next,version);
  if(next.current.test!==version||!r.testDeployedAt)throw Error(`${version} is not the version currently on Test.`);
  if(r.result)throw Error(`${version} already has a recorded test result.`);
  r.result={passed,recordedAt:at};return validate(next);
}
export function recordGitHub(ledger:Ledger,version:string,at:string){
  const next=structuredClone(validate(ledger)),r=find(next,version);
  if(r.result?.passed!==true)throw Error(`${version} can be saved to GitHub only after the owner records a passed test.`);
  if(!r.githubAt)r.githubAt=at;return validate(next);
}

export type JioChecks={testImage:string;testHealthy:boolean;jioHealthy:boolean;jioUnfinished:boolean;onGitHubMain:boolean};
export function jioBlockers(ledger:Ledger,version:string,checks:JioChecks):string[]{
  const r=ledger.releases.find(r=>r.version===version);if(!r)return [`${version} is not in the release ledger.`];
  const out:string[]=[];
  if(ledger.current.test!==version)out.push(`${version} is not the version currently on Test (Test has ${ledger.current.test}).`);
  if(checks.testImage!==r.image)out.push('Test is not running the recorded image of this version.');
  if(r.result?.passed!==true)out.push(`The owner's passed human test is not recorded for ${version}.`);
  if(!r.githubAt||!checks.onGitHubMain)out.push(`${version} is not saved on GitHub main.`);
  if(!checks.testHealthy)out.push('Test health check is not green.');
  if(!checks.jioHealthy)out.push('Jio health check is not green.');
  if(checks.jioUnfinished)out.push('Jio has an unfinished change.');
  if(ledger.current.jio&&compare(version,ledger.current.jio)<=0)out.push(`Jio already has ${ledger.current.jio}; use rollback to go back.`);
  return out;
}
export function markJioDeployed(ledger:Ledger,version:string,at:string){
  const next=structuredClone(validate(ledger)),r=find(next,version);
  if(r.result?.passed!==true||!r.githubAt)throw Error('Only a passed, GitHub-saved version can be recorded on Jio.');
  r.jioDeployedAt=r.jioDeployedAt||at;next.current.jio=version;return validate(next);
}
export function rollbackTarget(ledger:Ledger,copy:CopyName,previousImage:string|undefined){
  const current=ledger.current[copy];if(!current)throw Error(`No version is recorded on ${copy}.`);
  const target=[...ledger.releases].reverse().find(r=>r.image===previousImage&&r.version!==current&&(copy==='test'?!!r.testDeployedAt:!!r.jioDeployedAt));
  if(!target)throw Error(`The previous ${copy} image is not a recorded version; inspect before rolling back.`);
  return target.version;
}
export function recordRollback(ledger:Ledger,copy:CopyName,to:string,at:string){
  const next=structuredClone(validate(ledger)),from=next.current[copy];find(next,to);
  if(!from)throw Error(`No version is recorded on ${copy}.`);
  next.rollbacks.push({copy,at,from,to});next.current[copy]=to;return validate(next);
}

const day=(v?:string)=>v?v.slice(0,16).replace('T',' ')+' UTC':'—';
export function renderReleases(ledger:Ledger):string{
  validate(ledger);
  const status=(r:Release)=>r.abandoned?'abandoned':r.result?(r.result.passed?'passed':'failed'):r.testDeployedAt?'testing':'prepared';
  const rows=[...ledger.releases].reverse().map(r=>`| ${r.version} | #${r.release} | ${r.name} | \`${r.commit.slice(0,7)}\` | ${day(r.testDeployedAt)} | ${status(r)} | ${day(r.githubAt)} | ${day(r.jioDeployedAt)} |`);
  const rollbacks=ledger.rollbacks.length?ledger.rollbacks.map(b=>`- ${day(b.at)}: ${b.copy} ${b.from} → ${b.to}`).join('\n'):'- None.';
  return `# Pimi releases

Mirror of the private release ledger in Google Cloud (authoritative). Rules: [release process](../AGENTS.md#release-process--two-pimi-copies-versions-and-order--owner-direction-5-november-2026). Regenerate with \`node scripts/cloud-live.ts releases --copy test --write\`; do not hand-edit rows.

**Test: ${ledger.current.test??'—'} · Jio: ${ledger.current.jio??'—'}**

| Version | Release | Name | Commit | On Test | Human test | On GitHub | On Jio |
| --- | --- | --- | --- | --- | --- | --- | --- |
${rows.join('\n')}

## Rollbacks

${rollbacks}
`;
}
