// Explicit synthetic maintenance task, never a public request or live-data mode.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {rmSync} from 'node:fs';
import type {App} from 'firebase-admin/app';
import {CloudMedia} from './cloud-media.ts';
import {CloudArchive} from './cloud-archive.ts';
import {backupTarget,createCloudBackup} from './cloud-backup.ts';
import {databaseClient,PostgresStore} from './postgres.ts';
import {configureDurableMedia,mediaDirectory,mediaPath,saveMedia,loadMedia,toVoiceOgg,probeAudio} from './media.ts';

export async function checkSyntheticCloud(app:App,connection:string,bin:string,mediaBucket:string,archiveBucket:string) {
  if(process.env.PIMI_DEPLOYMENT_PURPOSE!=='synthetic'||backupTarget(connection).url.pathname!=='/kitchen_staging')throw Error('Synthetic staging target required.');
  const reader=databaseClient(connection);await reader.connect();
  try {
    const role=(await reader.query('SELECT rolsuper,rolcreatedb,rolcreaterole FROM pg_roles WHERE rolname=current_user')).rows[0];
    assert.equal(role.rolsuper,false);assert.equal(role.rolcreatedb,false);assert.equal(role.rolcreaterole,false);
    assert.equal((await reader.query('SELECT count(*)::int n FROM schema_migrations')).rows[0].n,12);
    assert.equal((await reader.query("SELECT count(*)::int n FROM pg_locks WHERE locktype='advisory' AND classid=1717103 AND objid=1 AND objsubid=2 AND granted AND database=(SELECT oid FROM pg_database WHERE datname=current_database())")).rows[0].n,1);
    let other:PostgresStore|undefined;
    try {other=await PostgresStore.open(connection);}catch {/* Expected: the running worker owns the database. */}
    if(other){await other.close();throw Error('Expected the staging worker to retain exclusive database ownership.');}
  } finally {await reader.end();}
  console.log('Synthetic check: restricted SQL and exclusive owner verified.');
  const root=mediaDirectory(),release=configureDurableMedia(root,new CloudMedia(app,mediaBucket));
  try {
    const bytes=execFileSync('ffmpeg',['-v','error','-f','lavfi','-i','sine=frequency=440:duration=1','-f','mp3','pipe:1'],{stdio:['ignore','pipe','ignore'],timeout:20000});
    const original=await saveMedia(bytes,'mp3','audio/mpeg',root);
    console.log('Synthetic check: initial durable media save verified.');
    rmSync(mediaPath(original.storageKey,root));assert.deepEqual(await loadMedia(original,root),bytes);
    console.log('Synthetic check: cold media hydration verified.');
    const duplicate=await saveMedia(bytes,'mp3','audio/mpeg',root);assert.equal(duplicate.storageGeneration,original.storageGeneration);
    console.log('Synthetic check: duplicate media upload verified.');
    const voice=await toVoiceOgg(original,root),probe=await probeAudio(mediaPath(voice.storageKey,root));
    assert.equal(probe.codec,'opus');assert.equal(probe.channels,1);
    console.log('Synthetic check: mono Opus conversion verified.');
    const archive=new CloudArchive(app,mediaBucket,archiveBucket),manifest=await createCloudBackup(connection,bin,archive);
    assert.ok(manifest.media.some(entry=>entry.storageKey===original.storageKey));assert.ok(manifest.media.some(entry=>entry.storageKey===voice.storageKey));
    console.log('Synthetic check: database and media archive verified.');
    // Repeat archive-copy preconditions under the actual restricted worker identity.
    assert.equal((await archive.archiveMedia()).length,manifest.media.length);
    return {syntheticCloudCheck:true,restrictedDatabaseRole:true,exclusiveWorkerOwnership:true,coldMediaHashVerified:true,
      duplicateUploadPreserved:true,monoOpusVerified:true,archiveRepeatVerified:true,backupTables:Object.keys(manifest.tableCounts).length,backupMedia:manifest.media.length};
  } finally {release();}
}
