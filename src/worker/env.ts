import type { RealtimeHub } from './realtime';

export interface Env {
  DB: D1Database;
  ASSETS?: Fetcher;
  AI?: Ai;
  REALTIME_HUB?: DurableObjectNamespace<RealtimeHub>;
  ADMIN_PASSWORD?: string;
  SESSION_SECRET?: string;
  INGEST_SECRET?: string;
  APP_TITLE?: string;
  ALLOW_LOCAL_WEBHOOKS?: string;
  ALLOW_PUBLIC_FINANCE_SIGNUP?: string;
  TURNSTILE_SITE_KEY?: string;
  TURNSTILE_SECRET_KEY?: string;
  CF_ACCESS_TEAM_DOMAIN?: string;
  CF_ACCESS_AUD?: string;
  GOOGLE_TTS_API_KEY?: string;
  CF_API_TOKEN?: string;
  WORKER_NAME?: string;
}
