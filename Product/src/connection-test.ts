import type { RuntimeConfig } from './config.ts';
import type { EventStore } from './store.ts';
import { connectionTemplate, sendConnectionTemplate } from './meta.ts';
import type { SendResult } from './meta.ts';

export type ConnectionResult = { status: SendResult['status'] | 'pending' | 'not_configured'; repeated?: boolean };

// Shares the live receiver's journal. Never open a competing writer/process for a test send.
export class ConnectionTest {
  running = false;
  readonly journal: EventStore;
  readonly configuration: () => RuntimeConfig;
  readonly sender: typeof sendConnectionTemplate;

  constructor(journal: EventStore, configuration: () => RuntimeConfig, sender = sendConnectionTemplate) {
    this.journal = journal;
    this.configuration = configuration;
    this.sender = sender;
  }

  async send(operationId: string): Promise<ConnectionResult> {
    if (!/^[a-f0-9-]{36}$/.test(operationId)) throw new Error('Invalid operation ID');
    const config = this.configuration();
    if (!config.appSecret || !config.accessToken || !config.phoneNumberId || !config.wabaId ||
        config.allowedSenders.length !== 1 || !/^\d{8,15}$/.test(config.allowedSenders[0])) {
      return { status: 'not_configured' };
    }
    const recipient = config.allowedSenders[0];
    const key = `connection-test:${operationId}`;
    const previous = this.journal.events.find(event => event.kind === 'outbound_test_attempt' && event.key === key) ||
      this.journal.events.findLast(event => event.kind === 'outbound_test_attempt' &&
        event.recipient === recipient && event.phoneNumberId === config.phoneNumberId);
    if (previous) {
      const result = this.journal.events.find(event => event.kind === 'outbound_test_result' && event.key === previous.key);
      // A refreshed page must not resend an accepted, pending, or uncertain message.
      // A definite rejection permits a new explicit attempt with a fresh form ID.
      if (previous.key === key || result?.status !== 'failed') {
        return { status: (result?.status as SendResult['status'] | undefined) || 'pending', repeated: true };
      }
    }
    if (this.running) return { status: 'pending', repeated: true };
    this.running = true;
    try {
      await this.journal.append({ kind: 'outbound_test_attempt', key, recipient, phoneNumberId: config.phoneNumberId,
        wabaId: config.wabaId, type: 'template', template: connectionTemplate, attempt: 1 });
      let result: SendResult;
      try {
        const latest = this.configuration();
        result = latest.allowedSenders.includes(recipient) && latest.phoneNumberId === config.phoneNumberId
          ? await this.sender(latest, recipient) : { status: 'failed', reason: 'invalid_configuration' };
      }
      catch { result = { status: 'unknown' }; }
      await this.journal.append({ kind: 'outbound_test_result', key, ...result });
      return { status: result.status };
    } finally { this.running = false; }
  }
}
