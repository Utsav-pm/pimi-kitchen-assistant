import type { JournalEvent } from './journal.ts';
import type { EventStore } from './store.ts';
import type { ReplyContent } from './ai-reply.ts';
import { ParticipantRoles, serviceWindowMilliseconds } from './participants.ts';
import { sendText } from './meta.ts';

export function isCookCheckin(text: string): boolean {
  const value = text.normalize('NFKC').trim().toLowerCase().replace(/^\/(?:text|voice|both)\s+/, '').replace(/[.!।]+$/g, '').trim();
  if (/^\/checkin(?:\s|$)/.test(value)) return true;
  if (/^(?:cook\s+|kitchen\s+)?check[ -]?in(?:\s+please)?$/.test(value) || /^(?:चेक[ -]?इन|चेकइन)$/.test(value)) return true;
  return /^(?:(?:main|mai|mein|मैं)\s+)?(?:(?:ghar|घर)\s+)?(?:aa|आ)\s+(?:gaya|gayi|gaye|गया|गई|गयी|गये)\s+(?:hoon|hun|hu|हूँ|हूं)$/.test(value);
}

export class CookCheckins {
  readonly store: EventStore; readonly roles: ParticipantRoles; readonly sender: typeof sendText;
  private draining?: Promise<void>;
  constructor(store: EventStore, roles: ParticipantRoles, sender = sendText) { this.store = store; this.roles = roles; this.sender = sender; }
  get running(): boolean { return !!this.draining; }
  private outcome(key: string): JournalEvent | undefined {
    return this.store.events.find(event => event.key === key && ['checkin_notification_result', 'checkin_notification_blocked', 'checkin_notification_cancelled'].includes(event.kind));
  }
  async handle(current: JournalEvent, text: string): Promise<ReplyContent | undefined> {
    if (!this.roles.isCurrent(current)) return { text: 'Yeh contact ab active nahi hai.', origin: 'workflow', speechText: 'यह contact अब active नहीं है।' };
    if (!isCookCheckin(text)) return;
    if (current.participantRole !== 'cook') return { text: 'Check-in cook wale number se bhejiye. Aapka yeh chat owner role mein hai.',
      speechText: 'Check-in cook वाले number से भेजिए। आपका यह chat owner role में है।', origin: 'workflow' };
    const saved = this.store.events.find(event => event.kind === 'checkin_reply' && event.key === current.key);
    if (saved) return saved.reply as ReplyContent;
    const owner = this.roles.active('owner'), cook = this.roles.active('cook');
    if (!owner || !cook) return { text: 'Check-in abhi connect nahi ho paaya. Local setup mein roles check kijiye.',
      speechText: 'Check-in अभी connect नहीं हो पाया। Local setup में roles check कीजिए।', origin: 'workflow' };
    const key = `checkin:${current.key}`;
    if (!this.store.has('checkin_notification_queued', key)) {
      const sourceAt = current.serviceWindowAt || current.at;
      const label = cook.isTest ? 'Test cook' : 'Cook';
      const time = new Intl.DateTimeFormat('en-IN', { timeZone: 'Asia/Kolkata', dateStyle: 'medium', timeStyle: 'short' }).format(new Date(String(sourceAt)));
      await this.store.append({ kind: 'checkin_notification_queued', key, sourceKey: current.key, sourceAt,
        cookIdentity: cook.identity, cookBinding: cook.bindingKey, cookIsTest: cook.isTest,
        ownerIdentity: owner.identity, ownerBinding: owner.bindingKey, phoneNumberId: this.roles.configuration().phoneNumberId,
        text: `${label} ka check-in mila hai (${time} IST). Meal-selection flow abhi connected nahi hai.` });
    }
    await this.drain();
    if (!this.outcome(key)) await this.drain();
    const result = this.outcome(key);
    let reply: ReplyContent;
    if (result?.status === 'accepted') reply = { origin: 'workflow', text: 'Aapka check-in mil gaya. Owner ke liye notification bhejne ki request accept ho gayi hai.',
      speechText: 'आपका check-in मिल गया। Owner के लिए notification भेजने की request accept हो गई है।' };
    else if (result?.kind === 'checkin_notification_blocked') reply = { origin: 'workflow',
      text: 'Aapka check-in save hai. Owner ka WhatsApp reply window band hai, isliye notification nahi bheja gaya. Owner se assistant ko message karne ko kahiye, phir naya check-in bhejiye.',
      speechText: 'आपका check-in save है। Owner का WhatsApp reply window बंद है, इसलिए notification नहीं भेजा गया। Owner से assistant को message करने को कहिए, फिर नया check-in भेजिए।' };
    else reply = { origin: 'workflow', text: 'Aapka check-in save hai, lekin owner notification confirm nahi ho paaya. Local setup mein status check karna hoga.',
      speechText: 'आपका check-in save है, लेकिन owner notification confirm नहीं हो पाया। Local setup में status check करना होगा।' };
    await this.store.append({ kind: 'checkin_reply', key: current.key, notificationKey: key, reply });
    return reply;
  }
  drain(): Promise<void> {
    if (!this.draining) this.draining = this.work().finally(() => { this.draining = undefined; });
    return this.draining;
  }
  private async work(): Promise<void> {
    while (true) {
      const queued = this.store.events.find(event => event.kind === 'checkin_notification_queued' && event.key && !this.outcome(event.key));
      if (!queued) return;
      const key = queued.key!;
      if (this.store.has('checkin_notification_attempt', key)) {
        await this.store.append({ kind: 'checkin_notification_result', key, sourceKey: queued.sourceKey, status: 'unknown', reason: 'interrupted_send' }); continue;
      }
      const owner = this.roles.active('owner'), cook = this.roles.active('cook');
      const config = this.roles.configuration();
      if (!owner || !cook || owner.bindingKey !== queued.ownerBinding || cook.bindingKey !== queued.cookBinding || config.phoneNumberId !== queued.phoneNumberId) {
        await this.store.append({ kind: 'checkin_notification_cancelled', key, sourceKey: queued.sourceKey, reason: 'participant_binding_changed' }); continue;
      }
      const age = this.roles.now() - Date.parse(String(queued.sourceAt));
      if (!Number.isFinite(age) || age < -60000 || age >= serviceWindowMilliseconds) {
        await this.store.append({ kind: 'checkin_notification_cancelled', key, sourceKey: queued.sourceKey, reason: 'stale_checkin' }); continue;
      }
      if (!this.roles.window(owner).open) {
        // No approved owner-check-in template is configured. Never substitute the hello_world sample.
        await this.store.append({ kind: 'checkin_notification_blocked', key, sourceKey: queued.sourceKey, reason: 'owner_window_closed' }); continue;
      }
      if (!config.accessToken) return;
      await this.store.append({ kind: 'checkin_notification_attempt', key, sourceKey: queued.sourceKey, recipient: owner.identity,
        participantRole: 'owner', participantBinding: owner.bindingKey, participantIsTest: false,
        phoneNumberId: config.phoneNumberId, text: queued.text, attempt: 1 });
      let result;
      try { result = await this.sender(config, owner.identity, String(queued.text)); }
      catch { result = { status: 'unknown' as const, reason: 'network_error' as const }; }
      await this.store.append({ kind: 'checkin_notification_result', key, sourceKey: queued.sourceKey, ...result });
    }
  }
  safeSummary() {
    const requests = this.store.events.filter(event => event.kind === 'checkin_notification_queued');
    return { queued: requests.length, accepted: requests.filter(event => this.outcome(event.key!)?.status === 'accepted').length,
      blocked: requests.filter(event => this.outcome(event.key!)?.kind === 'checkin_notification_blocked').length,
      cancelled: requests.filter(event => this.outcome(event.key!)?.kind === 'checkin_notification_cancelled').length,
      failedOrUncertain: requests.filter(event => ['failed', 'unknown'].includes(String(this.outcome(event.key!)?.status))).length };
  }
}
