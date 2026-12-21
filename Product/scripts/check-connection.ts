import { loadEnvironment, privateDirectory, Settings } from '../src/config.ts';
import { serviceName } from '../src/identity.ts';

// Read-only connectivity checks. Never print URLs with tokens, account IDs, or raw provider errors.
loadEnvironment();
const settings = new Settings(privateDirectory());
const config = settings.config();
const base = settings.read().publicBaseUrl;
async function request(url: string, token?: string): Promise<{ http: number; body: Record<string, any>; networkCode?: string }> {
  try {
    const response = await fetch(url, { ...(token ? { headers: { Authorization: `Bearer ${token}` } } : {}), signal: AbortSignal.timeout(12000) });
    const text = await response.text();
    let body: Record<string, any> = {};
    try { body = JSON.parse(text); } catch { /* Non-JSON gateway failures are not copied into diagnostics. */ }
    return { http: response.status, body };
  } catch (error) { return { http: 0, body: {}, networkCode: (error as { cause?: { code?: string } }).cause?.code || 'unreachable' }; }
}
if (base) {
  const publicCheck = await request(`${base}/health`);
  console.log(JSON.stringify({ at: new Date().toISOString(), step: 'public_health', http: publicCheck.http,
    serviceMatches: publicCheck.body.service === serviceName, storageReady: publicCheck.body.storageReady,
    networkCode: publicCheck.networkCode }));
}
const root = `https://graph.facebook.com/${config.graphVersion}`;
const phone = await request(`${root}/${config.phoneNumberId}?fields=id`, config.accessToken);
console.log(JSON.stringify({ at: new Date().toISOString(), step: 'active_access_token', saved: Boolean(config.accessToken),
  runtimeOverride: Boolean(settings.read().accessToken), http: phone.http, configuredPhoneMatches: phone.body.id === config.phoneNumberId,
  errorCode: phone.body.error?.code, errorSubcode: phone.body.error?.error_subcode }));
const debug = await request(`${root}/debug_token?${new URLSearchParams({ input_token: config.accessToken })}`, config.accessToken);
console.log(JSON.stringify({ step: 'token', http: debug.http, valid: debug.body.data?.is_valid, errorCode: debug.body.error?.code, errorSubcode: debug.body.error?.error_subcode }));
const appId = debug.body.data?.app_id;
if (appId && debug.body.data?.is_valid) {
  const [app, account] = await Promise.all([
    request(`${root}/${appId}/subscriptions`, `${appId}|${config.appSecret}`),
    request(`${root}/${config.wabaId}/subscribed_apps`, config.accessToken),
  ]);
  const subscription = app.body.data?.find((row: any) => row.object === 'whatsapp_business_account');
  console.log(JSON.stringify({ step: 'subscriptions', appHttp: app.http, active: subscription?.active,
    callbackMatches: subscription?.callback_url === `${base}/webhook`, messagesSubscribed: subscription?.fields?.some((field: any) => field.name === 'messages'),
    accountHttp: account.http, matchingApp: account.body.data?.some((row: any) => String(row.whatsapp_business_api_data?.id) === String(appId)),
    appErrorCode: app.body.error?.code, accountErrorCode: account.body.error?.code }));
}
