import type { JournalEvent } from './journal.ts';
import {indexedEvents} from './event-index.ts';

export function pendingMessages(events: readonly JournalEvent[]): JournalEvent[] {
  const index=indexedEvents(events);
  return index.ofKind('message_received').filter(e=>!!e.key&&!index.has('reply_skipped',e.key)&&!index.has('reply_complete',e.key)&&
    (index.has('reply_plan',e.key)||!index.has('reply_attempt',e.key)));
}

export interface EventStore {
  readonly backend: 'journal' | 'postgres';
  readonly events: JournalEvent[];
  append(event: Omit<JournalEvent, 'at'>): JournalEvent | Promise<JournalEvent>;
  has(kind: string, key: string): boolean;
  pending(): JournalEvent[];
  scanCursor?(key:string):number|undefined;
  commitScan?(key:string,cursor:number,jobs:Omit<JournalEvent,'at'>[]):void|Promise<void>;
  onUnavailable?(handler:()=>void):void;
  healthy(): boolean | Promise<boolean>;
  close(): void | Promise<void>;
}
