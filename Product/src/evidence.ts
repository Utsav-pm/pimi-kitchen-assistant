import { createHash } from 'node:crypto';
import type { JournalEvent } from './journal.ts';

type EvidenceRow = {
  at: string;
  reference?: string;
  relatedReference?: string;
  step: string;
  outcome: string;
  attempt?: number;
  httpStatus?: number;
  errorCode?: number;
  errorSubcode?: number;
  reason?: string;
  durationMs?: number;
  providerCode?: string;
  deployment?: string;
  inputTokens?: number;
  outputTokens?: number;
  stage?: string;
  providerAt?: string;
  counts?: { messagesSaved: number; statusesSaved: number; duplicates: number; ignored: number };
};

const reference = (key: string) => `ref-${createHash('sha256').update(key).digest('hex').slice(0, 12)}`;
const number = (value: unknown) => typeof value === 'number' && Number.isFinite(value) ? value : undefined;
const date = (value: unknown) => typeof value === 'string' && Number.isFinite(Date.parse(value)) ? new Date(value).toISOString() : '';
const reasons = new Set(['invalid_configuration', 'provider_error', 'invalid_response', 'timeout', 'network_error',
  'verification_failed', 'setup_incomplete', 'body_read_failed', 'invalid_signature', 'invalid_json', 'invalid_envelope',
  'persistence_failed', 'sender_not_allowed', 'text_only_prototype', 'outside_service_window',
  'azure_configuration_invalid', 'azure_api_error', 'azure_incomplete_response', 'azure_refusal', 'azure_output_too_long',
  'azure_empty_output', 'azure_timeout', 'azure_invalid_response', 'azure_network_error', 'azure_interrupted', 'azure_invalid_voice_response', 'azure_written_script_invalid',
  'invalid_media_key', 'media_too_large', 'empty_media', 'audio_conversion_timeout', 'audio_tool_unavailable', 'invalid_audio',
  'voice_too_long', 'media_checksum_mismatch', 'media_missing', 'invalid_voice_format', 'eleven_api_error', 'empty_transcript',
  'invalid_speech_script', 'invalid_media_id', 'meta_media_lookup_failed', 'invalid_media_url', 'meta_media_download_failed',
  'meta_media_upload_failed', 'invalid_media_upload_response', 'voice_stage_failed', 'voice_stage_interrupted', 'voice_timeout',
  'voice_processing_error', 'transcript_too_long', 'interrupted_send', 'send_permission_or_window_changed',
  'written_script_invalid', 'missing_speech_script', 'missing_audio_reply', 'participant_binding_changed', 'owner_window_closed', 'stale_checkin',
  'recipient_window_closed','binding_or_version_changed','kitchen_interrupted','kitchen_network_error','invalid_or_ambiguous_interpretation','azure_invalid_kitchen_response','relative_date_expired',
  'invalid_devanagari_script','speech_source_changed','speech_conversion_interrupted','speech_conversion_unavailable','speech_conversion_failed',
  'speech_review_invalid','speech_review_rejected']);
const outcomes = new Set(['accepted', 'failed', 'unknown', 'sent', 'delivered', 'read', 'played', 'deleted', 'verified', 'rejected', 'ignored', 'completed', 'incomplete']);

