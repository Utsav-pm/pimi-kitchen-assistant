import { randomBytes, randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { normalizeAzureEndpoint } from './config.ts';
import type {SettingsStore} from './config.ts';
import { answer, readBody } from './webhook.ts';
import type { EventStore } from './store.ts';
import type { ConnectionTest } from './connection-test.ts';
import { connectionEvidence } from './evidence.ts';
import type { ParticipantRoles } from './participants.ts';
import type { CookCheckins } from './checkins.ts';
import type { Kitchen } from './kitchen.ts';
import { household, initialHousehold } from './households.ts';
import type { Rules, Meal, Fact, Shopping, StockCheck } from './households.ts';
import { speechScriptVersion } from './speech-script.ts';
import type { OwnerReview } from './review-page.ts';
import { productName } from './identity.ts';
import type {AgentView} from './agent-view.ts';
import type {MealView} from './meal-view.ts';
import {TrialHouseholds} from './trial-households.ts';
import {verifyWhatsAppToken,tokenFingerprint,tokenCheckView,isTokenCheck,TokenSettingsConflict} from './whatsapp-token.ts';

function html(value: string): string {
  return value.replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]!));
}

export function setupHandler(settings: SettingsStore, journal: EventStore, port: number, connectionTest?: ConnectionTest,
  coordination: { roles?: ParticipantRoles; checkins?: CookCheckins; cookConnectionTest?: ConnectionTest; kitchen?: Kitchen; review?: OwnerReview;agentView?:AgentView;mealView?:MealView;
    tokenVerifier?:typeof verifyWhatsAppToken;now?:()=>number;
    access?:{origin:string;authorize:(request:IncomingMessage)=>Promise<boolean>;csrf:(request:IncomingMessage)=>string} } = {}) {
  const localCsrf = randomBytes(32).toString('hex');
  const trials=coordination.roles?new TrialHouseholds(journal,coordination.roles):undefined;
  const external=coordination.access?new URL(coordination.access.origin):undefined;
  if(external&&(external.protocol!=='https:'||external.pathname!=='/'||!coordination.access?.authorize||!coordination.access.csrf))throw Error('Hosted setup requires authenticated HTTPS access.');
  const hosts = new Set(external?[external.host]:[`127.0.0.1:${port}`, `localhost:${port}`]);
  return async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    if (!request.headers.host || !hosts.has(request.headers.host)) { answer(response, 403, 'Local setup only'); return; }
    if(coordination.access&&!await coordination.access.authorize(request)) {
      if(request.method==='GET'){response.writeHead(303,{Location:'/auth/login','Cache-Control':'no-store'});response.end();}
      else answer(response,401,'Operator sign-in required');return;
    }
    const csrf=coordination.access?.csrf(request)||localCsrf;
    const expectedOrigin=external?.origin||`http://${request.headers.host}`;
    const url = new URL(request.url || '/',expectedOrigin);
    if(url.origin!==expectedOrigin){answer(response,403,'Untrusted request origin');return;}
    if(url.pathname==='/meal-board'||url.pathname==='/meal-board/export'){
      if(request.method!=='GET'){answer(response,405,'Method not allowed');return;}
      if(!coordination.mealView){answer(response,503,'Meal board unavailable');return;}await coordination.mealView.handle(request,response,url);return;
    }
    if(url.pathname==='/coordination'||url.pathname==='/coordination/export'||url.pathname==='/coordination-summary'){
      if(!coordination.agentView){answer(response,503,'Coordinator unavailable');return;}await coordination.agentView.handle(request,response,url);return;
    }
    if(url.pathname==='/review' || url.pathname.startsWith('/review/')){
      if(!coordination.review){answer(response,503,'Private owner review is not available.');return;}
      await coordination.review.handle(request,response,url);return;
    }
    if (url.pathname === '/kitchen-summary' && request.method === 'GET') {
      answer(response,200,JSON.stringify({...coordination.kitchen?.summary(),...coordination.agentView?.summary(),speechScriptVersion}),'application/json'); return;
    }
    if (url.pathname === '/participants') {
      if (request.method !== 'GET') { answer(response, 405, 'Method not allowed'); return; }
      answer(response, 200, JSON.stringify({ participants: coordination.roles?.safeSummary() || [],
        checkins: coordination.checkins?.safeSummary() }), 'application/json'); return;
    }
    if (url.pathname === '/evidence') {
      if (request.method !== 'GET') { answer(response, 405, 'Method not allowed'); return; }
      const storageReady = await journal.healthy();
      answer(response, storageReady ? 200 : 503, JSON.stringify({ storage: journal.backend, storageReady, ...connectionEvidence(journal.events) }), 'application/json'); return;
    }
    if (url.pathname !== '/') { answer(response, 404, 'Not found'); return; }
    if (request.method === 'POST') {
      if (request.headers.origin !== url.origin || request.headers['sec-fetch-site']==='cross-site') { answer(response, 403, 'Invalid origin'); return; }
      let form: URLSearchParams;
      try { form = new URLSearchParams((await readBody(request, 16_384)).toString('utf8')); }
      catch { answer(response, 413, 'Form too large'); return; }
      if (form.get('csrf') !== csrf) { answer(response, 403, 'Reload setup and try again'); return; }
      if(form.get('action')==='processing_control') {
        const control=form.get('control');if(control!=='pause'&&control!=='resume'){answer(response,400,'Invalid processing control');return;}
        await settings.update({processingPaused:control==='pause'});
        response.writeHead(303,{Location:'/?processingSaved=1','Cache-Control':'no-store'});response.end();return;
      }
      if(form.get('action')==='create_trial_household'){
        if(!trials){answer(response,409,'Trial setup requires PostgreSQL.');return;}
        try{const input=JSON.parse(form.get('trialSetup')||'');if(input.mode==='meal')await trials.createMeal(input);else await trials.create(input);}
        catch{answer(response,400,'Trial setup refused. Verify distinct owners, an explicitly approved shared cook, household label and supported settings. An incomplete matching setup can be resumed.');return;}
        response.writeHead(303,{Location:'/?trialReady=1','Cache-Control':'no-store'});response.end();return;
      }
      if (form.get('action') === 'save_household' || form.get('action') === 'review_fact') {
        if(coordination.agentView){answer(response,409,'Use the conversational household instructions and meal catalog. Legacy settings are historical.');return;}
        if (!coordination.kitchen) {answer(response,409,'Household workflow requires PostgreSQL.');return;}
        try {
          const revision=Number(form.get('revision'));
          if (form.get('action')==='review_fact') {
            const action=form.get('decision'); if (action!=='confirm' && action!=='delete') throw new Error();
            await coordination.kitchen.reviewFact(initialHousehold,form.get('factId') || '',action,revision);
          } else {
            const rules=JSON.parse(form.get('rules') || '') as Rules;
            const enabled=(form.get('enabledMeals') || '').split(/[\s,]+/).filter(Boolean);
            await coordination.kitchen.configure(initialHousehold,rules,enabled,revision);
          }
        } catch {answer(response,400,'Household update refused. Check rules/meal IDs and reload if another message changed the state.');return;}
        response.writeHead(303,{Location:'/?houseSaved=1','Cache-Control':'no-store'});response.end();return;
      }
      if (form.get('action') === 'save_cook' || form.get('action') === 'clear_cook') {
        if (!coordination.roles) { answer(response, 409, 'Participant roles require PostgreSQL.'); return; }
        try {
          if (form.get('action') === 'clear_cook') await coordination.roles.unbindCook();
          else await coordination.roles.bindCook(form.get('cookPhone') || '', form.get('cookIsTest') === 'on');
        } catch { answer(response, 400, 'Could not update cook contact. Check that it differs from the owner and inspect role/storage status.'); return; }
        response.writeHead(303, { Location: '/?rolesSaved=1', 'Cache-Control': 'no-store' }); response.end(); return;
      }
      if (form.get('action') === 'save_voice') {
        const previous = settings.voice();
        const key = (form.get('elevenApiKey') || '').trim();
        const voiceId = (form.get('elevenVoiceId') || '').trim();
        const enabled = form.get('voiceEnabled') === 'on';
        if ((key && (!/^[\x21-\x7e]+$/.test(key) || key.length > 4096)) ||
            (voiceId && !/^[a-zA-Z0-9_-]{1,100}$/.test(voiceId)) || (enabled && (!(key || previous.apiKey) || !voiceId))) {
          answer(response, 400, 'Provide a valid ElevenLabs key and selected voice ID.'); return;
        }
        if (enabled && (journal.backend !== 'postgres' || !settings.azure().enabled)) {
          answer(response, 409, 'Voice replies require PostgreSQL and enabled Azure replies.'); return;
        }
        await settings.update({ voiceEnabled: enabled, elevenVoiceId: voiceId, ...(key ? { elevenApiKey: key } : {}) });
        response.writeHead(303, { Location: '/?voiceSaved=1', 'Cache-Control': 'no-store' }); response.end(); return;
      }
      if (form.get('action') === 'save_azure') {
        const previous = settings.azure();
        const enabled = form.get('azureEnabled') === 'on';
        const deployment = (form.get('azureDeployment') || '').trim();
        const key = (form.get('azureApiKey') || '').trim();
        let endpoint = (form.get('azureEndpoint') || '').trim();
        try { if (endpoint) endpoint = normalizeAzureEndpoint(endpoint); }
        catch { answer(response, 400, 'Use the Azure resource HTTPS endpoint, without a key or query string.'); return; }
        if ((deployment && !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(deployment)) ||
            (key && (!/^[\x21-\x7e]+$/.test(key) || key.length > 4096)) ||
            (enabled && (!endpoint || !deployment || !(key || previous.apiKey)))) {
          answer(response, 400, 'Complete the Azure endpoint, deployment name, and API key before enabling replies.'); return;
        }
        if (enabled && journal.backend !== 'postgres') { answer(response, 409, 'Azure replies require the PostgreSQL capture backend.'); return; }
        await settings.update({ azureEndpoint: endpoint, azureDeployment: deployment, azureEnabled: enabled, ...(key ? { azureApiKey: key } : {}) });
        response.writeHead(303, { Location: '/?azureSaved=1', 'Cache-Control': 'no-store' }); response.end(); return;
      }
      if (form.get('action') === 'send_test' || form.get('action') === 'send_cook_test') {
        if(settings.read().processingPaused){answer(response,409,'Sending is paused');return;}
        const test = form.get('action') === 'send_cook_test' ? coordination.cookConnectionTest : connectionTest;
        if (!test) { answer(response, 503, 'Test sending is unavailable.'); return; }
        const operationId = form.get('operationId') || '';
        if (!/^[a-f0-9-]{36}$/.test(operationId)) { answer(response, 400, 'Reload setup and try again'); return; }
        const result = await test.send(operationId);
        response.writeHead(303, { Location: `/?test=${result.status}`, 'Cache-Control': 'no-store' }); response.end(); return;
      }
      if(form.get('action')==='verify_saved_token'){
        const config=settings.config(),expected=tokenFingerprint(config);
        try{
          let check=await (coordination.tokenVerifier||verifyWhatsAppToken)(config,undefined,coordination.now);
          const previous=settings.read().whatsappTokenCheck;
          if(check.status!=='valid'&&check.expiryKind==='unknown'&&isTokenCheck(previous)&&previous.binding===check.binding)check={...check,expiryKind:previous.expiryKind,expiresAt:previous.expiresAt};
          await settings.update({whatsappTokenCheck:check},expected);
          response.writeHead(303,{Location:'/?tokenChecked=1#whatsapp-settings','Cache-Control':'no-store'});response.end();
        }catch(error){response.writeHead(303,{Location:`/?tokenError=${error instanceof TokenSettingsConflict?'conflict':'save_failed'}#whatsapp-settings`,'Cache-Control':'no-store'});response.end();}
        return;
      }
      if (form.has('action')) { answer(response, 400, 'Unknown action'); return; }
      const appSecret = (form.get('appSecret') || '').trim();
      const phone = (form.get('phone') || '').replace(/[+\s()-]/g, '');
      const accessToken = (form.get('accessToken') || '').trim();
      if (coordination.roles && phone !== coordination.roles.active('owner')?.identity) {
        answer(response, 400, 'This form cannot replace the owner identity. Use the separate cook contact controls for cook changes.'); return;
      }
      if (!/^\d{8,15}$/.test(phone) || (appSecret && !/^[a-fA-F0-9]{32}$/.test(appSecret)) || accessToken.length > 4096) {
        answer(response, 400, 'Check the phone number and 32-character Meta App Secret.'); return;
      }
      const current=settings.config(),expected=tokenFingerprint(current);
      const verified=accessToken?await (coordination.tokenVerifier||verifyWhatsAppToken)({...current,accessToken},undefined,coordination.now):undefined;
      if(verified&&verified.status!=='valid'){
        response.writeHead(303,{Location:`/?tokenError=${verified.reason||'unavailable'}#whatsapp-settings`,'Cache-Control':'no-store'});response.end();return;
      }
      try{await settings.update({ allowedSenders: [phone], ...(appSecret ? { appSecret } : {}), ...(accessToken ? { accessToken,whatsappTokenCheck:verified } : {}) },expected);}
      catch(error){response.writeHead(303,{Location:`/?tokenError=${error instanceof TokenSettingsConflict?'conflict':'save_failed'}#whatsapp-settings`,'Cache-Control':'no-store'});response.end();return;}
      response.writeHead(303, { Location: verified?'/?saved=1&tokenVerified=1#whatsapp-settings':'/?saved=1', 'Cache-Control': 'no-store' }); response.end(); return;
    }
    if (request.method !== 'GET') { answer(response, 405, 'Method not allowed'); return; }
    const config = settings.config();
    const data = settings.read();
    const tokenState=tokenCheckView(config,data.whatsappTokenCheck,household(journal.events,initialHousehold)?.rules.timezone||'Asia/Kolkata',(coordination.now||Date.now)());
    const tokenErrors:Record<string,string>={expired:'That token has expired. Generate a fresh token in Meta and try again.',invalid:'Meta rejected that token. Check that you copied the correct current token.',wrong_sender:'That token cannot access the configured WhatsApp sender.',permission_denied:'That token does not have the required WhatsApp access or messaging permission.',unavailable:'Meta could not be reached or could not verify the token. Try again shortly.',malformed_response:'Meta did not return usable verification information. Try again shortly.',configuration:'The WhatsApp sender configuration is incomplete; token verification could not run.',conflict:'The saved token changed during this check. Reload the page and try again.',save_failed:'The settings could not be saved. Reload the page and check the saved status before trying again.'};
    const tokenError=tokenErrors[url.searchParams.get('tokenError')||''];
    const azure = settings.azure();
    const voice = settings.voice();
    const cook = coordination.roles?.active('cook');
    const home=coordination.kitchen && !coordination.agentView ? household(journal.events,initialHousehold) : undefined;
    const mealRows=home?.records.filter((r):r is Meal=>r.kind==='meal') || [];
    const factRows=home?.records.filter((r):r is Fact=>r.kind==='fact' && ['candidate','confirmed'].includes(r.status)) || [];
    const checkRows=home?.records.filter((r):r is StockCheck=>r.kind==='check') || [];
    const shoppingRows=home?.records.filter((r):r is Shopping=>r.kind==='shopping') || [];
    const participants = coordination.roles?.safeSummary() || [];
    const roleRows = participants.map(person => `<li>${person.role === 'owner' ? 'Owner' : person.isTest ? 'Test cook' : 'Cook'}: ${person.active ? 'active' : 'not configured'}; service window ${person.open ? 'open' : 'closed'}${person.expiresAt ? ` until ${html(person.expiresAt)} (UTC)` : ''}</li>`).join('');
    const checkinCounts = coordination.checkins?.safeSummary();
    const state = {
      secret: config.appSecret ? 'Saved' : 'Needed',
      token: tokenState.status,
      received: journal.events.filter(event => event.kind === 'message_received').length,
      accepted: journal.events.filter(event => event.kind === 'reply_result' && event.status === 'accepted').length,
      failed: journal.events.filter(event => event.kind === 'reply_result' && event.status !== 'accepted').length,
      initiated: journal.events.filter(event => event.kind === 'outbound_test_attempt').length,
      initiationAccepted: journal.events.filter(event => event.kind === 'outbound_test_result' && event.status === 'accepted').length,
      initiationFailed: journal.events.filter(event => event.kind === 'outbound_test_result' && event.status !== 'accepted').length,
      delivered: journal.events.filter(event => event.kind === 'message_status' &&
        (event.status as { status?: string })?.status === 'delivered').length,
      modelAttempts: journal.events.filter(event => event.kind === 'model_attempt').length,
      modelCompleted: journal.events.filter(event => event.kind === 'model_result' && event.status === 'completed').length,
    };
    const notices: Record<string, string> = {
      accepted: 'Meta accepted the sample message. Check WhatsApp for delivery and reply to it. Acceptance alone is not delivery.',
      failed: 'Meta rejected the test send. Inspect the recorded provider error and fix configuration before explicitly trying again.',
      unknown: 'The send outcome is uncertain. It will not be sent again automatically; inspect WhatsApp and the saved evidence.',
      pending: 'A test send is pending or has no recorded outcome. It will not be resent; inspect the saved evidence.',
      not_configured: 'Complete local credentials and configure exactly one owner before sending.',
    };
    const noticeKey = url.searchParams.get('test') || '';
    const notice = Object.hasOwn(notices, noticeKey) ? notices[noticeKey] : undefined;
    const evidence = connectionEvidence(journal.events);
    const diagnosticRows = evidence.events.slice(-30).map(row => `<tr><td>${html(row.at)}</td><td>${html(row.reference || '—')}${row.relatedReference ? `<br>reply to ${html(row.relatedReference)}` : ''}</td><td>${html(row.step)}</td><td>${html(row.outcome)}</td><td>${html([
      row.attempt !== undefined ? `attempt ${row.attempt}` : '', row.httpStatus ? `HTTP ${row.httpStatus}` : '',
      row.errorCode !== undefined ? `code ${row.errorCode}` : '', row.errorSubcode !== undefined ? `subcode ${row.errorSubcode}` : '', row.reason || '',
      row.durationMs !== undefined ? `${row.durationMs} ms` : '', row.providerAt ? `provider time ${row.providerAt}` : '',
      row.providerCode ? `provider code ${row.providerCode}` : '', row.deployment ? `deployment ${row.deployment}` : '',
      row.stage ? `stage ${row.stage}` : '',
      row.inputTokens !== undefined ? `input ${row.inputTokens} / output ${row.outputTokens} tokens` : '',
      row.counts ? `saved ${row.counts.messagesSaved} messages / ${row.counts.statusesSaved} statuses; duplicates ${row.counts.duplicates}; ignored ${row.counts.ignored}` : '',
    ].filter(Boolean).join('; '))}</td></tr>`).join('');
    response.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'");
    // Preserve the origin on same-origin form POSTs; no-referrer can produce Origin: null.
    response.setHeader('Referrer-Policy', 'same-origin');
    answer(response, 200, `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<title>${productName} — ${external?'setup':'local setup'}</title><style>body{font:16px system-ui;max-width:720px;margin:48px auto;padding:0 24px;line-height:1.6}input{display:block;box-sizing:border-box;width:100%;padding:10px;margin:6px 0 20px}button{padding:12px 24px}code{overflow-wrap:anywhere}section{border-top:1px solid #ddd;margin-top:28px;padding-top:18px}small{color:#555}</style>
<h1>${productName}</h1><p>${external?'Private operator configuration and workflow review.':'Private local configuration and workflow review. This page is not exposed through the webhook tunnel.'}</p><p>Active storage: <b>${journal.backend === 'postgres' ? external?'PostgreSQL':'Local PostgreSQL' : 'Private journal'}</b>.</p>
${external?`<form method="post" action="/auth/logout"><input type="hidden" name="csrf" value="${html(csrf)}"><button>Sign out of operator sessions</button></form>`:''}
<section><h2>Processing control</h2><p>${data.processingPaused?'New processing is paused. Captured inputs remain queued; in-flight operations may finish.':'Processing is enabled.'}</p>
<form method="post"><input type="hidden" name="csrf" value="${csrf}"><input type="hidden" name="action" value="processing_control"><button name="control" value="${data.processingPaused?'resume':'pause'}">${data.processingPaused?'Resume processing':'Pause new processing'}</button></form></section>
${coordination.review?'<p><a href="/review"><b>Open private owner review</b></a> — conversations, audio, interpretations, list changes, outcomes and JSON export.</p>':''}
${coordination.agentView?'<p><a href="/coordination"><b>Open household rules, meals and coordination tasks</b></a> — current instructions, usual ingredients, pending questions and reviewed messages.</p>':''}
${coordination.mealView?'<p><a href="/meal-board">Meal-outcome board</a> — current meals, ingredients, cooking and pending responsibilities. Empty until the new policy is explicitly activated.</p>':''}
${url.searchParams.get('saved') === '1' ? `<p role="status" style="padding:14px;background:#e9f7ee;border:1px solid #72ad85"><b>WhatsApp settings saved.</b> ${url.searchParams.get('tokenVerified')==='1'?'The token was verified with Meta before saving. ':''}${external?'Changes take effect without restarting Pimi.':'Saving here does not register the webhook automatically.'}</p>` : ''}
${notice ? `<p role="status">${html(notice)}</p>` : ''}
${url.searchParams.get('azureSaved') === '1' ? '<p role="status"><b>Azure settings saved.</b> Saved settings do not by themselves prove a successful model call.</p>' : ''}
${url.searchParams.get('voiceSaved') === '1' ? '<p role="status"><b>ElevenLabs settings saved.</b> Actual generation and phone playback still need to be verified.</p>' : ''}
${url.searchParams.get('rolesSaved') === '1' ? '<p role="status"><b>Cook contact updated.</b> Previous bindings/history are retained. Meta test-recipient verification is a separate step.</p>' : ''}
${url.searchParams.get('houseSaved') === '1' ? '<p role="status"><b>Household settings saved.</b> Existing meal requests retain their original rules.</p>' : ''}
${url.searchParams.get('trialReady')==='1'?'<p role="status"><b>Trial household configured.</b> Its members, routines and empty catalog are independent.</p>':''}
${trials?`<details><summary>Private trial household enrollment</summary><p>For a separately approved blank household, use mode "meal" with a unique home:trial:slug, distinct owner/cook phone identities, cookIsTest and optional additionalOwners. Its first chat starts selectable language setup; no catalog, memories or routine is copied. Enrollment sends no message. Legacy setup without mode "meal" requires explicit rules and legacy owner/cook preferences.</p><form method="post"><input type="hidden" name="csrf" value="${csrf}"><input type="hidden" name="action" value="create_trial_household"><label>Approved setup JSON<textarea name="trialSetup" rows="12" style="width:100%" required autocomplete="off"></textarea></label><button>Create approved trial household</button></form></details>`:''}
${home ? `<section><h2>Household meal assistant</h2><p>Meal/kitchen coordination only. Restaurant, nutrition and unrelated requests get a scope reply. Fresh checklists start a household-duration stock check only after primary audio delivery. Existing untimed handoffs are preserved. Signup remains later work.</p>
<form method="post"><input type="hidden" name="csrf" value="${csrf}"><input type="hidden" name="action" value="save_household"><input type="hidden" name="revision" value="${home.revision}">
<label>Household rules (JSON; check duration 60–3600 seconds)<textarea name="rules" rows="14" style="width:100%">${html(JSON.stringify(home.rules,null,2))}</textarea></label>
<label>Reviewed enabled meal IDs, separated by commas<input name="enabledMeals" value="${html(mealRows.filter(m=>m.status==='enabled').map(m=>m.id).join(', '))}"></label><button>Save household rules and meals</button></form>
<details><summary>Saved meal candidates (${mealRows.length})</summary><ul>${mealRows.map(m=>`<li><b>${html(m.id)}</b> ${html(m.name)} — ${html(m.category)}; ${html(m.evidence)}; ${m.status}</li>`).join('')}</ul></details>
<details><summary>Private memory review (${factRows.length})</summary>${factRows.map(f=>`<p>${html(f.label)}: ${html(f.value)} (${f.status}; ${html(f.validUntil || 'no expiry')})</p><form method="post"><input type="hidden" name="csrf" value="${csrf}"><input type="hidden" name="action" value="review_fact"><input type="hidden" name="revision" value="${home.revision}"><input type="hidden" name="factId" value="${html(f.id)}"><button name="decision" value="confirm">Confirm</button><button name="decision" value="delete">Forget</button></form>`).join('')}</details>
<details><summary>Stock checks and final snapshots</summary>${checkRows.map(c=>`<p>${html(c.status)} — ${c.durationSeconds} seconds${c.deadline?`; deadline ${html(c.deadline)} UTC`:''}${c.reason?`; ${html(c.reason)}`:''}</p>`).join('')}${shoppingRows.slice(-5).map(s=>`<pre style="white-space:pre-wrap">${html(s.text)}</pre>`).join('')}</details>
<p><a href="/kitchen-summary">Content-free workflow status</a>. Pending essentials join the next eligible final snapshot; list delivery is not purchase confirmation.</p></section>` : ''}
<section id="whatsapp-settings"><h2>WhatsApp connection</h2>
${tokenError?`<p role="alert"><b>Token not saved.</b> ${html(tokenError)} Existing saved settings were kept.</p>`:''}
${url.searchParams.get('tokenChecked')==='1'?'<p role="status">Saved-token check finished. See its result below.</p>':''}
<p>Token status: <b id="token-status">${html(state.token)}</b><br>Expires at: <span id="token-expiry">${html(tokenState.expiry)}</span><br>Last checked: <span id="token-checked-at">${html(tokenState.checked)}</span></p>
<small>${html(tokenState.note)} Refresh this page to update the time-based expiry status.</small>
<p>Meta App Secret: <b>${state.secret}</b>. Secret fields stay blank so stored credentials are not exposed.</p>
<form method="post" id="whatsapp-settings-form"><input type="hidden" name="csrf" value="${csrf}">
<label>Owner WhatsApp number, including country code<input name="phone" value="${html(config.allowedSenders[0] || '')}" autocomplete="off" ${coordination.roles ? 'readonly' : ''} required></label>
<label>Meta App Secret<input name="appSecret" type="password" autocomplete="new-password" placeholder="App settings → Basic → App secret → Show"></label>
<small>This is the App Secret, not your WhatsApp access token. Leave blank to keep an already saved secret.</small>
<details><summary>Replace an expired WhatsApp access token</summary><input name="accessToken" type="password" autocomplete="new-password" placeholder="Leave blank to keep the saved token"></details>
<small>A new token is checked with Meta before saving. Leave it blank to keep the current token.</small><button>Save WhatsApp settings</button></form>
${config.accessToken?`<form method="post" id="verify-token-form"><input type="hidden" name="csrf" value="${csrf}"><input type="hidden" name="action" value="verify_saved_token"><button>Check saved token</button></form>`:''}</section>
${coordination.roles ? `<section><h2>Owner and cook</h2><p>Household timezone: Asia/Kolkata. Phone contacts appear only on this local page.</p><ul>${roleRows}</ul>
<form method="post"><input type="hidden" name="csrf" value="${csrf}"><input type="hidden" name="action" value="save_cook">
<label>Active cook WhatsApp number<input name="cookPhone" value="${html(cook?.identity || '')}" autocomplete="off" required></label>
<label><input style="display:inline;width:auto" type="checkbox" name="cookIsTest" ${!cook || cook.isTest ? 'checked' : ''}> This is a test-cook contact</label>
<button>Save cook contact</button></form><p>Saving a different contact deactivates the previous cook. Changing the test flag starts a new binding/history scope. Existing test messages are never relabelled as the real cook's messages.</p>
${cook ? `<form method="post"><input type="hidden" name="csrf" value="${csrf}"><input type="hidden" name="action" value="clear_cook"><button>Deactivate cook contact</button></form>` : ''}
<p>${coordination.kitchen?'The cook can ask naturally what to make for dinner, breakfast or lunch. Household rules determine the date/group. Private conversations stay separate.':'Add/verify the contact in Meta’s test recipient list if needed, then send an explicit check-in from the cook account.'}</p>
${cook && coordination.cookConnectionTest ? `<form method="post"><input type="hidden" name="csrf" value="${csrf}"><input type="hidden" name="action" value="send_cook_test"><input type="hidden" name="operationId" value="${randomUUID()}"><button>Send Meta sample to active cook</button></form>` : ''}
<p>Check-in requests: ${checkinCounts?.queued || 0}; API accepted: ${checkinCounts?.accepted || 0}; window-blocked: ${checkinCounts?.blocked || 0}; cancelled: ${checkinCounts?.cancelled || 0}; failed/uncertain: ${checkinCounts?.failedOrUncertain || 0}.</p>
<p>The cook's message does not open the owner's window. No owner-check-in template is configured, so closed-window notifications are recorded as blocked and are not silently sent later. Open the owner's window, then send a fresh check-in. <a href="/participants">View safe role/window status</a>.</p></section>` : ''}
<section><h2>Azure AI replies</h2><p>Mode: <b>${azure.enabled ? 'AI replies enabled' : 'Fixed connection reply'}</b><br>Azure key: <b>${azure.apiKey ? 'Saved (not displayed)' : 'Needed'}</b></p>
<form method="post"><input type="hidden" name="csrf" value="${csrf}"><input type="hidden" name="action" value="save_azure">
<label>Azure resource endpoint<input name="azureEndpoint" value="${html(azure.endpoint)}" placeholder="https://resource.openai.azure.com/openai/v1/"></label>
<label>Existing deployment name<input name="azureDeployment" value="${html(azure.deployment)}" placeholder="gpt-5.6-luna"></label>
<label>Azure API key<input type="password" name="azureApiKey" autocomplete="new-password" placeholder="Leave blank to keep the saved Azure key"></label>
<label><input style="display:inline;width:auto" type="checkbox" name="azureEnabled" ${azure.enabled ? 'checked' : ''}> Enable owner text AI replies</label>
<button>Save Azure settings</button></form><p>Context is bounded. Model attempts: ${state.modelAttempts}; completed: ${state.modelCompleted}. Token usage and timings are recorded; monetary cost remains unknown until the applicable rate is verified. ${coordination.kitchen?'Meal-only routing, source-backed facts, timed stock checks and final shopping snapshots are connected.':'Kitchen actions are not connected.'}</p></section>
<section><h2>ElevenLabs voice notes</h2><p>Voice mode: <b>${voice.enabled ? 'Enabled' : 'Disabled'}</b><br>ElevenLabs key: <b>${voice.apiKey ? 'Saved (not displayed)' : 'Needed'}</b><br>Selected profile: ${html(voice.voiceName || 'Not selected')}<br>Models: ${html(voice.sttModel)} / ${html(voice.ttsModel)}</p>
<form method="post"><input type="hidden" name="csrf" value="${csrf}"><input type="hidden" name="action" value="save_voice">
<label>ElevenLabs API key<input name="elevenApiKey" type="password" autocomplete="new-password" placeholder="Leave blank to keep saved ElevenLabs key"></label>
<label>Selected voice ID<input name="elevenVoiceId" value="${html(voice.voiceId)}"></label>
<label><input style="display:inline;width:auto" type="checkbox" name="voiceEnabled" ${voice.enabled ? 'checked' : ''}> Enable voice notes</label><button>Save ElevenLabs settings</button></form>
<p>Normal voice input gets spoken Hinglish plus Roman-script Hinglish text; normal typed input gets text only. Explicit “only voice” sends no written reply, and “only text” sends no audio. Requests apply to the current message, not later turns. <code>/voice</code>, <code>/text</code>, and <code>/both</code> explicitly select the three modes. Voice failure may produce a brief text fallback rather than silence. Incoming notes: up to 5 minutes, 16 MB and 6,000 transcript characters. Voice-enabled replies use a 1,024-token paired-output ceiling. Originals, transcripts, scripts and generated audio remain private and backed up.</p></section>
<section><h2>Connect Meta's webhook</h2><p>Callback URL:<br><code>${html(data.publicBaseUrl ? `${data.publicBaseUrl}/webhook` : 'Tunnel has not been started yet.')}</code></p>
<label>Verify token<input readonly value="${html(config.verifyToken)}"></label>
<p>Use these in Meta's webhook configuration, verify/save, and subscribe to <b>messages</b>. Then send a <b>new text message</b> to the test number.</p>
<p>GET verification can work before the App Secret is saved. Incoming POST events are rejected until the App Secret and allowed sender are configured.</p></section>
${connectionTest ? `<section><h2>Send through our service</h2><p>After connecting Meta's webhook, send the <b>hello_world (en_US)</b> sample template to your configured WhatsApp number. Reply with a text message; this service will save it and send ${azure.enabled ? 'an AI reply' : 'a fixed acknowledgement'}. This requires a valid token and the sample template in your test account.</p><form method="post"><input type="hidden" name="csrf" value="${csrf}"><input type="hidden" name="action" value="send_test"><input type="hidden" name="operationId" value="${randomUUID()}"><button>Send sample message through our service</button></form><p>An accepted or uncertain test send will not be repeated on another click. Fix a definite rejection before explicitly retrying.</p></section>` : ''}
<section><h2>Connection evidence</h2><p>Service-initiated attempts: ${state.initiated}<br>Service-initiated API acceptances: ${state.initiationAccepted}<br>Service-initiated failed/uncertain results: ${state.initiationFailed}<br>Received messages: ${state.received}<br>Reply API acceptances: ${state.accepted}<br>Failed/uncertain sends: ${state.failed}<br>Delivered status events: ${state.delivered}</p><p>Refresh to update. API acceptance is not delivery. Messages, model evidence and delivery callbacks are retained in private storage.</p></section>
<section><h2>Debugging timeline</h2><p>Latest 30 recorded steps, with UTC timestamps and shared references. A callback verification check is not an incoming message. Original conversation/model content stays in private storage; this view omits messages, phone numbers, and credentials. <a href="/evidence">View latest 100 steps as JSON</a>.</p><div style="overflow-x:auto"><table><thead><tr><th>Time (UTC)</th><th>Reference</th><th>Step</th><th>Outcome</th><th>Details</th></tr></thead><tbody>${diagnosticRows || '<tr><td colspan="5">No recorded steps yet.</td></tr>'}</tbody></table></div></section></html>`, 'text/html; charset=utf-8');
  };
}
