import type { AzureConfig } from './config.ts';
import { normalizeAzureEndpoint } from './config.ts';
import { feminineFirstPerson } from './feminine.ts';
import { sendsVoice } from './reply-mode.ts';
import type { ReplyMode } from './reply-mode.ts';

export type ModelRequest = {
  model: string;
  instructions: string;
  input: { role: 'user' | 'assistant'; content: string }[];
  max_output_tokens: number;
  reasoning: { effort: 'none' };
  text: { verbosity: 'low'; format?: Record<string, unknown> };
  store: false;
};
export type ModelResult = {
  status: 'completed' | 'failed' | 'unknown' | 'incomplete';
  outputText?: string;
  speechText?: string;
  replyInVoice?: boolean;
  outputMode?: ReplyMode;
  grammarAdjusted?: boolean;
  responseId?: string;
  model?: string;
  response?: Record<string, unknown>;
  httpStatus?: number;
  providerCode?: string;
  reason?: string;
  durationMs?: number;
  usage?: { inputTokens: number; outputTokens: number; totalTokens: number; cachedInputTokens?: number; reasoningTokens?: number };
};
function tokenCount(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}
export async function generateAzure(config: AzureConfig, request: ModelRequest, fetcher: typeof fetch = fetch): Promise<ModelResult> {
  const started = performance.now();
  const timed = (result: ModelResult): ModelResult => ({ ...result, durationMs: Math.round(performance.now() - started) });
  let endpoint: string;
  try {
    endpoint = normalizeAzureEndpoint(config.endpoint);
    if (!config.apiKey || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(config.deployment) || request.model !== config.deployment) throw new Error();
  } catch { return timed({ status: 'failed', reason: 'azure_configuration_invalid' }); }
  let httpStatus: number | undefined;
  try {
    const response = await fetcher(`${endpoint}responses`, { method: 'POST', redirect: 'error',
      headers: { 'Content-Type': 'application/json', 'api-key': config.apiKey }, body: JSON.stringify(request), signal: AbortSignal.timeout(30000) });
    httpStatus = response.status;
    const body = await response.json() as Record<string, any>;
    if (!body || typeof body !== 'object' || Array.isArray(body)) return timed({ status: 'unknown', httpStatus, reason: 'azure_invalid_response' });
    const providerCode = typeof body.error?.code === 'string' && /^[a-zA-Z0-9_.-]{1,80}$/.test(body.error.code) ? body.error.code : undefined;
    if (!response.ok) return timed({ status: response.status >= 500 ? 'unknown' : 'failed', httpStatus, providerCode, reason: 'azure_api_error', response: body });
    const items = Array.isArray(body.output) ? body.output : [];
    const parts = items.filter(item => item.type === 'message' && item.role === 'assistant').flatMap(item => Array.isArray(item.content) ? item.content : []);
    const outputText = parts.filter(part => part.type === 'output_text' && typeof part.text === 'string').map(part => part.text).join('\n').trim();
    const inputTokens = tokenCount(body.usage?.input_tokens), outputTokens = tokenCount(body.usage?.output_tokens), totalTokens = tokenCount(body.usage?.total_tokens);
    const usage = inputTokens !== undefined && outputTokens !== undefined && totalTokens !== undefined ? {
      inputTokens, outputTokens, totalTokens, cachedInputTokens: tokenCount(body.usage?.input_tokens_details?.cached_tokens),
      reasoningTokens: tokenCount(body.usage?.output_tokens_details?.reasoning_tokens),
    } : undefined;
    const common = { httpStatus, providerCode, response: body, responseId: typeof body.id === 'string' ? body.id : undefined,
      model: typeof body.model === 'string' ? body.model : undefined, usage };
    if (body.status !== 'completed') return timed({ ...common, status: body.status === 'incomplete' ? 'incomplete' : 'failed', reason: 'azure_incomplete_response' });
    if (parts.some(part => part.type === 'refusal')) return timed({ ...common, status: 'failed', reason: 'azure_refusal' });
    if (request.text.format?.name === 'kitchen_intent' || request.text.format?.name === 'kitchen_speech' || request.text.format?.name === 'kitchen_speech_review') {
      if (!outputText || outputText.length > 18000) return timed({ ...common, status: 'failed', reason: 'azure_invalid_kitchen_response' });
      try { JSON.parse(outputText); } catch { return timed({ ...common, status: 'failed', reason: 'azure_invalid_kitchen_response' }); }
      // Domain validation is performed by the household workflow, never sent as a chat answer.
      return timed({ ...common, status: 'completed', outputText });
    }
    if (request.text.format) {
      const schema = request.text.format.schema as { properties?: { output_mode?: { enum?: unknown[] } } } | undefined;
      const expectedMode = schema?.properties?.output_mode?.enum?.[0];
      if (!['text_only', 'voice_only', 'both'].includes(String(expectedMode))) return timed({ ...common, status: 'failed', reason: 'azure_invalid_voice_response' });
      const outputMode = expectedMode as ReplyMode;
      const expectedVoice = sendsVoice(outputMode);
      let reply: { text?: unknown; speech_hi?: unknown; output_mode?: unknown };
      try { reply = JSON.parse(outputText); } catch { return timed({ ...common, status: 'failed', reason: 'azure_invalid_voice_response' }); }
      if (!reply || typeof reply.text !== 'string' || !reply.text.trim() || reply.text.length > 3000 ||
          !['text_only', 'voice_only', 'both'].includes(String(reply.output_mode)) || typeof reply.speech_hi !== 'string' || reply.speech_hi.length > 3000 ||
          (expectedVoice && (!reply.speech_hi.trim() || !/[\u0900-\u097f]/.test(reply.speech_hi)))) {
        return timed({ ...common, status: 'failed', reason: 'azure_invalid_voice_response' });
      }
      if (/[\u0900-\u097f]/.test(reply.text)) return timed({ ...common, status: 'failed', reason: 'azure_written_script_invalid' });
      const written = feminineFirstPerson(reply.text.trim()), spoken = expectedVoice === false ? '' : feminineFirstPerson(reply.speech_hi.trim());
      if (written.length > 3000 || spoken.length > 3000) return timed({ ...common, status: 'failed', reason: 'azure_output_too_long' });
      return timed({ ...common, status: 'completed', outputText: written, speechText: spoken, outputMode, replyInVoice: expectedVoice,
        grammarAdjusted: written !== reply.text.trim() || spoken !== reply.speech_hi.trim() });
    }
    if (!outputText || outputText.length > 3000) return timed({ ...common, status: 'failed', reason: outputText ? 'azure_output_too_long' : 'azure_empty_output' });
    return timed({ ...common, status: 'completed', outputText });
  } catch (error) {
    return timed({ status: 'unknown', httpStatus, reason: error instanceof Error && error.name === 'TimeoutError' ? 'azure_timeout' :
      error instanceof SyntaxError ? 'azure_invalid_response' : 'azure_network_error' });
  }
}
