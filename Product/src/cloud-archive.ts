import {createHash} from 'node:crypto';
import {Readable,Transform} from 'node:stream';
import {pipeline} from 'node:stream/promises';
import {getStorage} from 'firebase-admin/storage';
import type {App} from 'firebase-admin/app';
import {maxMediaBytes} from './media.ts';
import {backupObjectPattern,validateCloudManifest} from './cloud-backup.ts';
import type {BackupArchive,BackupObject,BackupMedia,CloudBackupManifest} from './cloud-backup.ts';

export class CloudArchive implements BackupArchive {
  private readonly media;
  private readonly archive;
  constructor(app:App,mediaBucket:string,archiveBucket:string) {
    const valid=(name:string)=>/^[a-z0-9][a-z0-9._-]{1,220}[a-z0-9]$/.test(name);
    if(!valid(mediaBucket)||!valid(archiveBucket)||mediaBucket===archiveBucket)throw Error('Separate private media and archive buckets are required.');
    const storage=getStorage(app);this.media=storage.bucket(mediaBucket);this.archive=storage.bucket(archiveBucket);
  }
  async putDatabase(object:string,input:Readable):Promise<BackupObject> {
    if(!backupObjectPattern.test(object))throw Error('Invalid archive object.');
    const file=this.archive.file(object),hash=createHash('sha256');let size=0;
    const hashing=new Transform({transform(chunk,_encoding,done){hash.update(chunk);size+=chunk.length;done(null,chunk);}});
    await pipeline(input,hashing,file.createWriteStream({resumable:true,validation:'crc32c',preconditionOpts:{ifGenerationMatch:0},
      metadata:{contentType:'application/octet-stream',cacheControl:'private, no-store'}}));
    const [metadata]=await file.getMetadata();if(!metadata.generation||Number(metadata.size)!==size)throw Error('Archive upload could not be confirmed.');
    return {object,generation:String(metadata.generation),sha256:hash.digest('hex'),sizeBytes:size};
  }
  async readDatabase(entry:BackupObject):Promise<Readable> {
    if(!backupObjectPattern.test(entry.object)||!/^\d+$/.test(entry.generation))throw Error('Invalid archive object.');
    return this.archive.file(entry.object,{generation:entry.generation}).createReadStream({validation:'crc32c'});
  }
  async archiveMedia():Promise<BackupMedia[]> {
    const entries:BackupMedia[]=[];let pageToken:string|undefined;
    do {
      const [files,next]=await this.media.getFiles({prefix:'media/',autoPaginate:false,maxResults:500,pageToken});
      for(const source of files) {
        const storageKey=source.name.slice('media/'.length);if(!/^[a-f0-9]{64}\.(source|mp3|ogg)$/.test(storageKey))continue;
        const metadata=source.metadata.generation?source.metadata:(await source.getMetadata())[0];
        const sizeBytes=Number(metadata.size),sha256=storageKey.split('.')[0];
        if(!metadata.generation||!metadata.crc32c||!Number.isSafeInteger(sizeBytes)||sizeBytes<1||sizeBytes>maxMediaBytes)throw Error('Invalid source media object.');
        const target=this.archive.file(`media/${storageKey}`);let copied=true;
        try {await this.media.file(source.name,{generation:String(metadata.generation)}).copy(target,{preconditionOpts:{ifGenerationMatch:0}});}
        catch(error){if(Number((error as {code?:number}).code)!==412)throw error;copied=false;}
        const [saved]=await target.getMetadata();
        if(!saved.generation||Number(saved.size)!==sizeBytes||saved.crc32c!==metadata.crc32c)throw Error('Archived media differs from source.');
        const entry={storageKey,sha256,sizeBytes,generation:String(saved.generation)};
        if(copied){const bytes=await this.readMedia(entry);if(createHash('sha256').update(bytes).digest('hex')!==sha256)throw Error('New archive media checksum mismatch.');}
        entries.push(entry);
      }
      pageToken=(next as {pageToken?:string}|undefined)?.pageToken;
    } while(pageToken);
    return entries.sort((a,b)=>a.storageKey.localeCompare(b.storageKey));
  }
  async readMedia(entry:BackupMedia):Promise<Buffer> {
    if(!/^[a-f0-9]{64}\.(source|mp3|ogg)$/.test(entry.storageKey)||!/^\d+$/.test(entry.generation))throw Error('Invalid archived media reference.');
    const file=this.archive.file(`media/${entry.storageKey}`,{generation:entry.generation}),[metadata]=await file.getMetadata();
    if(Number(metadata.size)!==entry.sizeBytes||Number(metadata.size)>maxMediaBytes)throw Error('Archived media size mismatch.');
    const [bytes]=await file.download({validation:'crc32c'});
    if(bytes.length!==entry.sizeBytes||createHash('sha256').update(bytes).digest('hex')!==entry.sha256)throw Error('Archived media checksum mismatch.');
    return bytes;
  }
  async putManifest(name:string,manifest:CloudBackupManifest):Promise<void> {
    validateCloudManifest(manifest);if(name!==`${manifest.database.object}.json`)throw Error('Invalid manifest name.');
    await this.archive.file(name).save(JSON.stringify(manifest),{resumable:false,validation:'crc32c',preconditionOpts:{ifGenerationMatch:0},
      metadata:{contentType:'application/json',cacheControl:'private, no-store'}});
  }
  async getManifest(name:string):Promise<CloudBackupManifest> {
    if(!name.endsWith('.json')||!backupObjectPattern.test(name.slice(0,-5)))throw Error('Invalid manifest name.');
    const file=this.archive.file(name),[metadata]=await file.getMetadata();
    if(!metadata.generation||Number(metadata.size)>16*1024*1024)throw Error('Invalid manifest size.');
    const [bytes]=await this.archive.file(name,{generation:String(metadata.generation)}).download({validation:'crc32c'});
    const value=JSON.parse(bytes.toString('utf8')) as CloudBackupManifest;validateCloudManifest(value);return value;
  }
  async latestManifest():Promise<CloudBackupManifest|undefined> {
    let latest:string|undefined,pageToken:string|undefined;
    do {
      const [files,next]=await this.archive.getFiles({prefix:'backups/',autoPaginate:false,maxResults:500,pageToken});
      for(const file of files)if(file.name.endsWith('.json')&&backupObjectPattern.test(file.name.slice(0,-5))&&(!latest||file.name>latest))latest=file.name;
      pageToken=(next as {pageToken?:string}|undefined)?.pageToken;
    } while(pageToken);
    return latest?this.getManifest(latest):undefined;
  }
}
