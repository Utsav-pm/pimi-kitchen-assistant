import { createHmac, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { RuntimeConfig } from './config.ts';
import type { EventStore } from './store.ts';
import { sendAudio, sendText, sendButtons } from './meta.ts';
import type { SendResult } from './meta.ts';
import type { JournalEvent } from './journal.ts';
import { connectionReply } from './ai-reply.ts';
import type { ReplyContent } from './ai-reply.ts';
import { sendsText, sendsVoice } from './reply-mode.ts';
import type { ParticipantRoles } from './participants.ts';
import { serviceName } from './identity.ts';

type Message = { id: string; from: string; timestamp?: string; type: string; text?: { body: string }; [key: string]: unknown };
type Envelope = { object?: string; entry?: { id?: string; changes?: { field?: string; value?: {
  metadata?: { phone_number_id?: string }; messages?: Message[]; statuses?: Record<string, unknown>[];
} }[] }[] };

export function validSignature(body: Buffer, header: string | undefined, secret: string): boolean {
  if (!secret || !header || !/^sha256=[a-fA-F0-9]{64}$/.test(header)) return false;
  const actual = Buffer.from(header.slice(7), 'hex');
  const expected = createHmac('sha256', secret).update(body).digest();
  return timingSafeEqual(actual, expected);
}

export async function readBody(request: IncomingMessage, limit = 1_048_576): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = Buffer.from(chunk);
    size += buffer.length;
    if (size > limit) throw new Error('body_too_large');
    chunks.push(buffer);
  }
  return Buffer.concat(chunks);
}

export function answer(response: ServerResponse, status: number, body: string, type = 'text/plain; charset=utf-8'): void {
  response.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
  response.end(body);
}

export class Receiver {
  readonly journal: EventStore;
  readonly configuration: () => RuntimeConfig;
  readonly sender: (config: RuntimeConfig, to: string, text: string) => Promise<SendResult>;
  readonly responder?: (event: JournalEvent) => Promise<ReplyContent>;
  readonly voiceEnabled: () => boolean;
  readonly audioSender: typeof sendAudio;
  buttonSender: typeof sendButtons = sendButtons;
  readonly roles?: ParticipantRoles;
  agentHandler?: (event:JournalEvent)=>Promise<void>;
  routeIncoming?: (message:any)=>Promise<import('./household-routing.ts').RouteResult>;
  additionalAgentTypes:(event:JournalEvent)=>string[]=()=>[];
  processingActivity?: (event:JournalEvent)=>(()=>void);
  running = false;
  workEnabled:()=>boolean=()=>true;
  workerTicks?:()=>number;
  diagnosticLimit=Number.POSITIVE_INFINITY;
  private diagnosticMinute=-1;
  private diagnosticCount=0;
  private suppressedDiagnostics=0;
  private ingestion: Promise<unknown> = Promise.resolve();

  constructor(journal: EventStore, configuration: () => RuntimeConfig, sender = sendText, responder?: (event: JournalEvent) => Promise<ReplyContent>,
    voice: { enabled: () => boolean; sender?: typeof sendAudio } = { enabled: () => false }, roles?: ParticipantRoles) {
    this.journal = journal;
    this.configuration = configuration;
    this.sender = sender;
    this.responder = responder;
    this.voiceEnabled = voice.enabled; this.audioSender = voice.sender || sendAudio;
    this.roles = roles;
  }

