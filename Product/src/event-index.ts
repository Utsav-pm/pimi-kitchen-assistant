import type {JournalEvent} from './journal.ts';

// Derived indexes over append-only captured evidence. PostgreSQL remains the
// authority; imports/replacements invalidate the view rather than rewriting it.
export class EventIndex {
  private readonly kinds = new Map<string,JournalEvent[]>();
  private readonly keys = new Map<string,Set<string>>();
  private readonly positions = new WeakMap<JournalEvent,number>();
  length = 0;
  first?:JournalEvent;
  last?:JournalEvent;
  append(events:readonly JournalEvent[]) {
    for(let i=this.length;i<events.length;i++) {
      const event=events[i];
      let kind=this.kinds.get(event.kind);if(!kind)this.kinds.set(event.kind,kind=[]);
      kind.push(event);this.positions.set(event,i);
      if(typeof event.key==='string') {
        let keys=this.keys.get(event.kind);if(!keys)this.keys.set(event.kind,keys=new Set());
        keys.add(event.key);
      }
    }
    this.length=events.length;this.first=events[0];this.last=events.at(-1);
  }
  ofKind(kind:string):readonly JournalEvent[] {return this.kinds.get(kind)||[];}
  ofKinds(...kinds:string[]):JournalEvent[] {
    return [...new Set(kinds)].flatMap(kind=>this.kinds.get(kind)||[]).sort((a,b)=>this.positions.get(a)!-this.positions.get(b)!);
  }
  has(kind:string,key:string):boolean {return this.keys.get(kind)?.has(key)===true;}
}
const indexes=new WeakMap<readonly JournalEvent[],EventIndex>();
export function invalidateEventIndex(events:readonly JournalEvent[]) {indexes.delete(events);}
export function indexedEvents(events:readonly JournalEvent[]):EventIndex {
  let index=indexes.get(events);
  if(!index||events.length<index.length||index.length>0&&(events[0]!==index.first||events[index.length-1]!==index.last)) {
    index=new EventIndex();indexes.set(events,index);
  }
  if(index.length!==events.length)index.append(events);
  return index;
}
