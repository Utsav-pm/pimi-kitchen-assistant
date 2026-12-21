import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {execFileSync} from 'node:child_process';
import {saveVideo,recipeVideoEvidence,loadMedia} from '../src/media.ts';

test('uploaded MP4 evidence retains the original hash, samples frames and extracts audio locally',async t=>{
  const root=mkdtempSync(join(tmpdir(),'pimi-video-'));t.after(()=>rmSync(root,{recursive:true,force:true}));const input=join(root,'fixture.mp4');
  execFileSync('ffmpeg',['-nostdin','-v','error','-f','lavfi','-i','color=c=red:s=64x64:d=2','-f','lavfi','-i','sine=frequency=440:duration=2','-c:v','libx264','-threads','1','-pix_fmt','yuv420p','-c:a','aac','-shortest',input]);
  const bytes=readFileSync(input),file=await saveVideo(bytes,'video/mp4',root),evidence=await recipeVideoEvidence(file,root);
  assert.deepEqual(await loadMedia(file,root),bytes);assert.ok(evidence.durationSeconds>=2);assert.equal(evidence.frames.length,3);assert.ok(evidence.audio);assert.equal(evidence.audio.mimeType,'audio/ogg');
  for(const frame of evidence.frames){assert.equal(frame.file.mimeType,'image/png');assert.ok((await loadMedia(frame.file,root)).subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10])));assert.ok(frame.atSeconds<evidence.videoDurationSeconds);}
});

test('a silent video yields visual samples with no fabricated audio track',async t=>{
  const root=mkdtempSync(join(tmpdir(),'pimi-video-'));t.after(()=>rmSync(root,{recursive:true,force:true}));const input=join(root,'silent.mp4');
  execFileSync('ffmpeg',['-nostdin','-v','error','-f','lavfi','-i','color=c=blue:s=64x64:d=1','-c:v','libx264','-threads','1','-pix_fmt','yuv420p',input]);
  const file=await saveVideo(readFileSync(input),'video/mp4',root),evidence=await recipeVideoEvidence(file,root);assert.equal(evidence.hasAudio,false);assert.equal(evidence.audio,null);assert.equal(evidence.frames.length,3);
});

test('invalid or overlong uploaded videos are rejected rather than silently truncated',async t=>{
  const root=mkdtempSync(join(tmpdir(),'pimi-video-'));t.after(()=>rmSync(root,{recursive:true,force:true}));await assert.rejects(saveVideo(Buffer.from('not a video'),'video/mp4',root),/invalid_recipe_video/);
  const input=join(root,'long.mp4');execFileSync('ffmpeg',['-nostdin','-v','error','-f','lavfi','-i','color=c=black:s=16x16:r=1:d=301','-c:v','libx264','-threads','1','-pix_fmt','yuv420p',input]);
  await assert.rejects(saveVideo(readFileSync(input),'video/mp4',root),/recipe_video_limits/);
});

test('low-frame-rate recipe videos do not lose all evidence by seeking beyond the final frame',async t=>{
  const root=mkdtempSync(join(tmpdir(),'pimi-video-'));t.after(()=>rmSync(root,{recursive:true,force:true}));const input=join(root,'low-fps.mp4');
  execFileSync('ffmpeg',['-nostdin','-v','error','-f','lavfi','-i','color=c=white:s=64x64:r=2:d=3','-f','lavfi','-i','sine=frequency=440:duration=3','-c:v','libx264','-threads','1','-pix_fmt','yuv420p','-c:a','aac','-shortest',input]);
  const file=await saveVideo(readFileSync(input),'video/mp4',root),evidence=await recipeVideoEvidence(file,root);assert.equal(evidence.frameRate,2);assert.equal(evidence.frames.length,3);assert.ok(evidence.audio);assert.equal(evidence.unavailableFrames,0);
});