// Explicit safe projection: never spread a raw message, provider error text, or configuration into diagnostics.
// Full originals stay in the private journal. Delivery order is preserved, not flattened to a misleading final boolean.
export function connectionEvidence(events: readonly JournalEvent[]) {
  const providerKeys = new Map<string, string>();
  for (const event of events) {
    if (['outbound_test_result', 'reply_result', 'audio_reply_result', 'checkin_notification_result','kitchen_send_result'].includes(event.kind) && event.key && typeof event.messageId === 'string') {
      providerKeys.set(event.messageId, event.key);
    }
  }
  const rows: EvidenceRow[] = [];
  for (const event of events) {
    const row: EvidenceRow = { at: date(event.at), step: '', outcome: '' };
    if (event.key) row.reference = reference(event.key);
    switch (event.kind) {
      case 'service_started': row.step = 'service'; row.outcome = 'started'; break;
      case 'service_stopping': row.step = 'service'; row.outcome = 'stopping'; break;
      case 'service_stopped': row.step = 'service'; row.outcome = 'stopped'; break;
      case 'backup_created': row.step = 'backup'; row.outcome = 'saved'; break;
      case 'backup_failed': row.step = 'backup'; row.outcome = 'failed'; break;
      case 'participant_bound': row.step = 'participant'; row.outcome = event.role === 'owner' ? 'owner_bound' : 'cook_bound'; break;
      case 'participant_unbound': row.step = 'participant'; row.outcome = 'cook_deactivated'; break;
      case 'checkin_notification_queued': row.step = 'owner_notification'; row.outcome = 'queued'; break;
      case 'checkin_notification_blocked': row.step = 'owner_notification'; row.outcome = 'window_blocked'; break;
      case 'checkin_notification_cancelled': row.step = 'owner_notification'; row.outcome = 'cancelled'; break;
      case 'checkin_notification_attempt': row.step = 'owner_notification'; row.outcome = 'attempted'; break;
      case 'checkin_notification_result': row.step = 'owner_notification'; row.outcome = outcomes.has(String(event.status)) ? String(event.status) : 'unknown'; break;
      case 'checkin_reply': row.step = 'cook_checkin'; row.outcome = 'reply_prepared'; break;
      case 'kitchen_admission': row.step='kitchen_admission'; row.outcome=event.allowed?'allowed':'limited'; break;
      case 'kitchen_commit': row.step=event.inventoryVersion?'inventory':'kitchen_state'; row.outcome=event.inventoryVersion && ['anchored','frozen','summary','delivery','blocked','cancelled','oversize'].includes(String(event.inventoryPhase))?String(event.inventoryPhase):['allowed','blocked','mixed','uncertain'].includes(String(event.scope))?String(event.scope):'saved'; break;
      case 'kitchen_validation_failed': row.step='kitchen_validation'; row.outcome='clarification'; break;
      case 'kitchen_send_attempt': row.step=event.part==='audio'?'kitchen_voice_send':'kitchen_text_send'; row.outcome='attempted'; break;
      case 'kitchen_send_result': row.step=event.part==='audio'?'kitchen_voice_send':'kitchen_text_send'; row.outcome=outcomes.has(String(event.status))?String(event.status):'unknown'; break;
      case 'kitchen_notice_complete': row.step='kitchen_handoff'; row.outcome=['accepted','blocked','incomplete'].includes(String(event.status))?String(event.status):'unknown'; break;
      case 'kitchen_notice_audio_failed': row.step='kitchen_handoff_audio'; row.outcome='failed'; break;
      case 'model_attempt':
        row.step = 'model'; row.outcome = 'attempted';
        if (typeof event.deployment === 'string' && /^[a-zA-Z0-9_.-]{1,128}$/.test(event.deployment)) row.deployment = event.deployment;
        break;
      case 'model_result': {
        row.step = 'model'; row.outcome = outcomes.has(String(event.status)) ? String(event.status) : 'unknown';
        const usage = event.usage as { inputTokens?: number; outputTokens?: number } | undefined;
        row.inputTokens = number(usage?.inputTokens); row.outputTokens = number(usage?.outputTokens);
        if (typeof event.providerCode === 'string' && /^[a-zA-Z0-9_.-]{1,80}$/.test(event.providerCode)) row.providerCode = event.providerCode;
        break;
      }
      case 'outbound_test_attempt': row.step = 'sample_send'; row.outcome = 'attempted'; break;
      case 'outbound_test_result': row.step = 'sample_send'; row.outcome = outcomes.has(String(event.status)) ? String(event.status) : 'unknown'; break;
      case 'reply_attempt': row.step = 'acknowledgement'; row.outcome = 'attempted'; break;
      case 'reply_result': row.step = 'acknowledgement'; row.outcome = outcomes.has(String(event.status)) ? String(event.status) : 'unknown'; break;
      case 'reply_skipped': row.step = 'acknowledgement'; row.outcome = 'skipped'; break;
      case 'audio_reply_attempt': row.step = 'voice_send'; row.outcome = 'attempted'; break;
      case 'audio_reply_result': row.step = 'voice_send'; row.outcome = outcomes.has(String(event.status)) ? String(event.status) : 'unknown'; break;
      case 'reply_complete': row.step = 'reply'; row.outcome = 'finished'; break;
      case 'reply_plan': row.step = 'voice_workflow'; row.outcome = 'planned'; break;
      case 'reply_ready': row.step = 'voice_workflow'; row.outcome = 'prepared'; break;
      case 'reply_routing': row.step = 'reply_mode'; row.outcome = ['text_only', 'voice_only', 'both'].includes(String(event.outputMode)) ? String(event.outputMode) : event.voiceRequested ? 'both' : 'text_only'; break;
      case 'reply_fallback': row.step = 'voice_workflow'; row.outcome = 'text_fallback'; break;
      case 'artifact_saved': row.step = 'artifact'; row.outcome = 'saved'; break;
      case 'voice_stage_attempt': case 'voice_stage_retry': case 'voice_stage_result': case 'voice_stage_resumed': {
        row.step = 'voice_processing';
        row.outcome = event.kind === 'voice_stage_attempt' ? 'attempted' : event.kind === 'voice_stage_retry' ? 'retried' : event.kind === 'voice_stage_resumed' ? 'resumed' : outcomes.has(String(event.status)) ? String(event.status) : 'unknown';
        if (['download', 'stt', 'tts', 'encode', 'upload'].includes(String(event.stage))) row.stage = String(event.stage);
        break;
      }
      case 'message_received': {
        row.step = 'incoming_message'; row.outcome = 'saved';
        const message = event.message as { context?: { id?: string } } | undefined;
        const parent = message?.context?.id && providerKeys.get(message.context.id);
        if (parent) row.relatedReference = reference(parent);
        break;
      }
      case 'message_status': {
        row.step = 'delivery';
        const status = event.status as { id?: string; status?: string; timestamp?: string; errors?: { code?: number }[] } | undefined;
        row.outcome = outcomes.has(status?.status || '') ? status!.status! : 'unknown';
        const key = status?.id && providerKeys.get(status.id);
        row.reference = reference(key || `unmatched-status:${status?.id || event.key}`);
        const milliseconds = Number(status?.timestamp) * 1000;
        if (Number.isFinite(milliseconds) && milliseconds > 0 && milliseconds <= 8.64e15) row.providerAt = new Date(milliseconds).toISOString();
        row.errorCode = number(status?.errors?.[0]?.code);
        break;
      }
      case 'webhook_diagnostic': {
        row.step = event.step === 'verification' ? 'callback_verification' : 'callback_ingestion';
        row.outcome = outcomes.has(String(event.outcome)) ? String(event.outcome) : 'unknown';
        const counts = event.counts as EvidenceRow['counts'];
        if (counts) row.counts = { messagesSaved: number(counts.messagesSaved) || 0, statusesSaved: number(counts.statusesSaved) || 0,
          duplicates: number(counts.duplicates) || 0, ignored: number(counts.ignored) || 0 };
        break;
      }
      default: continue;
    }
    row.attempt = number(event.attempt);
    if (typeof event.sourceKey === 'string') row.relatedReference = reference(event.sourceKey);
    row.httpStatus = number(event.httpStatus);
    row.errorCode ??= number(event.errorCode);
    row.errorSubcode = number(event.errorSubcode);
    row.durationMs = number(event.durationMs);
    if (typeof event.providerCode === 'string' && /^[a-zA-Z0-9_.-]{1,80}$/.test(event.providerCode)) row.providerCode = event.providerCode;
    if (reasons.has(String(event.reason))) row.reason = String(event.reason);
    rows.push(row);
  }
  return { recordedSteps: rows.length, events: rows.slice(-100) };
}
