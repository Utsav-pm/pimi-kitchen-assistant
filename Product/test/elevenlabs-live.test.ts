import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadEnvironment, privateDirectory, Settings } from '../src/config.ts';
import type { VoiceConfig } from '../src/config.ts';
import { supportedSpeechLanguages } from '../src/elevenlabs.ts';
import { VoiceError } from '../src/media.ts';

// Opt-in live connectivity probe for the ElevenLabs account. It is skipped unless explicitly requested:
//   KITCHEN_ELEVEN_LIVE=1 node --test test/elevenlabs-live.test.ts
// Every check here is read-only and free — nothing is synthesized or transcribed, so no credits are spent.
// Speech generation itself stays behind the separately approved paid probes in scripts/test-voice.ts.

const live = process.env.KITCHEN_ELEVEN_LIVE === '1';
let voice: VoiceConfig | undefined;
if (live) {
  try { loadEnvironment(); voice = new Settings(privateDirectory()).voice(); } catch { voice = undefined; }
}
const configured = voice?.enabled === true && !!voice.apiKey && !!voice.voiceId;
const skip = !live ? 'set KITCHEN_ELEVEN_LIVE=1 to contact the live ElevenLabs account'
  : !configured ? 'no enabled ElevenLabs key and voice are configured in the private settings' : false;

test('the live account accepts the configured key and reports the configured model as speakable', { skip }, async () => {
  const languages = await supportedSpeechLanguages(voice!);
  assert.ok(languages.length > 0, `the configured TTS model ${voice!.ttsModel} reported no speakable languages`);
  console.log(JSON.stringify({ at: new Date().toISOString(), step: 'elevenlabs_catalogue', profile: voice!.voiceName,
    model: voice!.ttsModel, reachable: true, speakableLanguages: languages.length,
    hindiSupported: languages.includes('hi'), englishSupported: languages.includes('en') }));
});

test('a wrong key is rejected by the live account instead of appearing to succeed', { skip }, async () => {
  const error = await supportedSpeechLanguages({ ...voice!, apiKey: `${voice!.apiKey}-not-a-real-key` })
    .then(() => { throw new Error('A wrong key must not be accepted'); }, (reason: unknown) => reason);
  assert.ok(error instanceof VoiceError, `Expected a VoiceError, received ${(error as Error).name}`);
  assert.equal(error.reason, 'eleven_api_error');
  assert.ok([401, 403].includes(error.httpStatus ?? 0), `Expected 401/403 for a wrong key, received ${error.httpStatus}`);
  console.log(JSON.stringify({ at: new Date().toISOString(), step: 'elevenlabs_bad_key', http: error.httpStatus, providerCode: error.providerCode }));
});

test('the configured voice id is visible to this key', { skip }, async () => {
  // Not an assertion of the pipeline contract: a key without voices_read is still able to synthesize,
  // so a 401/403 here is reported rather than treated as a connection failure.
  const response = await fetch(`https://api.elevenlabs.io/v1/voices/${encodeURIComponent(voice!.voiceId)}`,
    { headers: { 'xi-api-key': voice!.apiKey }, redirect: 'error', signal: AbortSignal.timeout(8000) });
  if (!response.ok) {
    console.log(JSON.stringify({ at: new Date().toISOString(), step: 'elevenlabs_voice_lookup', http: response.status,
      note: 'Only a permission-scoped answer; speech generation does not require voices_read.' }));
    return;
  }
  const body = await response.json() as { voice_id?: string };
  console.log(JSON.stringify({ at: new Date().toISOString(), step: 'elevenlabs_voice_lookup', http: response.status,
    voiceMatchesConfiguration: body.voice_id === voice!.voiceId }));
  assert.equal(body.voice_id, voice!.voiceId, 'the saved voice id does not resolve to the same voice');
});
