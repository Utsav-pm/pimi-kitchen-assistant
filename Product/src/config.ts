import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import {checkTokenUpdate} from './whatsapp-token.ts';
import type {WhatsAppTokenCheck} from './whatsapp-token.ts';

export type SettingsData = {
  verifyToken: string;
  appSecret?: string;
  allowedSenders?: string[];
  accessToken?: string;
  publicBaseUrl?: string;
  databaseUrl?: string;
  storageBackend?: 'journal' | 'postgres';
  azureEndpoint?: string;
  azureDeployment?: string;
  azureApiKey?: string;
  azureEnabled?: boolean;
  elevenApiKey?: string;
  elevenVoiceId?: string;
  elevenVoiceName?: string;
  voiceEnabled?: boolean;
  pendingCookPhone?: string;
  pendingCookIsTest?: boolean;
  processingPaused?: boolean;
  whatsappTokenCheck?:WhatsAppTokenCheck;
};

export type VoiceConfig = { apiKey: string; voiceId: string; voiceName: string; enabled: boolean; sttModel: string; ttsModel: string };

export type AzureConfig = { endpoint: string; deployment: string; apiKey: string; enabled: boolean };

export function normalizeAzureEndpoint(value: string): string {
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash || url.port ||
      !/^[a-z0-9][a-z0-9-]*\.(?:openai\.azure\.com|services\.ai\.azure\.com)$/.test(url.hostname) ||
      !['/', '/openai/v1', '/openai/v1/'].includes(url.pathname)) throw new Error('Use the resource Azure OpenAI v1 HTTPS endpoint.');
  return `${url.origin}/openai/v1/`;
}

export type RuntimeConfig = {
  verifyToken: string;
  appSecret: string;
  accessToken: string;
  allowedSenders: string[];
  phoneNumberId: string;
  wabaId: string;
  graphVersion: string;
};

export interface SettingsStore {
  read():SettingsData;
  update(patch:Partial<SettingsData>,expectedTokenFingerprint?:string):void|Promise<void>;
  config():RuntimeConfig;
  databaseUrl():string;
  storageBackend():'journal'|'postgres';
  azure():AzureConfig;
  voice():VoiceConfig;
}
export function runtimeConfiguration(data:SettingsData,env:NodeJS.ProcessEnv):RuntimeConfig {
  return {verifyToken:data.verifyToken,appSecret:data.appSecret||env.META_APP_SECRET||'',accessToken:data.accessToken||env.WHATSAPP_ACCESS_TOKEN||'',
    allowedSenders:data.allowedSenders??(env.WHATSAPP_ALLOWED_SENDERS||'').split(',').map(s=>s.trim()).filter(Boolean),
    phoneNumberId:env.WHATSAPP_PHONE_NUMBER_ID||'',wabaId:env.WHATSAPP_WABA_ID||'',graphVersion:env.WHATSAPP_GRAPH_VERSION||'v25.0'};
}
export function azureConfiguration(data:SettingsData):AzureConfig {
  return {endpoint:data.azureEndpoint||'',deployment:data.azureDeployment||'',apiKey:data.azureApiKey||'',enabled:data.azureEnabled===true};
}
export function voiceConfiguration(data:SettingsData):VoiceConfig {
  return {apiKey:data.elevenApiKey||'',voiceId:data.elevenVoiceId||'',voiceName:data.elevenVoiceName||'',enabled:data.voiceEnabled===true,
    sttModel:'scribe_v2',ttsModel:'eleven_multilingual_v2'};
}

export function privateDirectory(env: NodeJS.ProcessEnv = process.env): string {
  // Legacy storage identifier: keep Pimi connected to existing private settings, media and PostgreSQL.
  return env.KITCHEN_DATA_DIR || join(homedir(), '.local', 'share', 'kitchen-assistant');
}

export function loadEnvironment(): void {
  if (existsSync('.env')) process.loadEnvFile('.env');
}

// Local setup writes runtime configuration, never source files or credentials to logs.
export class Settings implements SettingsStore {
  readonly path: string;
  readonly env: NodeJS.ProcessEnv;

  constructor(directory: string, env: NodeJS.ProcessEnv = process.env) {
    this.path = join(directory, 'settings.json');
    this.env = env;
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    if (!existsSync(this.path)) {
      writeFileSync(this.path, JSON.stringify({ verifyToken: randomBytes(32).toString('hex') }),
        { flag: 'wx', mode: 0o600 });
    }
  }

  read(): SettingsData {
    const data = JSON.parse(readFileSync(this.path, 'utf8')) as SettingsData;
    if (!data.verifyToken || typeof data.verifyToken !== 'string') throw new Error('Invalid local settings');
    return data;
  }

  update(patch: Partial<SettingsData>,expectedTokenFingerprint?:string): void {
    const current=this.read(),next={...current,...patch};
    next.whatsappTokenCheck=checkTokenUpdate(runtimeConfiguration(current,this.env),runtimeConfiguration(next,this.env),
      Object.hasOwn(patch,'whatsappTokenCheck')?patch.whatsappTokenCheck:current.whatsappTokenCheck,Object.hasOwn(patch,'whatsappTokenCheck'),expectedTokenFingerprint);
    const temporary = `${this.path}.${randomUUID()}.tmp`;
    writeFileSync(temporary, JSON.stringify(next, null, 2), { mode: 0o600 });
    renameSync(temporary, this.path);
  }

  config(): RuntimeConfig {
    return runtimeConfiguration(this.read(),this.env);
  }

  databaseUrl(): string { return this.read().databaseUrl || this.env.DATABASE_URL || ''; }
  storageBackend(): 'journal' | 'postgres' { return this.read().storageBackend || 'journal'; }
  azure(): AzureConfig {
    return azureConfiguration(this.read());
  }
  voice(): VoiceConfig {
    return voiceConfiguration(this.read());
  }
}
