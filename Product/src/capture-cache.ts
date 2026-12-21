import {createHash} from 'node:crypto';
import {deflateRawSync,inflateRawSync} from 'node:zlib';
import type {JournalEvent} from './journal.ts';

export type CaptureCacheSize={fields:number;jsonBytes:number;bufferBytes:number};
// Keep rarely-read provider traces losslessly available without keeping every
// historical prompt expanded in the worker heap. The database payload is never
// modified. Enumeration/JSON export/structuredClone still expose the same data.
export function cacheCapture(event:JournalEvent):{event:JournalEvent;size:CaptureCacheSize} {
  const fields=event.kind==='model_attempt'?['request']:event.kind==='model_result'?['response','agentOutput','output']:[];
  const size:CaptureCacheSize={fields:0,jsonBytes:0,bufferBytes:0},buffers=new Map<string,Uint8Array>();
  let cached=event;
  for(const field of fields) {
    const value=event[field];if(value===undefined)continue;
    const encoded=Buffer.from(JSON.stringify(value));if(encoded.length<8192)continue;
    const fingerprint=createHash('sha256').update(encoded).digest('hex');
    let packed=buffers.get(fingerprint);
    if(!packed) {
      const compressed=deflateRawSync(encoded,{level:1});
      if(compressed.length>=encoded.length*.9)continue;
      // An exact-sized allocation avoids retaining a larger compression buffer.
      packed=Uint8Array.from(compressed);buffers.set(fingerprint,packed);size.bufferBytes+=packed.byteLength;
    }
    if(cached===event)cached={...event};
    const data=packed,length=encoded.length;
    Object.defineProperty(cached,field,{enumerable:true,configurable:false,
      get:()=>JSON.parse(inflateRawSync(data,{maxOutputLength:length}).toString('utf8'))});
    size.fields++;size.jsonBytes+=length;
  }
  return {event:cached,size};
}
