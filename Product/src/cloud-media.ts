import {createHash} from 'node:crypto';
import {getStorage} from 'firebase-admin/storage';
import type {App} from 'firebase-admin/app';
import {maxMediaBytes,mediaPath,VoiceError} from './media.ts';
import type {DurableMedia,MediaFile} from './media.ts';

// Explicit immutable GCS objects; no public download tokens or FUSE semantics.
export class CloudMedia implements DurableMedia {
  private readonly bucket;
  constructor(app:App,bucket:string) {
    if(!/^[a-z0-9][a-z0-9._-]{1,220}[a-z0-9]$/.test(bucket))throw Error('Invalid private media bucket.');
    this.bucket=getStorage(app).bucket(bucket);
  }
  private name(file:MediaFile):string {mediaPath(file.storageKey);return `media/${file.storageKey}`;}
  async put(file:MediaFile,bytes:Buffer):Promise<{generation:string}> {
    if(bytes.length!==file.sizeBytes||bytes.length>maxMediaBytes||createHash('sha256').update(bytes).digest('hex')!==file.sha256)throw new VoiceError('media_checksum_mismatch');
    const object=this.bucket.file(this.name(file));
    try {
      try {await object.save(bytes,{resumable:false,validation:'crc32c',preconditionOpts:{ifGenerationMatch:0},
        metadata:{contentType:file.mimeType,cacheControl:'private, no-store',metadata:{sha256:file.sha256}}});}
      catch(error) {
        if(Number((error as {code?:number}).code)!==412)throw error;
        // A crash/retry may find the already-uploaded object. Verify the bytes,
        // not just mutable metadata, before recording the completed stage.
        await this.get(file);
      }
      const [metadata]=await object.getMetadata();
      if(!metadata.generation)throw Error('Generation unavailable.');
      return {generation:String(metadata.generation)};
    } catch(error) {if(error instanceof VoiceError)throw error;throw new VoiceError('durable_media_unavailable',503);}
  }
  async get(file:MediaFile):Promise<Buffer> {
    try {
      const name=this.name(file),object=this.bucket.file(name,file.storageGeneration?{generation:file.storageGeneration}:undefined);
      let metadata;
      try {[metadata]=await object.getMetadata();}
      catch(error) {
        // A verified restore into another bucket has new GCS generations. Keep
        // historical references unchanged and accept only identical hashed bytes.
        if(!file.storageGeneration||Number((error as {code?:number}).code)!==404)throw error;
        [metadata]=await this.bucket.file(name).getMetadata();
      }
      if(Number(metadata.size)!==file.sizeBytes||Number(metadata.size)>maxMediaBytes||!metadata.generation)throw new VoiceError('media_checksum_mismatch');
      const [bytes]=await this.bucket.file(name,{generation:String(metadata.generation)}).download({validation:'crc32c'});
      if(bytes.length!==file.sizeBytes||createHash('sha256').update(bytes).digest('hex')!==file.sha256)throw new VoiceError('media_checksum_mismatch');
      return bytes;
    } catch(error) {
      if(error instanceof VoiceError)throw error;
      if(Number((error as {code?:number}).code)===404)throw new VoiceError('media_missing');
      throw new VoiceError('durable_media_unavailable',503);
    }
  }
}
