import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import pg from 'pg';
import type { JournalEvent } from './journal.ts';
import type { EventStore } from './store.ts';
import { pendingMessages } from './store.ts';
import {indexedEvents,invalidateEventIndex} from './event-index.ts';
import { initialHousehold } from './households.ts';
import { agentTables,agentHash } from './agent-state.ts';
import type { AgentRecord } from './agent-state.ts';
import type {SettingsDocument} from './cloud-settings.ts';
import {cacheCapture} from './capture-cache.ts';
import type {CaptureCacheSize} from './capture-cache.ts';
import {isCoordinationReceipt} from './meal-coordination.ts';
import {deferredTurns,validDeferred} from './household-continuation.ts';
import {isMealSession,sessionRecipeReferences} from './meal-sessions.ts';
import {recipeFingerprint} from './meal-domain.ts';

const migrations = ['001_capture', '002_model_runs', '003_voice', '004_roles', '005_households', '006_inventory', '007_ingredient_choices','008_conversational_agent','009_coordination_threads','010_learning_first','011_worker_scan_cursors','012_runtime_settings','013_meal_outcome'].map(version => {
  const sql = readFileSync(new URL(`../migrations/${version}.sql`, import.meta.url), 'utf8');
  return { version, sql, hash: createHash('sha256').update(sql).digest('hex') };
});
const lock = [1717103, 1];
function storageError(error: unknown): Error {
  const code = (error as { code?: string })?.code;
  return new Error(`Database operation failed${typeof code === 'string' && /^[A-Z0-9]{5}$/.test(code) ? ` (${code})` : ''}. Inspect private storage; no automatic send retry.`);
}
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([key, val]) => `${JSON.stringify(key)}:${canonical(val)}`).join(',')}}`;
  return JSON.stringify(value);
}
const digest = (events: JournalEvent[]) => createHash('sha256').update(canonical(events)).digest('hex');
const integer = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) ? value : null;

export function databaseClient(connectionString: string): pg.Client {
  // Keep this legacy connection label stable for existing diagnostics and database ownership checks.
  return new pg.Client({ connectionString, connectionTimeoutMillis: 5000, query_timeout: 10000, application_name: 'kitchen-assistant',
    options: '-c statement_timeout=10000 -c lock_timeout=5000' });
}

export async function migrateDatabase(connectionString: string): Promise<void> {
  const client = databaseClient(connectionString);
  try {
    await client.connect();
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock($1, $2)', lock);
    await client.query('CREATE TABLE IF NOT EXISTS schema_migrations (version text PRIMARY KEY, sha256 text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())');
    for (const migration of migrations) {
      const existing = await client.query('SELECT sha256 FROM schema_migrations WHERE version=$1', [migration.version]);
      if (existing.rowCount) {
        if (existing.rows[0].sha256 !== migration.hash) throw new Error('Migration changed; create a new migration instead.');
      } else {
        await client.query(migration.sql);
        await client.query('INSERT INTO schema_migrations(version,sha256) VALUES ($1,$2)', [migration.version, migration.hash]);
      }
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw storageError(error);
  } finally { await client.end().catch(() => {}); }
}

// One owning connection + advisory lock prevents competing workers/importers.
// The in-memory event view is only a read cache; commits in PostgreSQL are authoritative.
export class PostgresStore implements EventStore {
  readonly backend = 'postgres' as const;
  readonly events: JournalEvent[] = [];
  private readonly client: pg.Client;
  private available = true;
  private closed = false;
  private queue: Promise<unknown> = Promise.resolve();
  private readonly scanCursors=new Map<string,number>();
  private readonly cacheSize:CaptureCacheSize={fields:0,jsonBytes:0,bufferBytes:0};
  private unavailableHandler?:()=>void;

  private constructor(client: pg.Client) {
    this.client = client;
    client.on('error', () => { this.available = false; console.error('Database connection lost; restart after restoring database availability.');this.unavailableHandler?.(); });
  }

  static async open(connectionString: string): Promise<PostgresStore> {
    const client = databaseClient(connectionString);
    const store = new PostgresStore(client);
    try {
      await client.connect();
      const acquired = await client.query('SELECT pg_try_advisory_lock($1,$2) AS acquired', lock);
      if (!acquired.rows[0].acquired) throw new Error('Storage is already owned by another process.');
      const versions = await client.query('SELECT version,sha256 FROM schema_migrations');
      if (migrations.some(migration => !versions.rows.some(row => row.version === migration.version && row.sha256 === migration.hash))) {
        throw new Error('Run database migrations before starting.');
      }
      await store.loadEventCache();
      const cursors=await client.query('SELECT scan_key,cursor_position FROM worker_scan_cursors');
      for(const row of cursors.rows) {
        const cursor=Number(row.cursor_position);
        if(!Number.isSafeInteger(cursor)||cursor<0||cursor>store.events.length)throw Error('Invalid operational cursor.');
        store.scanCursors.set(row.scan_key,cursor);
      }
      return store;
    } catch (error) { await client.end().catch(() => {}); throw storageError(error); }
  }

  private serialize<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.queue.then(async () => {
      if (!this.available) throw new Error('Database unavailable; restart required.');
      return operation();
    });
    this.queue = result.catch(() => {});
    return result;
  }

  private cache(event:JournalEvent) {
    const cached=cacheCapture(event);this.events.push(cached.event);
    this.cacheSize.fields+=cached.size.fields;this.cacheSize.jsonBytes+=cached.size.jsonBytes;this.cacheSize.bufferBytes+=cached.size.bufferBytes;
  }
  private async loadEventCache() {
    this.events.length=0;invalidateEventIndex(this.events);
    this.cacheSize.fields=0;this.cacheSize.jsonBytes=0;this.cacheSize.bufferBytes=0;
    let after='0';
    while(true) {
      const page=await this.client.query('SELECT id,payload FROM capture_events WHERE id>$1 ORDER BY id LIMIT 200',[after]);
      for(const row of page.rows)this.cache(row.payload as JournalEvent);
      if(page.rows.length<200)break;
      after=String(page.rows.at(-1).id);
    }
  }
  cacheFootprint():CaptureCacheSize {return {...this.cacheSize};}
  onUnavailable(handler:()=>void):void {this.unavailableHandler=handler;if(!this.available)handler();}

  async append(event: Omit<JournalEvent, 'at'>): Promise<JournalEvent> {
    return this.serialize(async () => {
      const row = { ...event, at: new Date().toISOString() } as JournalEvent;
      try {
        await this.client.query('BEGIN');
        const saved = await this.writeEvent(row);
        await this.client.query('COMMIT');
        if (saved.inserted) this.cache(row);
        return saved.row;
      } catch (error) {
        await this.client.query('ROLLBACK').catch(() => { this.available = false; });
        throw storageError(error);
      }
    });
  }

  async importJournal(events: JournalEvent[], sourceName = 'transport-journal-v1'): Promise<{ imported: number; total: number }> {
    return this.serialize(async () => {
      try {
        await this.client.query('BEGIN');
        const result = await this.client.query('SELECT * FROM journal_imports WHERE source_name=$1', [sourceName]);
        const previous = result.rows[0];
        const offset: number = previous?.imported_lines || 0;
        if (offset > events.length || (previous && digest(events.slice(0, offset)) !== previous.prefix_sha256)) {
          throw new Error('Journal prefix changed; preserve and inspect before importing.');
        }
        for (const row of events.slice(offset)) {
          const saved = await this.writeEvent(row);
          if (!saved.inserted && canonical(saved.row) !== canonical(row)) throw new Error('Conflicting imported event.');
        }
        await this.client.query(`INSERT INTO journal_imports(source_name,imported_lines,prefix_sha256) VALUES($1,$2,$3)
          ON CONFLICT(source_name) DO UPDATE SET imported_lines=EXCLUDED.imported_lines,prefix_sha256=EXCLUDED.prefix_sha256,imported_at=now()`,
        [sourceName, events.length, digest(events)]);
        await this.client.query('COMMIT');
        await this.loadEventCache();
        return { imported: events.length - offset, total: events.length };
      } catch (error) {
        await this.client.query('ROLLBACK').catch(() => { this.available = false; });
        throw storageError(error);
      }
    });
  }

  private async participant(identity: unknown): Promise<string> {
    if (typeof identity !== 'string' || !identity) throw new Error('Participant missing.');
    const result = await this.client.query(`INSERT INTO participants(channel_identity) VALUES($1)
      ON CONFLICT(channel_identity) DO UPDATE SET channel_identity=EXCLUDED.channel_identity RETURNING id`, [identity]);
    return result.rows[0].id;
  }

  private async writeEvent(row: JournalEvent): Promise<{ inserted: boolean; row: JournalEvent }> {
    if (typeof row.kind !== 'string' || !row.kind || !Number.isFinite(Date.parse(row.at))) throw new Error('Invalid event.');
    const insert = await this.client.query(`INSERT INTO capture_events(kind,event_key,recorded_at,payload) VALUES($1,$2,$3,$4)
      ON CONFLICT(kind,event_key) DO NOTHING RETURNING id`, [row.kind, row.key || null, row.at, JSON.stringify(row)]);
    if (!insert.rowCount) {
      const prior = await this.client.query('SELECT payload FROM capture_events WHERE kind=$1 AND event_key=$2', [row.kind, row.key]);
      return { inserted: false, row: prior.rows[0].payload };
    }
    const seq = insert.rows[0].id;
    const home = String(row.householdId || initialHousehold);
    if(row.kind==='meal_commit'){
      const before=(await this.client.query('SELECT revision,records FROM meal_outcome_state WHERE household_id=$1 FOR UPDATE',[home])).rows[0];
      if(Number(before?.revision||0)!==row.expectedRevision||row.revision!==Number(row.expectedRevision)+1||!Array.isArray(row.records)||row.records.length>200)throw Error('Meal revision conflict.');
      const records=before?.records||{};
      for(const r of row.records as any[]){
        if(!r||typeof r.id!=='string'||!['profile','member','dish','meal','memory','opportunity','outgoing','source_job','session','planning_draft','question'].includes(r.kind)||r.version!==Number(records[r.id]?.version||0)+1)throw Error('Meal record conflict.');
        if(r.kind==='question'){
          if(!['waiting','answered'].includes(r.status)||!['owner','cook'].includes(r.requesterRole||'owner')||typeof r.text!=='string'||!r.text.trim()||r.text.length>2200||r.requesterBinding===r.respondentBinding)throw Error('Invalid cook question.');
          for(const [key,binding,role] of [[r.requestSource,r.requesterBinding,r.requesterRole||'owner'],...(r.answerSource?[[r.answerSource,r.respondentBinding,(r.requesterRole||'owner')==='owner'?'cook':'owner']]:[])]){
            const source=(await this.client.query('SELECT household_id,participant_binding,participant_role FROM messages WHERE id=$1',[`in:${key}`])).rows[0];if(source?.household_id!==home||source.participant_binding!==binding||source.participant_role!==role)throw Error('Question source mismatch.');
          }
          for(const binding of [r.requesterBinding,r.respondentBinding]){const member=(await this.client.query('SELECT household_id FROM household_memberships WHERE binding_key=$1',[binding])).rows[0];if(member?.household_id!==home)throw Error('Question member outside household.');}
          const all=[...row.records as any[],...Object.values(records) as any[]];
          if(!all.some(o=>o.kind==='outgoing'&&o.id===r.outgoingId&&o.binding===r.respondentBinding)||r.returnId&&!all.some(o=>o.kind==='outgoing'&&o.id===r.returnId&&o.binding===r.requesterBinding))throw Error('Question outbox mismatch.');
        }
        if(r.kind==='planning_draft'){
          if(!['active','closed'].includes(r.status)||!['owner','cook'].includes(r.role)||!/^\d{4}-\d{2}-\d{2}$/.test(r.day)||!Array.isArray(r.sources)||!r.sources.length||r.sources.length>8||new Set(r.sources).size!==r.sources.length)throw Error('Invalid planning draft.');
          for(const key of r.sources){const source=(await this.client.query('SELECT household_id,participant_binding,participant_role FROM messages WHERE id=$1',[`in:${key}`])).rows[0];if(source?.household_id!==home||source.participant_binding!==r.binding||source.participant_role!==r.role)throw Error('Planning source mismatch.');}
        }
        if(r.kind==='session'){
          const proposed={...records,...Object.fromEntries((row.records as any[]).map(r=>[r.id,r]))};
          if(!isMealSession(r)||!sessionRecipeReferences(r,proposed))throw Error('Invalid meal session.');
          for(const binding of [r.ownerBinding,r.cookBinding].filter(Boolean)){const member=(await this.client.query('SELECT household_id FROM household_memberships WHERE binding_key=$1',[binding])).rows[0];if(member?.household_id!==home)throw Error('Meal session outside household.');}
          for(const key of r.sources){const source=(await this.client.query('SELECT household_id FROM messages WHERE id=$1',[`in:${key}`])).rows[0];if(source?.household_id!==home)throw Error('Meal session source outside household.');}
          for(const p of r.permissions){const source=(await this.client.query('SELECT household_id,participant_binding,participant_role FROM messages WHERE id=$1',[`in:${p.source}`])).rows[0];if(source?.household_id!==home||source.participant_binding!==r.ownerBinding||source.participant_role!=='owner'||p.binding!==r.ownerBinding||!r.sources.includes(p.source))throw Error('Meal session permission source mismatch.');}
          if(r.recipeKnowledgeSource!==undefined||r.recipeKnowledgeBinding!==undefined){
            if(r.recipeKnown!==null&&typeof r.recipeKnown!=='boolean'||typeof r.recipeKnowledgeSource!=='string'||!r.sources.includes(r.recipeKnowledgeSource)||![r.ownerBinding,r.cookBinding].includes(r.recipeKnowledgeBinding||null))throw Error('Invalid recipe knowledge reference.');
            const source=(await this.client.query('SELECT household_id,participant_binding,participant_role FROM messages WHERE id=$1',[`in:${r.recipeKnowledgeSource}`])).rows[0];if(source?.household_id!==home||source.participant_binding!==r.recipeKnowledgeBinding||!['owner','cook'].includes(source.participant_role))throw Error('Recipe knowledge source mismatch.');
          }
          for(const choice of r.recipeChoices||[]){const source=(await this.client.query('SELECT household_id,participant_binding,participant_role FROM messages WHERE id=$1',[`in:${choice.source}`])).rows[0];if(source?.household_id!==home||source.participant_binding!==r.ownerBinding||source.participant_role!=='owner')throw Error('Recipe choice source mismatch.');}
          for(const control of r.flowControls||[]){const source=(await this.client.query('SELECT household_id,participant_binding,participant_role FROM messages WHERE id=$1',[`in:${control.source}`])).rows[0];if(source?.household_id!==home||source.participant_binding!==r.ownerBinding||source.participant_role!=='owner')throw Error('Flow control source mismatch.');}
        }
        if(r.kind==='meal'&&r.ingredientsComplete!==undefined){
          if(typeof r.ingredientsComplete!=='boolean'||r.ingredientsComplete&&(!r.requirements?.length||typeof r.ingredientConfirmationSource!=='string'))throw Error('Invalid ingredient confirmation.');
          if(r.ingredientConfirmationSource){const source=(await this.client.query('SELECT household_id FROM messages WHERE id=$1',[`in:${r.ingredientConfirmationSource}`])).rows[0];if(source?.household_id!==home)throw Error('Ingredient confirmation source mismatch.');}
        }
        if(r.kind==='dish'&&r.variantOf){
          const root=(row.records as any[]).find(d=>d.id===r.variantOf)||records[r.variantOf],old=records[r.id];
          if(root?.kind!=='dish'||r.variantOf===r.id||!Number.isInteger(r.recipeNumber)||r.recipeNumber<1)throw Error('Invalid recipe variant.');
          if(old?.kind==='dish'&&old.variantOf&&recipeFingerprint(old)!==recipeFingerprint(r))throw Error('Recipe variants are immutable.');
        }
        if(r.binding){const member=(await this.client.query('SELECT household_id FROM household_memberships WHERE binding_key=$1',[r.binding])).rows[0];if(member?.household_id!==home)throw Error('Meal member outside household.');}
        if(r.kind==='source_job'){const source=(await this.client.query('SELECT household_id,participant_binding FROM messages WHERE id=$1',[`in:${r.requestSource}`])).rows[0];if(source?.household_id!==home||source.participant_binding!==r.binding)throw Error('Meal source job outside household.');}
        records[r.id]=r;
      }
      for(const key of (row.consumedKeys as string[]||[]).filter(k=>!k.startsWith('meal-wake:'))){const source=(await this.client.query('SELECT household_id FROM messages WHERE id=$1',[`in:${key}`])).rows[0];if(source?.household_id!==home)throw Error('Meal source outside household.');}
      if(row.retry){const retry=row.retry as Record<string,unknown>,source=(await this.client.query('SELECT household_id,participant_binding FROM messages WHERE id=$1',[`in:${retry.requestSource}`])).rows[0];if(source?.household_id!==home||source.participant_binding!==retry.binding||!(row.consumedKeys as string[]||[]).includes(String(retry.requestSource))||typeof retry.dueAt!=='string'||!Number.isFinite(Date.parse(retry.dueAt)))throw Error('Meal retry source mismatch.');}
      if(row.coordination!=null){
        const receipt=row.coordination;if(!isCoordinationReceipt(receipt)||!(row.consumedKeys as string[]||[]).includes(receipt.sourceKey)||receipt.mealIds.some(id=>records[id]?.kind!=='meal'))throw Error('Invalid shared coordination receipt.');
        const source=(await this.client.query('SELECT household_id,participant_binding,participant_role FROM messages WHERE id=$1',[`in:${receipt.sourceKey}`])).rows[0];
        const member=(await this.client.query('SELECT household_id,role,active FROM household_memberships WHERE binding_key=$1',[receipt.binding])).rows[0];
        const original=(await this.client.query("SELECT payload FROM capture_events WHERE kind='message_received' AND event_key=$1",[receipt.sourceKey])).rows[0]?.payload;
        if(source?.household_id!==home||source.participant_binding!==receipt.binding||source.participant_role!==receipt.actor||member?.household_id!==home||member.role!==receipt.actor||!member.active||!original||receipt.at!==String(original.serviceWindowAt||original.at))throw Error('Shared coordination source mismatch.');
      }
      if(row.deferred){const job=row.deferred as any,old=deferredTurns(this).find(j=>j.id===job.id);const input=(await this.client.query('SELECT household_id,participant_binding FROM messages WHERE id=$1',[`in:${job.sourceKey}`])).rows[0];if(!validDeferred(job,old)||job.home!==home||input?.household_id!==home||input.participant_binding!==job.binding||!old&&!(row.consumedKeys as string[]||[]).includes(job.sourceKey)||records[job.holdingId]?.kind!=='outgoing'||records[job.holdingId].binding!==job.binding)throw Error('Invalid continuation.');}
      for(const id of row.supersedes as string[]||[]){const job=deferredTurns(this).find(j=>j.id===id),sources=[...row.consumedKeys as string[]||[],...row.deferred?[(row.deferred as any).sourceKey]:[]];const input=job&&(await this.client.query('SELECT 1 FROM messages WHERE id=ANY($1::text[]) AND household_id=$2 AND participant_binding=$3',[sources.map(k=>`in:${k}`),home,job.binding])).rowCount;if(!job||job.home!==home||!input)throw Error('Invalid continuation replacement.');}
      await this.client.query('INSERT INTO meal_outcome_state VALUES($1,$2,$3,$4) ON CONFLICT(household_id) DO UPDATE SET revision=EXCLUDED.revision,records=EXCLUDED.records,capture_event_id=EXCLUDED.capture_event_id',[home,row.revision,JSON.stringify(records),seq]);
    }else if(row.kind==='memory_job'){
      const source=(await this.client.query('SELECT household_id,participant_binding FROM messages WHERE id=$1',[`in:${row.sourceKey}`])).rows[0];
      if(source?.household_id!==home||source.participant_binding!==row.binding)throw new Error('Memory job source mismatch.');
      await this.client.query('INSERT INTO memory_jobs VALUES($1,$2,$3,$4,$5,$6)',[row.key,home,row.sourceKey,'queued',JSON.stringify(row),seq]);
    }else if(row.kind==='memory_job_result'){
      const result=await this.client.query('UPDATE memory_jobs SET status=$3,payload=payload || $4::jsonb,capture_event_id=$5 WHERE id=$1 AND household_id=$2 RETURNING id',[row.key,home,row.status,JSON.stringify(row),seq]);
      if(!result.rowCount)throw new Error('Memory job unavailable.');
    }else if(row.kind==='coordination_thread_progress'){
      await this.client.query('UPDATE coordination_threads SET phase=$3,next_actor=$4,progress_event_id=$5 WHERE household_id=$1 AND id=$2',[home,row.threadId,row.phase,row.nextActor,seq]);
    } else if(row.kind==='coordination_commit'){
      await this.client.query('INSERT INTO coordination_state VALUES($1,0) ON CONFLICT DO NOTHING',[home]);
      const changed=await this.client.query('UPDATE coordination_state SET revision=$3 WHERE household_id=$1 AND revision=$2 RETURNING revision',[home,row.expectedRevision,row.revision]);
      if(!changed.rowCount || row.revision!==Number(row.expectedRevision)+1)throw new Error('Coordinator revision conflict.');
      if(row.memoryOnly&&(row.records as AgentRecord[]).some(r=>r.kind!=='memory'||r.basis!=='inferred'||r.audience!=='self'))throw new Error('Learner memory-only boundary.');
      if(row.initialization&&row.expectedRevision!==0)throw new Error('Coordinator initialization conflict.');
      for(const record of row.records as AgentRecord[]){
        const table=agentTables[record.kind];if(!table)throw new Error('Unknown coordinator record.');
        const previous=(await this.client.query(`SELECT version FROM ${table} WHERE household_id=$1 AND id=$2`,[home,record.id])).rows[0];
        if(record.version!==(previous?.version || 0)+1)throw new Error('Coordinator record version conflict.');
        for(const ref of record.evidence || []){const source=(await this.client.query('SELECT household_id FROM messages WHERE id=$1',[`in:${ref.messageKey}`])).rows[0];
          if(source?.household_id!==home)throw new Error('Coordinator source outside household.');}
        await this.client.query(`INSERT INTO ${table}(household_id,id,version,status,payload,capture_event_id) VALUES($1,$2,$3,$4,$5,$6)
          ON CONFLICT(household_id,id) DO UPDATE SET version=EXCLUDED.version,status=EXCLUDED.status,payload=EXCLUDED.payload,capture_event_id=EXCLUDED.capture_event_id`,
          [home,record.id,record.version,record.status,JSON.stringify(record),seq]);
        if(record.kind==='meal')await this.client.query('UPDATE meals SET name=$3,category=$4 WHERE household_id=$1 AND id=$2',[home,record.id,record.name,record.category]);
        if(record.kind==='recipe')await this.client.query('INSERT INTO meal_ingredient_versions VALUES($1,$2,$3,$4,$5)',[home,record.id,record.version,JSON.stringify(record),seq]);
        if(record.kind==='memory'){
          if(record.householdId!==home)throw new Error('Memory outside household.');
          for(const key of record.sourceKeys as string[]||[]){const source=(await this.client.query('SELECT household_id,participant_binding FROM messages WHERE id=$1',[`in:${key}`])).rows[0];
            if(source?.household_id!==home||source.participant_binding!==record.authorBinding)throw new Error('Memory source binding mismatch.');}
          for(const field of ['authorBinding','subjectBinding'])if(record[field]){const member=(await this.client.query('SELECT household_id FROM household_memberships WHERE binding_key=$1',[record[field]])).rows[0];if(member?.household_id!==home)throw new Error('Memory subject binding mismatch.');}
          await this.client.query('INSERT INTO learned_memory_versions VALUES($1,$2,$3,$4,$5)',[home,record.id,record.version,JSON.stringify(record),seq]);
        }
      }
    } else if (row.kind === 'kitchen_commit') {
      await this.client.query('INSERT INTO households(id) VALUES($1) ON CONFLICT DO NOTHING', [home]);
      const changed = await this.client.query('UPDATE households SET revision=$3 WHERE id=$1 AND revision=$2 RETURNING id', [home,row.expectedRevision,row.revision]);
      if (!changed.rowCount || row.revision !== Number(row.expectedRevision)+1) throw new Error('Household version conflict.');
      if (row.sourceKey) {
        const source = (await this.client.query('SELECT household_id FROM messages WHERE id=$1',[`in:${row.sourceKey}`])).rows[0];
        if (source?.household_id !== home) throw new Error('Household source mismatch.');
      }
      if (row.rules) await this.client.query('INSERT INTO household_rule_versions VALUES($1,$2,$3,$4)', [home,row.revision,JSON.stringify(row.rules),seq]);
      for (const record of (row.records || []) as { id:string; kind:string; version:number; status:string; source?:string }[]) {
        if (record.source) {
          const source = (await this.client.query('SELECT household_id FROM messages WHERE id=$1',[`in:${record.source}`])).rows[0];
          if (source?.household_id !== home) throw new Error('Record source mismatch.');
        }
        const previous = (await this.client.query('SELECT version,kind FROM kitchen_records WHERE household_id=$1 AND id=$2',[home,record.id])).rows[0];
        if (record.version !== (previous?.version || 0)+1 || (previous && previous.kind !== record.kind)) throw new Error('Record version conflict.');
        await this.client.query(`INSERT INTO kitchen_records(household_id,id,kind,version,status,source_message_id,payload,capture_event_id)
          VALUES($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT(household_id,id) DO UPDATE SET version=EXCLUDED.version,status=EXCLUDED.status,
          source_message_id=EXCLUDED.source_message_id,payload=EXCLUDED.payload,capture_event_id=EXCLUDED.capture_event_id`,
          [home,record.id,record.kind,record.version,record.status,record.source ? `in:${record.source}` : null,JSON.stringify(record),seq]);
      }
    } else if(row.kind==='owner_maintenance'){
      if(typeof row.identity!=='string'||!/^\d{8,15}$/.test(row.identity)||typeof row.configHash!=='string'||typeof row.changedAt!=='string'||!Number.isFinite(Date.parse(row.changedAt)))throw Error('Invalid owner maintenance.');
      const owner=(await this.client.query("SELECT m.participant_id,p.channel_identity FROM household_memberships m JOIN participants p ON p.id=m.participant_id WHERE m.household_id=$1 AND m.binding_key=$2 AND m.role='owner' AND m.active FOR UPDATE OF m",[home,row.ownerBinding])).rows[0];
      const cook=(await this.client.query("SELECT participant_id FROM household_memberships WHERE household_id=$1 AND binding_key=$2 AND role='cook' AND active",[home,row.cookBinding])).rows[0];
      if(!owner||!cook||owner.channel_identity!==row.previousIdentity)throw Error('Stale owner maintenance.');
      const participant=await this.participant(row.identity);
      if((await this.client.query('SELECT 1 FROM household_memberships WHERE participant_id=$1 AND binding_key<>$2 LIMIT 1',[participant,row.ownerBinding])).rowCount)throw Error('Owner number already used.');
      await this.client.query('UPDATE household_memberships SET active=false,deactivated_at=$3 WHERE active AND binding_key<>$1 AND binding_key<>$2',[row.ownerBinding,row.cookBinding,row.at]);
      await this.client.query('UPDATE household_memberships SET participant_id=$2 WHERE binding_key=$1',[row.ownerBinding,participant]);
      await this.client.query('UPDATE participants SET active=false WHERE active AND id NOT IN (SELECT participant_id FROM household_memberships WHERE active)');
      await this.client.query('UPDATE participants SET binding_key=NULL WHERE id=$1 AND id<>$2 AND binding_key=$3',[owner.participant_id,participant,row.ownerBinding]);
      await this.client.query("UPDATE participants SET role='owner',active=true,binding_key=$2,activated_at=$3,last_inbound_at=CASE WHEN id=$4 THEN last_inbound_at ELSE NULL END WHERE id=$1",[participant,row.ownerBinding,row.changedAt,owner.participant_id]);
    } else if (row.kind === 'participant_bound') {
      const maintenance=this.events.findLast(e=>e.kind==='owner_maintenance');
      if(maintenance&&(maintenance.householdId!==home||row.role==='owner'))throw Error('Single-owner mode does not permit enrollment.');
      if (!['owner', 'cook'].includes(String(row.role))) throw new Error('Invalid participant role.');
      const participant = await this.participant(row.identity);
      const foreign=(await this.client.query('SELECT household_id,role,binding_key FROM household_memberships WHERE participant_id=$1 AND active AND (household_id<>$2 OR role<>$3)',[participant,home,row.role])).rows;
      if(foreign.length){
        const setup=this.events.find(e=>e.kind==='meal_home_setup'&&e.householdId===home&&e.shareCook===true);
        if(row.role!=='cook'||row.sharedCook!==true||!setup||foreign.some(b=>b.role!=='cook')||!foreign.some(b=>b.binding_key===row.sharedFromBinding))throw new Error('Ambiguous active trial membership.');
      }
      const existing = (await this.client.query('SELECT role FROM participants WHERE id=$1', [participant])).rows[0];
      await this.client.query('INSERT INTO households(id) VALUES($1) ON CONFLICT DO NOTHING',[home]);
      if(row.additional!==true)await this.client.query('UPDATE household_memberships SET active=false,deactivated_at=$3 WHERE household_id=$1 AND role=$2 AND active',[home,row.role,row.at]);
      else if(row.role!=='owner')throw Error('Only additional owners are supported.');
      await this.client.query(`INSERT INTO household_memberships(binding_key,household_id,participant_id,role,active,is_test,activated_at)
        VALUES($1,$2,$3,$4,true,$5,$6)`,[row.key,home,participant,row.role,row.isTest === true,row.activatedAt || row.at]);
      // Legacy projections remain for old inspection scripts, never for authorization.
      if (home === initialHousehold && existing.role !== 'unknown' && existing.role !== row.role) throw new Error('Participant roles cannot be reassigned across identities.');
      if (home === initialHousehold && row.role === 'cook') await this.client.query("UPDATE participants SET active=false WHERE role='cook' AND active");
      if (home === initialHousehold) await this.client.query(`UPDATE participants SET role=$2,active=true,is_test=$3,binding_key=$4,activated_at=$5,last_inbound_at=$6 WHERE id=$1`,
        [participant, row.role, row.isTest === true, row.key, row.activatedAt || row.at, row.role === 'owner' ? row.lastInboundAt || null : null]);
    } else if (row.kind === 'participant_unbound') {
      await this.client.query('UPDATE household_memberships SET active=false,deactivated_at=$3 WHERE household_id=$1 AND binding_key=$2',[home,row.bindingKey,row.at]);
      if (home === initialHousehold) await this.client.query("UPDATE participants SET active=false WHERE role='cook' AND binding_key=$1", [row.bindingKey]);
    } else if (row.kind === 'message_received') {
      const message = row.message as { id: string; from: string; type: string; timestamp?: string; text?: { body?: string }; context?: { id?: string } };
      const participant = await this.participant(message.from);
      await this.client.query(`INSERT INTO messages(id,direction,participant_id,phone_number_id,provider_message_id,reply_to_provider_id,
        message_type,original_text,original_payload,provider_timestamp,recorded_at,participant_role,participant_binding,participant_is_test)
        VALUES($1,'in',$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
      [`in:${row.key}`, participant, row.phoneNumberId || null, message.id, message.context?.id || null, message.type,
        message.text?.body ?? null, JSON.stringify(message), message.timestamp || null, row.at,
        row.participantRole || null, row.participantBinding || null, row.participantIsTest === true]);
      if (row.participantBinding) await this.client.query('UPDATE messages SET household_id=$2 WHERE id=$1',[`in:${row.key}`,home]);
      if (row.participantBinding && row.serviceWindowAt) await this.client.query(`UPDATE participants
        SET last_inbound_at=GREATEST(last_inbound_at,$2::timestamptz) WHERE id=$1 AND binding_key=$3 AND active`,
        [participant, row.serviceWindowAt, row.participantBinding]);
    } else if (row.kind === 'checkin_notification_queued') {
      const cook = await this.participant(row.cookIdentity), owner = await this.participant(row.ownerIdentity);
      await this.client.query(`INSERT INTO checkin_notifications(notification_key,source_message_id,cook_participant_id,owner_participant_id,
        cook_binding,owner_binding,phone_number_id,status,created_at,updated_at) VALUES($1,$2,$3,$4,$5,$6,$7,'queued',$8,$8)`,
        [row.key, `in:${row.sourceKey}`, cook, owner, row.cookBinding, row.ownerBinding, row.phoneNumberId, row.at]);
    } else if (row.kind === 'checkin_notification_blocked' || row.kind === 'checkin_notification_cancelled') {
      await this.client.query('UPDATE checkin_notifications SET status=$2,reason=$3,updated_at=$4 WHERE notification_key=$1',
        [row.key, row.kind.endsWith('blocked') ? 'blocked' : 'cancelled', row.reason || null, row.at]);
    } else if (row.kind === 'reply_attempt' || row.kind === 'outbound_test_attempt' || row.kind === 'audio_reply_attempt' || row.kind === 'checkin_notification_attempt' || row.kind === 'kitchen_send_attempt' || row.kind==='coordination_send_attempt') {
      const participant = await this.participant(row.recipient);
      const recipientSnapshot = row.participantBinding?(await this.client.query('SELECT role,binding_key,is_test FROM household_memberships WHERE participant_id=$1 AND household_id=$2 AND binding_key=$3 AND active',[participant,home,row.participantBinding])).rows[0]:(await this.client.query('SELECT role,binding_key,is_test FROM participants WHERE id=$1', [participant])).rows[0];
      if(row.participantBinding&&!recipientSnapshot)throw Error('Outgoing participant binding is no longer active.');
      const source = row.mealWake?null:['audio_reply_attempt', 'checkin_notification_attempt', 'kitchen_send_attempt','coordination_send_attempt'].includes(row.kind) ? `in:${row.sourceKey}` : row.kind === 'reply_attempt' ? `in:${row.key}` : null;
      let phoneId = row.phoneNumberId || null;
      if (!phoneId && source) phoneId = (await this.client.query('SELECT phone_number_id FROM messages WHERE id=$1', [source])).rows[0]?.phone_number_id;
      const id = `out:${row.key}`;
      await this.client.query(`INSERT INTO messages(id,direction,participant_id,phone_number_id,message_type,original_text,template,original_payload,recorded_at,artifact_id,
        participant_role,participant_binding,participant_is_test) VALUES($1,'out',$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
         [id, participant, phoneId, row.kind === 'audio_reply_attempt' || row.part === 'audio' ? 'audio' : row.template ? 'template' : row.buttons ? 'interactive' : 'text', row.text ?? null,
         row.template ? JSON.stringify(row.template) : null, JSON.stringify(row), row.at, row.kind === 'audio_reply_attempt' || row.part === 'audio' ? row.audioArtifactId || null : null,
        row.participantRole || recipientSnapshot.role, row.participantBinding || recipientSnapshot.binding_key,
         typeof row.participantIsTest === 'boolean' ? row.participantIsTest : recipientSnapshot.is_test]);
      if (row.householdId) await this.client.query('UPDATE messages SET household_id=$2 WHERE id=$1',[id,home]);
      await this.client.query(`INSERT INTO outbound_operations(operation_key,message_id,source_message_id,status,attempt_count,started_at,model_run_key)
        VALUES($1,$2,$3,'attempted',$4,$5,$6)`, [row.key, id, source, integer(row.attempt) || 1, row.at, row.modelRunKey || null]);
      if (row.kind === 'checkin_notification_attempt') await this.client.query(`UPDATE checkin_notifications SET status='attempted',outbound_message_id=$2,updated_at=$3 WHERE notification_key=$1`, [row.key, id, row.at]);
    } else if (row.kind === 'reply_result' || row.kind === 'outbound_test_result' || row.kind === 'audio_reply_result' || row.kind === 'checkin_notification_result' || row.kind === 'kitchen_send_result' || row.kind==='coordination_send_result') {
      const changed = await this.client.query(`UPDATE outbound_operations SET status=$2,completed_at=$3,http_status=$4,error_code=$5,
        error_subcode=$6,reason=$7,duration_ms=$8 WHERE operation_key=$1 RETURNING message_id`,
      [row.key, row.status, row.at, integer(row.httpStatus), integer(row.errorCode), integer(row.errorSubcode), row.reason || null, integer(row.durationMs)]);
      if (!changed.rowCount) throw new Error('Result has no attempt.');
      if (row.kind === 'checkin_notification_result') await this.client.query('UPDATE checkin_notifications SET status=$2,reason=$3,updated_at=$4 WHERE notification_key=$1',
        [row.key, row.status, row.reason || null, row.at]);
      const id = changed.rows[0].message_id;
      if (typeof row.messageId === 'string') {
        await this.client.query('UPDATE messages SET provider_message_id=$2 WHERE id=$1', [id, row.messageId]);
        await this.client.query(`UPDATE message_events SET message_id=$1 WHERE provider_message_id=$2 AND message_id IS NULL
          AND (phone_number_id IS NULL OR phone_number_id=(SELECT phone_number_id FROM messages WHERE id=$1))`, [id, row.messageId]);
      }
    } else if (row.kind === 'model_attempt') {
      await this.client.query(`INSERT INTO model_runs(run_key,source_message_id,purpose,endpoint,deployment,prompt_version,request_payload,
        status,attempt_count,started_at) VALUES($1,$2,$3,$4,$5,$6,$7,'attempted',$8,$9)`,
      [row.key, row.sourceMessageId || null, row.purpose, row.endpoint, row.deployment, row.promptVersion, JSON.stringify(row.request), integer(row.attempt) || 1, row.at]);
    } else if (row.kind === 'model_result') {
      const usage = row.usage as Record<string, unknown> | undefined;
      const changed = await this.client.query(`UPDATE model_runs SET status=$2,completed_at=$3,response_payload=$4,provider_response_id=$5,
        returned_model=$6,output_text=$7,input_tokens=$8,output_tokens=$9,total_tokens=$10,cached_input_tokens=$11,reasoning_tokens=$12,
        http_status=$13,provider_code=$14,failure_reason=$15,duration_ms=$16,speech_text=$17,reply_in_voice=$18 WHERE run_key=$1`,
      [row.key, row.status, row.at, row.response ? JSON.stringify(row.response) : null, row.responseId || null, row.model || null,
        row.outputText || null, integer(usage?.inputTokens), integer(usage?.outputTokens), integer(usage?.totalTokens),
        integer(usage?.cachedInputTokens), integer(usage?.reasoningTokens), integer(row.httpStatus), row.providerCode || null, row.reason || null, integer(row.durationMs),
        row.speechText ?? null, typeof row.replyInVoice === 'boolean' ? row.replyInVoice : null]);
      if (!changed.rowCount) throw new Error('Model result has no attempt.');
    } else if (row.kind === 'artifact_saved') {
      const file = row.file as { storageKey: string; sha256: string; sizeBytes: number; mimeType: string; durationSeconds: number } | undefined;
      await this.client.query(`INSERT INTO message_artifacts(id,source_message_id,source_key,kind,version,storage_key,sha256,size_bytes,mime_type,
        duration_seconds,text_content,metadata,created_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
      [row.key, row.sourceMessageId || null, row.sourceKey, row.artifactKind, row.version, file?.storageKey || null, file?.sha256 || null,
        file?.sizeBytes || null, file?.mimeType || null, file?.durationSeconds || null, row.text ?? null, row.metadata ? JSON.stringify(row.metadata) : null, row.at]);
    } else if (row.kind === 'voice_stage_attempt') {
      await this.client.query(`INSERT INTO voice_stages(stage_key,source_message_id,source_key,stage,status,request_payload,started_at)
        VALUES($1,$2,$3,$4,'attempted',$5,$6)`, [row.key, row.sourceMessageId || null, row.sourceKey, row.stage, JSON.stringify(row.request), row.at]);
    } else if (row.kind === 'voice_stage_retry') {
      await this.client.query('UPDATE voice_stages SET attempts=attempts+1 WHERE stage_key=$1', [row.stageKey]);
    } else if (row.kind === 'voice_stage_resumed') {
      await this.client.query('UPDATE voice_stages SET attempts=attempts+1 WHERE stage_key=$1', [row.key]);
    } else if (row.kind === 'voice_stage_result') {
      const changed = await this.client.query(`UPDATE voice_stages SET status=$2,result_payload=$3,completed_at=$4,duration_ms=$5,
        http_status=$6,provider_code=$7,failure_reason=$8 WHERE stage_key=$1`,
      [row.key, row.status, row.result ? JSON.stringify(row.result) : null, row.at, integer(row.durationMs), integer(row.httpStatus), row.providerCode || null, row.reason || null]);
      if (!changed.rowCount) throw new Error('Voice result has no attempt.');
    } else if (row.kind === 'message_status') {
      const status = row.status as { id: string; status: string; timestamp?: string };
      const phoneId = row.phoneNumberId || row.key?.split(':')[0] || null;
      const match = await this.client.query('SELECT id FROM messages WHERE provider_message_id=$1 AND phone_number_id=$2', [status.id, phoneId]);
      await this.client.query(`INSERT INTO message_events(capture_event_id,message_id,phone_number_id,provider_message_id,event_type,
        provider_timestamp,recorded_at,original_payload) VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,
      [seq, match.rows[0]?.id || null, phoneId, status.id, status.status, status.timestamp || null, row.at, JSON.stringify(status)]);
    }
    return { inserted: true, row };
  }

  scanCursor(key:string):number|undefined {return this.scanCursors.get(key);}
  async loadRuntimeSettings():Promise<{revision:number;document:SettingsDocument}|undefined> {
    return this.serialize(async()=>{
      const result=await this.client.query("SELECT revision,payload FROM runtime_settings WHERE id='primary'");
      return result.rowCount?{revision:Number(result.rows[0].revision),document:result.rows[0].payload}:undefined;
    });
  }
  async saveRuntimeSettings(document:SettingsDocument,expectedRevision:number):Promise<number> {
    return this.serialize(async()=>{
      if(!Number.isSafeInteger(expectedRevision)||expectedRevision<0||expectedRevision>=Number.MAX_SAFE_INTEGER)throw Error('Invalid settings revision.');
      const revision=expectedRevision+1,payload=JSON.stringify(document);
      try {
        await this.client.query('BEGIN');
        const result=expectedRevision===0
          ?await this.client.query("INSERT INTO runtime_settings(id,revision,payload) VALUES('primary',$1,$2) ON CONFLICT DO NOTHING RETURNING revision",[revision,payload])
          :await this.client.query("UPDATE runtime_settings SET revision=$1,payload=$2,updated_at=now() WHERE id='primary' AND revision=$3 RETURNING revision",[revision,payload,expectedRevision]);
        if(!result.rowCount)throw Error('Hosted settings changed; reload before retrying.');
        await this.client.query('INSERT INTO runtime_settings_versions(revision,payload) VALUES($1,$2)',[revision,payload]);
        await this.client.query('COMMIT');return revision;
      } catch(error) {await this.client.query('ROLLBACK').catch(()=>{this.available=false;});throw storageError(error);}
    });
  }
  async commitScan(key:string,cursor:number,jobs:Omit<JournalEvent,'at'>[]):Promise<void> {
    return this.serialize(async()=>{
      if(!key||!Number.isSafeInteger(cursor)||cursor<0||cursor>this.events.length||cursor<(this.scanCursors.get(key)||0))throw Error('Invalid operational cursor.');
      const inserted:JournalEvent[]=[];
      try {
        await this.client.query('BEGIN');
        for(const job of jobs) {
          if(job.kind!=='memory_job')throw Error('Unsupported scan job.');
          const row={...job,at:new Date().toISOString()} as JournalEvent;
          const saved=await this.writeEvent(row);if(saved.inserted)inserted.push(saved.row);
        }
        await this.client.query(`INSERT INTO worker_scan_cursors(scan_key,cursor_position) VALUES($1,$2)
          ON CONFLICT(scan_key) DO UPDATE SET cursor_position=EXCLUDED.cursor_position,updated_at=now()
          WHERE worker_scan_cursors.cursor_position<=EXCLUDED.cursor_position`,[key,cursor]);
        await this.client.query('COMMIT');
        for(const row of inserted)this.cache(row);this.scanCursors.set(key,cursor);
      } catch(error) {
        await this.client.query('ROLLBACK').catch(()=>{this.available=false;});throw storageError(error);
      }
    });
  }
  has(kind: string, key: string): boolean { return indexedEvents(this.events).has(kind,key); }
  pending(): JournalEvent[] { return pendingMessages(this.events); }
  async healthy(): Promise<boolean> {
    if (!this.available) return false;
    try { await this.serialize(() => this.client.query('SELECT 1')); return true; } catch { return false; }
  }
  async close(): Promise<void> { if (this.closed) return; this.closed = true; await this.queue; this.available = false; await this.client.end(); }
}

export async function readDatabaseEvents(connectionString: string): Promise<JournalEvent[]> {
  const client = databaseClient(connectionString);
  try { await client.connect(); return (await client.query('SELECT payload FROM capture_events ORDER BY id')).rows.map(row => row.payload as JournalEvent); }
  catch (error) { throw storageError(error); }
  finally { await client.end().catch(() => {}); }
}
