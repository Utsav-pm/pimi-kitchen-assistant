// Read-only verification. Never print review bodies, personal transcripts, audio bytes or configuration.
import { loadEnvironment,privateDirectory,Settings } from '../src/config.ts';
import { databaseClient } from '../src/postgres.ts';
import { loadReviewData } from '../src/review-data.ts';
import { projectReview,reviewFilters,reviewRef } from '../src/review.ts';
import { readMedia } from '../src/media.ts';
import type { ReviewView } from '../src/review.ts';
loadEnvironment();const settings=new Settings(privateDirectory()),client=databaseClient(settings.databaseUrl());
const tables=['messages','outbound_operations','model_runs','message_artifacts','kitchen_records'];
async function counts(){const out:Record<string,number>={};for(const name of tables)out[name]=(await client.query(`SELECT count(*)::int n FROM ${name}`)).rows[0].n;return out;}
try {
  console.log(JSON.stringify({at:new Date().toISOString(),step:'private_review_verification_started'}));
  await client.connect();
  const homes=(await client.query(`SELECT h.household_id FROM household_memberships h JOIN participants p ON p.id=h.participant_id
    WHERE h.role='owner' AND h.active AND p.channel_identity=$1 ORDER BY h.household_id`,[settings.config().allowedSenders[0]])).rows;
  if(!homes.length)throw new Error('No configured owner household.');
  const before=await counts(),data=await loadReviewData(settings.databaseUrl(),homes[0].household_id);
  console.log(JSON.stringify({at:new Date().toISOString(),step:'household_evidence_loaded',messages:data.messages.length,artifacts:data.artifacts.length}));
  const view=projectReview(data,reviewFilters(new URLSearchParams({limit:'200'})));
  const serialized=JSON.stringify(view);
  const secrets=[settings.config().accessToken,settings.config().appSecret,settings.config().verifyToken,settings.azure().apiKey,settings.voice().apiKey].filter(s=>s.length>=8);
  if(secrets.some(value=>serialized.includes(value)))throw new Error('Configuration secret appeared in review.');
  let verifiedAudio=0;
  for(const a of data.artifacts.filter(a=>a.storage_key)){
    readMedia({storageKey:a.storage_key,sha256:a.sha256,sizeBytes:Number(a.size_bytes),mimeType:a.mime_type,durationSeconds:Number(a.duration_seconds)});verifiedAudio++;
  }
  let httpChecked=false;
  if(process.argv.includes('--http')){
    const base='http://127.0.0.1:3181',query=new URLSearchParams({household:view.household,limit:'200'});
    const page=await fetch(`${base}/review?${query}`),html=await page.text();
    if(page.status!==200 || !html.includes('Owner review') || secrets.some(s=>html.includes(s)))throw new Error('Private page check failed.');
    const response=await fetch(`${base}/review/export?${query}`),exported=await response.json() as ReviewView;
    if(response.status!==200 || exported.messages.length!==view.messages.length || !response.headers.get('content-disposition')?.includes('attachment'))throw new Error('Export check failed.');
    if((await fetch(`${base}/review?household=${reviewRef('household','not-owned')}`)).status!==403)throw new Error('Household authorization check failed.');
    if((await fetch('http://127.0.0.1:3180/review')).status!==404)throw new Error('Review exposed on public listener.');
    const a=data.artifacts.find(a=>a.storage_key);
    if(a){
      const url=`${base}/review/audio?${new URLSearchParams({household:view.household,artifact:reviewRef('artifact',a.id)})}`;
      const media=await fetch(url,{headers:{Range:'bytes=0-31'}});
      const bytes=readMedia({storageKey:a.storage_key,sha256:a.sha256,sizeBytes:Number(a.size_bytes),mimeType:a.mime_type,durationSeconds:Number(a.duration_seconds)});
      if(media.status!==206 || !Buffer.from(await media.arrayBuffer()).equals(bytes.subarray(0,32)))throw new Error('Audio range check failed.');
    }
    httpChecked=true;
  }
  const after=await counts();
  console.log(JSON.stringify({at:new Date().toISOString(),reviewMessages:view.messages.length,matchingMessages:view.coverage.matchingMessages,
    linkedChanges:view.changes.length,linkedState:view.records.length,verifiedAudioArtifacts:verifiedAudio,truncatedTables:view.coverage.truncatedTables,
    historicalPolicyVisible:view.records.some(r=>r.kind==='shopping' && r.baselineMode!==view.currentRules.inventoryBaselineMode),
    postCutoffSendVisible:view.records.some(r=>r.kind==='check' && r.finalSend?.afterCutoff===true),fullCostUnknown:view.usage.totalCost===null,
    configurationSecretsExcluded:true,businessCountsUnchanged:JSON.stringify(before)===JSON.stringify(after),httpChecked}));
} catch {console.error('Private review verification failed; inspect the implementation without printing private evidence.');process.exitCode=1;}
finally {await client.end().catch(()=>{});}
