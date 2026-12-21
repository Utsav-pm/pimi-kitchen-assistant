import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, writeSync } from 'node:fs';
import { dirname } from 'node:path';
import { pendingMessages } from './store.ts';
import {indexedEvents} from './event-index.ts';

export type JournalEvent = { kind: string; at: string; key?: string; [field: string]: unknown };

export function readJournal(path: string): JournalEvent[] {
  const contents = existsSync(path) ? readFileSync(path, 'utf8') : '';
  if (contents && !contents.endsWith('\n')) throw new Error('Incomplete journal record: inspect before restarting');
  return contents.split('\n').filter(Boolean).map(line => JSON.parse(line) as JournalEvent);
}

// Small transport-test store, not the planned PostgreSQL kitchen database.
// Append + fsync before acknowledgement/side effect; retained events can be imported later.
export class Journal {
  readonly backend = 'journal' as const;
  readonly events: JournalEvent[];
  readonly fd: number;

  constructor(path: string) {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    this.events = readJournal(path);
    this.fd = openSync(path, 'a', 0o600);
  }

  append(event: Omit<JournalEvent, 'at'>): JournalEvent {
    const row = { ...event, at: new Date().toISOString() } as JournalEvent;
    const buffer = Buffer.from(`${JSON.stringify(row)}\n`);
    let offset = 0;
    while (offset < buffer.length) offset += writeSync(this.fd, buffer, offset, buffer.length - offset);
    fsyncSync(this.fd);
    this.events.push(row);
    return row;
  }

  has(kind: string, key: string): boolean {
    return indexedEvents(this.events).has(kind,key);
  }

  pending(): JournalEvent[] {
    return pendingMessages(this.events);
  }

  close(): void { closeSync(this.fd); }
  healthy(): boolean { return true; }
}
