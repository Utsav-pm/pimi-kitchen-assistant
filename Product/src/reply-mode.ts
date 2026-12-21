export type ReplyMode = 'text_only' | 'voice_only' | 'both';
export type ReplyRouting = { mode: ReplyMode; reason: 'command' | 'explicit_text_only' | 'explicit_voice_only' | 'explicit_both' | 'text_request' | 'voice_request' | 'default_text' | 'default_audio' };
export const routingVersion = 'reply-mode-v2';
const hindiWord = (pattern: string) => new RegExp(`(?<![\\u0900-\\u097f])(?:${pattern})(?![\\u0900-\\u097f])`, 'g');

// Normalize control vocabulary only. Never modify the original message/transcript.
export function normalizeModeCommand(text: string): string {
  return text.normalize('NFKC').toLowerCase().replace(/[\u200b-\u200d\ufeff\u093c]/g, '')
    .replace(/\bdon['’]t\b|\bdo\s+not\b/g, ' no ')
    .replace(/(^|[\s(])(?:“[^”]*”|‘[^’]*’|"[^"]*"|'[^']*')/g, '$1 ')
    .replace(/टेक्स्ट|टेक्सट|टेक्स|टेक्स्ट्/g, ' text ')
    .replace(/आवाज|ऑडियो|आडियो|वॉइस|वोइस|वाइस|वॉईस/g, ' voice ')
    .replace(hindiWord('नहीं|नही|मत|बिना|न'), ' no ')
    .replace(hindiWord('सिर्फ|सिरफ|केवल|ओनली|बस|ही'), ' only ')
    .replace(hindiWord('दोनों'), ' both ').replace(hindiWord('और'), ' and ')
    .replace(hindiWord('में'), ' in ').replace(hindiWord('रिप्लाई|जवाब|उत्तर'), ' reply ')
    .replace(hindiWord('भेजना|भेजो|भेजिए|भेज|देना|दीजिए'), ' send ')
    .replace(hindiWord('लिखकर|लिख\\s*कर'), ' in text reply ')
    .replace(/\b(?:audio|awaaz|awaz|aawaz|voicenote)\b/g, 'voice')
    .replace(/\b(?:sirf|sirph|keval|bas|just)\b/g, 'only')
    .replace(/\b(?:nahi|nahin|nhi|mat|without|not)\b/g, 'no')
    .replace(/\b(?:mein|me)\b/g, 'in')
    .replace(/\b(?:jawab|respond|response|answer)\b/g, 'reply')
    .replace(/\b(?:bhejo|bhejna|bhejiye|dena|dijiye)\b/g, 'send')
    .replace(/\b(?:dono|donon)\b/g, 'both').replace(/\baur\b/g, 'and')
    .replace(/[-–—]/g, ' ').replace(/\s+/g, ' ').trim();
}

export function selectReplyMode(text: string, inputType: string): ReplyRouting {
  const raw = text.trim();
  if (/^\/text(?:\s|$)/i.test(raw)) return { mode: 'text_only', reason: 'command' };
  if (/^\/voice(?:\s|$)/i.test(raw)) return { mode: 'voice_only', reason: 'command' };
  if (/^\/both(?:\s|$)/i.test(raw)) return { mode: 'both', reason: 'command' };
  const value = normalizeModeCommand(raw);
  const negated = (mode: 'text' | 'voice') => new RegExp(`\\bno(?:\\s+(?:send|give|reply|in|the|a|any|please|need|to|for)){0,6}\\s+${mode}\\b|\\b${mode}(?:\\s+(?:note|in))?\\s+no(?:\\s+(?:send|reply|please|needed)|[.!?।,;]|$)`).test(value);
  const only = (mode: 'text' | 'voice') => new RegExp(`\\bonly(?:\\s+(?:in|the|a|an|only|please|reply)){0,5}\\s+${mode}\\b|\\b${mode}(?:\\s+(?:note|in|reply)){0,3}\\s+(?:only|hi)\\b`).test(value);
  const noVoice = negated('voice'), noText = negated('text');
  if (noVoice) return { mode: 'text_only', reason: 'explicit_text_only' };
  if (noText) return { mode: 'voice_only', reason: 'explicit_voice_only' };
  const both = /\b(?:voice(?:\s+note)?\s*(?:and|&)\s*text|text\s*(?:and|&)\s*voice|both\s+(?:in\s+)?(?:voice|text)|(?:voice|text)(?:\s+note)?\s+both)\b/.test(value);
  if (both) return { mode: 'both', reason: 'explicit_both' };
  if (only('text')) return { mode: 'text_only', reason: 'explicit_text_only' };
  if (only('voice')) return { mode: 'voice_only', reason: 'explicit_voice_only' };
  if (/\breply\s+(?:only\s+)?in\s+text\b|\btext\s+in\s+(?:only\s+)?(?:reply|send)\b|\bin\s+text\s+reply\b/.test(value)) return { mode: 'text_only', reason: 'text_request' };
  if (/\b(?:reply|say|speak)\b[^.!?।;\n]{0,45}\bvoice\b|\b(?:send|give)\b[^.!?।;\n]{0,35}\bvoice\b|\bvoice(?:\s+note)?\s+(?:in\s+)?(?:reply|bolo|batao|send)\b|^voice(?:\s+please|\s+pls)?[.!?]?$/.test(value)) return { mode: 'both', reason: 'voice_request' };
  return inputType === 'audio' ? { mode: 'both', reason: 'default_audio' } : { mode: 'text_only', reason: 'default_text' };
}

export const sendsVoice = (mode: ReplyMode) => mode !== 'text_only';
export const sendsText = (mode: ReplyMode) => mode !== 'voice_only';
// Compatibility for callers that only need to know whether synthesis is required.
export const requestedVoiceReply = (text: string, inputType: string) => sendsVoice(selectReplyMode(text, inputType).mode);