  async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const url = new URL(request.url || '/', 'http://localhost');
    const config = this.configuration();
    if (url.pathname === '/health' && request.method === 'GET') {
      const storageReady = await this.journal.healthy();
      answer(response, storageReady ? 200 : 503, JSON.stringify({ service: serviceName, storage: this.journal.backend, storageReady,
        ready: storageReady && Boolean(config.appSecret && config.accessToken && config.phoneNumberId && config.wabaId && config.allowedSenders.length),
        processingPaused:!this.workEnabled(),...(this.workerTicks?{workerTicks:this.workerTicks()}: {}) }), 'application/json');
      return;
    }
    if (url.pathname !== '/webhook') { answer(response, 404, 'Not found'); return; }
    if (request.method === 'GET') {
      if (url.searchParams.get('hub.mode') === 'subscribe' &&
          url.searchParams.get('hub.verify_token') === config.verifyToken &&
           url.searchParams.has('hub.challenge')) {
        await this.diagnostic({ step: 'verification', outcome: 'verified', httpStatus: 200 });
        answer(response, 200, url.searchParams.get('hub.challenge')!);
      } else {
        await this.diagnostic({ step: 'verification', outcome: 'rejected', reason: 'verification_failed', httpStatus: 403 });
        answer(response, 403, 'Verification failed');
      }
      return;
    }
    if (request.method !== 'POST') { answer(response, 405, 'Method not allowed'); return; }
    if (!config.appSecret || !config.phoneNumberId || !config.wabaId || !config.allowedSenders.length) {
      await this.diagnostic({ step: 'ingestion', outcome: 'rejected', reason: 'setup_incomplete', httpStatus: 503 });
      answer(response, 503, 'Complete local setup first'); return;
    }
    let raw: Buffer;
    try { raw = await readBody(request); } catch {
      await this.diagnostic({ step: 'ingestion', outcome: 'rejected', reason: 'body_read_failed', httpStatus: 413 });
      answer(response, 413, 'Payload too large'); return;
    }
    const signature = request.headers['x-hub-signature-256'];
    if (!validSignature(raw, typeof signature === 'string' ? signature : undefined, config.appSecret)) {
      await this.diagnostic({ step: 'ingestion', outcome: 'rejected', reason: 'invalid_signature', httpStatus: 401 });
      answer(response, 401, 'Invalid signature'); return;
    }
    let payload: Envelope;
    try { payload = JSON.parse(raw.toString('utf8')) as Envelope; }
    catch {
      await this.diagnostic({ step: 'ingestion', outcome: 'rejected', reason: 'invalid_json', httpStatus: 400 });
      answer(response, 400, 'Invalid JSON'); return;
    }
    if (!payload || payload.object !== 'whatsapp_business_account' || !Array.isArray(payload.entry)) {
      await this.diagnostic({ step: 'ingestion', outcome: 'rejected', reason: 'invalid_envelope', httpStatus: 400 });
      answer(response, 400, 'Invalid envelope'); return;
    }
    try {
      const counts = await this.ingest(payload, config);
      await this.journal.append({ kind: 'webhook_diagnostic', step: 'ingestion',
        outcome: counts.messagesSaved + counts.statusesSaved + counts.duplicates ? 'accepted' : 'ignored',
        httpStatus: 200, counts });
      // All accepted input is flushed before acknowledging; slow outbound work happens afterward.
      answer(response, 200, 'EVENT_RECEIVED');
      void this.drain().catch(() => console.error('Reply processing stopped; inspect the private journal.'));
    } catch {
      await this.diagnostic({ step: 'ingestion', outcome: 'failed', reason: 'persistence_failed', httpStatus: 500 });
      answer(response, 500, 'Could not persist event');
    }
  }

  async diagnostic(fields: { step: 'verification' | 'ingestion'; outcome: string; reason?: string; httpStatus: number }): Promise<void> {
    const minute=Math.floor(Date.now()/60000);
    if(minute!==this.diagnosticMinute) {
      const suppressed=this.suppressedDiagnostics;this.diagnosticMinute=minute;this.diagnosticCount=0;this.suppressedDiagnostics=0;
      if(suppressed)try {await this.journal.append({kind:'webhook_diagnostic',step:'ingestion',outcome:'sampled',reason:'rejection_diagnostic_limit',suppressed});}catch{/* Already unavailable; never print request contents. */}
    }
    if(this.diagnosticCount>=this.diagnosticLimit){this.suppressedDiagnostics++;return;}
    this.diagnosticCount++;
    try { await this.journal.append({ kind: 'webhook_diagnostic', ...fields }); }
    catch { console.error('Webhook diagnostic could not be saved; inspect private storage.'); }
  }

  ingest(payload: Envelope, config = this.configuration()) {
    const result = this.ingestion.then(() => this.ingestOrdered(payload, config));
    this.ingestion = result.catch(() => {});
    return result;
  }

  private async ingestOrdered(payload: Envelope, config: RuntimeConfig) {
    const counts = { messagesSaved: 0, statusesSaved: 0, duplicates: 0, ignored: 0 };
    for (const entry of payload.entry || []) {
      if (entry.id !== config.wabaId || !Array.isArray(entry.changes)) { counts.ignored++; continue; }
      for (const change of entry.changes) {
        const value = change.value;
        if (change.field !== 'messages' || value?.metadata?.phone_number_id !== config.phoneNumberId) { counts.ignored++; continue; }
        for (const message of Array.isArray(value.messages) ? value.messages : []) {
          if (!message || typeof message.id !== 'string' || typeof message.from !== 'string' ||
              !config.allowedSenders.includes(message.from)) { counts.ignored++; continue; }
          const key = `${config.phoneNumberId}:${message.id}`;
          if (!this.journal.has('message_received', key)) {
            const routed=await this.routeIncoming?.(message);
            if(routed&&'handled' in routed){counts.messagesSaved++;continue;}
            const participant = routed&&'participant' in routed?routed.participant:this.roles?.stamp(message);
            if (this.roles && !participant) { counts.ignored++; continue; }
            await this.journal.append({ kind: 'message_received', key, message, phoneNumberId: config.phoneNumberId, wabaId: config.wabaId, ...participant });
            counts.messagesSaved++;
          } else counts.duplicates++;
        }
        for (const status of Array.isArray(value.statuses) ? value.statuses : []) {
          if (!status || typeof status.id !== 'string') { counts.ignored++; continue; }
          const key = `${config.phoneNumberId}:${status.id}:${status.status}:${status.timestamp}`;
          if (!this.journal.has('message_status', key)) {
            await this.journal.append({ kind: 'message_status', key, status, phoneNumberId: config.phoneNumberId }); counts.statusesSaved++;
          } else counts.duplicates++;
        }
      }
    }
    return counts;
  }

  private agentHomes=new Map<string,Promise<void>>();
  private async drainAgent():Promise<void>{
    for(const home of new Set(this.journal.pending().map(e=>String(e.householdId)))){
      if(!this.workEnabled())break;
      if(this.agentHomes.has(home))continue;
      const work=this.processAgentHome(home).finally(()=>{this.agentHomes.delete(home);this.running=this.agentHomes.size>0;});
      this.agentHomes.set(home,work);this.running=true;
    }
    await Promise.all([...this.agentHomes.values()]);
  }
  private async processAgentHome(home:string){
    // Yield until the per-home reservation is installed; the single database writer remains authoritative.
    await Promise.resolve();
    for(;;){
      if(!this.workEnabled())return;
      const config=this.configuration();if(!config.accessToken||!config.appSecret)return;
      const pending=this.journal.pending().find(e=>String(e.householdId)===home);if(!pending)return;
      const message=pending.message as Message,age=Date.now()-Number(message.timestamp)*1000;
      const reason=this.roles&&!this.roles.isCurrent(pending)?'participant_binding_changed':!config.allowedSenders.includes(message.from)?'sender_not_allowed':
        message.type!=='text'&&message.type!=='interactive'&&!this.additionalAgentTypes(pending).includes(message.type)&&!(message.type==='audio'&&(this.voiceEnabled()||this.journal.has('reply_plan',pending.key!)))?'text_only_prototype':
        !Number.isFinite(age)||age< -60000||age>=86400000?'outside_service_window':'';
      if(reason){await this.journal.append({kind:'reply_skipped',key:pending.key,reason});continue;}
      let finish:(()=>void)|undefined;
      try{finish=this.processingActivity?.(pending);}catch{/* Optional presence cannot block coordination. */}
      try{await this.agentHandler!(pending);}catch(error){
        const known=error instanceof Error&&/^[a-z_]{1,100}$/.test(error.message)?error.message:'coordinator_failed';
        await this.journal.append({kind:'coordination_failure',key:pending.key,householdId:pending.householdId,reason:known,
          detail:error instanceof Error?error.message:String(error),stack:error instanceof Error?(error.stack||'').split('\n').slice(1,5).join(' | '):''});
        await this.journal.append({kind:'reply_skipped',key:pending.key,reason:'coordinator_failed'});
      }finally{try{finish?.();}catch{/* Presence is best effort. */}}
    }
  }
  async drain(): Promise<void> {
    if(!this.workEnabled())return;
    if(this.agentHandler){await this.drainAgent();return;}
    if (this.running) return;
    this.running = true;
    try {
      while (true) {
        if(!this.workEnabled())break;
        const config = this.configuration();
        if (!config.accessToken || !config.appSecret) break;
        const pending = this.journal.pending()[0];
        if (!pending) break;
        const message = pending.message as Message;
        const age = Date.now() - Number(message.timestamp) * 1000;
        const reason = this.roles && !this.roles.isCurrent(pending) ? 'participant_binding_changed' : !config.allowedSenders.includes(message.from) ? 'sender_not_allowed' :
          message.type !== 'text' && message.type !== 'interactive' && !(message.type === 'audio' && (this.voiceEnabled() || this.journal.has('reply_plan', pending.key!))) ? 'text_only_prototype' :
          !Number.isFinite(age) || age < -60_000 || age >= 24 * 60 * 60 * 1000 ? 'outside_service_window' : '';
        if (reason) {
          await this.journal.append({ kind: 'reply_skipped', key: pending.key, reason }); continue;
        }
        const reply: ReplyContent = this.responder ? await this.responder(pending) : { text: connectionReply, origin: 'fixed' };
        // Older persisted replies have no mode; preserve their original prepared parts on recovery.
        const mode = reply.outputMode || (reply.audioMediaId ? 'both' : 'text_only');
        if (sendsVoice(mode) && !reply.audioMediaId) {
          await this.journal.append({ kind: 'reply_skipped', key: pending.key, reason: 'missing_audio_reply' }); continue;
        }
        const sendConfig = this.configuration();
        if (!sendConfig.allowedSenders.includes(message.from) || (this.roles && !this.roles.isCurrent(pending))) {
          await this.journal.append({ kind: 'reply_skipped', key: pending.key, reason: 'sender_not_allowed' }); continue;
        }
        if (Date.now() - Number(message.timestamp) * 1000 >= 24 * 60 * 60 * 1000) {
          await this.journal.append({ kind: 'reply_skipped', key: pending.key, reason: 'outside_service_window' }); continue;
        }
        if (!sendConfig.accessToken) break;
        if (sendsText(mode) && !this.journal.has('reply_attempt', pending.key!)) {
          await this.journal.append({ kind: 'reply_attempt', key: pending.key, recipient: message.from, ...reply, attempt: 1,
             participantRole: pending.participantRole, participantBinding: pending.participantBinding, participantIsTest: pending.participantIsTest,
             householdId: pending.householdId, phoneNumberId: sendConfig.phoneNumberId, wabaId: sendConfig.wabaId });
          const result = reply.buttons?.length ? await this.buttonSender(sendConfig,message.from,reply.text,reply.buttons) : await this.sender(sendConfig, message.from, reply.text);
          await this.journal.append({ kind: 'reply_result', key: pending.key, ...result });
        } else if (sendsText(mode) && !this.journal.has('reply_result', pending.key!)) {
          await this.journal.append({ kind: 'reply_result', key: pending.key, status: 'unknown', reason: 'interrupted_send' });
        }
        if (sendsVoice(mode) && reply.audioMediaId) {
          const audioKey = `${pending.key}:audio`;
          const latest = this.configuration();
          if (!latest.allowedSenders.includes(message.from) || (this.roles && !this.roles.isCurrent(pending)) || !latest.accessToken ||
              Date.now() - Number(message.timestamp) * 1000 >= 24 * 60 * 60 * 1000) {
            await this.journal.append({ kind: 'reply_complete', key: pending.key, audioSkipped: true, reason: 'send_permission_or_window_changed' }); continue;
          }
          if (!this.journal.has('audio_reply_attempt', audioKey)) {
            await this.journal.append({ kind: 'audio_reply_attempt', key: audioKey, sourceKey: pending.key, recipient: message.from,
               participantRole: pending.participantRole, participantBinding: pending.participantBinding, participantIsTest: pending.participantIsTest,
               householdId: pending.householdId, mediaId: reply.audioMediaId, audioArtifactId: reply.audioArtifactId, modelRunKey: reply.modelRunKey,
              phoneNumberId: latest.phoneNumberId, wabaId: latest.wabaId, attempt: 1 });
            const result = await this.audioSender(latest, message.from, reply.audioMediaId);
            await this.journal.append({ kind: 'audio_reply_result', key: audioKey, sourceKey: pending.key, ...result });
          } else if (!this.journal.has('audio_reply_result', audioKey)) {
            await this.journal.append({ kind: 'audio_reply_result', key: audioKey, sourceKey: pending.key, status: 'unknown', reason: 'interrupted_send' });
          }
        }
        if (this.journal.has('reply_plan', pending.key!) || reply.outputMode) await this.journal.append({ kind: 'reply_complete', key: pending.key, outputMode: mode });
        // Even a definite rejection is recorded for inspection, not blindly retried on webhook replay.
      }
    } finally { this.running = false; }
  }
}
