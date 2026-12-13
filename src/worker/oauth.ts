import { readResponseBytesBounded } from './catalog-fetcher';
import { generateRandomSecret, hmacSha256Hex, sha256Hex, timingSafeEqualStr } from './crypto';
import {
  checkLoginRateLimit,
  clearLoginFailures,
  ensureSchema,
  getSettings,
  markGeneratedAdminPasswordClaimed,
  recordLoginFailure,
  resolveRuntimeSecrets,
  verifyAdminPasswordInput,
} from './db';
import { assertAllowedWebhookUrl } from './dispatcher';
import type { Env } from './env';
import { verifyTurnstileToken } from './security';

const CODE_TTL_MS = 5 * 60 * 1000;
const ACCESS_TOKEN_TTL_SEC = 30 * 24 * 3600;
const REFRESH_TOKEN_TTL_SEC = 90 * 24 * 3600;
const CSRF_TTL_SEC = 15 * 60;
const MAX_OAUTH_BODY_BYTES = 32 * 1024;
const MAX_CIMD_BYTES = 32 * 1024;
const SUPPORTED_SCOPES = ['mcp:read', 'mcp:write'] as const;

const prevRefreshColumnChecked = new WeakSet<object>();

/** Ensure `previous_refresh_token_hash` exists even on pre-0007 schemas for OAuth 2.1 replay detection. */
async function ensurePrevRefreshColumn(db: D1Database): Promise<void> {
  if (prevRefreshColumnChecked.has(db as unknown as object)) return;
  const { results } = await db.prepare('PRAGMA table_info(mcp_oauth_tokens)').all<{ name: string }>();
  if (!results.some((r) => String(r.name) === 'previous_refresh_token_hash')) {
    try {
      await db.prepare('ALTER TABLE mcp_oauth_tokens ADD COLUMN previous_refresh_token_hash TEXT').run();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!/duplicate column/i.test(msg)) throw err;
    }
  }
  prevRefreshColumnChecked.add(db as unknown as object);
}

type TokenEndpointAuthMethod = 'none' | 'client_secret_post' | 'client_secret_basic';

const CHATGPT_GPT_CALLBACK_WILDCARDS = new Set([
  'https://chatgpt.com/aip/*',
  'https://chat.openai.com/aip/*',
]);
const CHATGPT_GPT_CALLBACK_RE =
  /^https:\/\/(chatgpt\.com|chat\.openai\.com)\/aip\/[A-Za-z0-9_-]{4,128}\/oauth\/callback$/;

interface ResolvedOauthClient {
  client_id: string;
  client_name: string;
  redirect_uris: string[];
  token_endpoint_auth_method: TokenEndpointAuthMethod;
  client_secret_hash: string | null;
  is_cimd: boolean;
}

interface OauthCodeRow {
  code_hash: string;
  client_id: string;
  client_name: string;
  redirect_uri: string;
  scope: string;
  code_challenge: string;
  resource: string | null;
  expires_at: string;
}

interface OauthTokenRow {
  id: number;
  access_token_hash: string;
  refresh_token_hash: string | null;
  client_id: string;
  client_name: string;
  scope: string;
  resource: string | null;
  expires_at: string;
  refresh_expires_at: string | null;
  revoked_at: string | null;
}

function corsHeaders(extra?: Record<string, string>): Record<string, string> {
  return {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, Accept',
    'Access-Control-Max-Age': '86400',
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'no-store',
    ...extra,
  };
}

function oauthJson(data: unknown, status = 200, extra?: Record<string, string>): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      ...corsHeaders(extra),
    },
  });
}

function oauthError(
  error: string,
  description: string,
  status = 400,
  extra?: Record<string, string>,
): Response {
  return oauthJson({ error, error_description: description }, status, extra);
}

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function getClientIp(request: Request): string {
  return request.headers.get('cf-connecting-ip')?.trim() || 'local';
}

function isLoopbackHost(hostname: string): boolean {
  const h = hostname.toLowerCase();
  return h === '127.0.0.1' || h === 'localhost' || h === '[::1]';
}

function validateClientRedirectUri(rawUri: string): string {
  if (typeof rawUri !== 'string') {
    throw new Error('redirect_uri phải là chuỗi');
  }
  const trimmed = rawUri.trim();
  if (!trimmed || trimmed.length > 512 || trimmed.includes('#') || trimmed.includes('*')) {
    throw new Error('redirect_uri không hợp lệ hoặc chứa fragment/wildcard');
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('redirect_uri không đúng định dạng URL');
  }
  if (parsed.username || parsed.password || parsed.hash) {
    throw new Error('redirect_uri không được chứa thông tin đăng nhập hoặc fragment');
  }
  if (parsed.protocol === 'https:') {
    assertAllowedWebhookUrl(trimmed, false);
    return parsed.toString();
  }
  if (parsed.protocol === 'http:' && isLoopbackHost(parsed.hostname)) {
    return parsed.toString();
  }
  throw new Error('redirect_uri chỉ hỗ trợ https:// công khai hoặc loopback http://127.0.0.1 / http://localhost');
}

export function validateOauthClientRedirectUri(rawUri: string): string {
  if (typeof rawUri !== 'string') {
    throw new Error('redirect_uri phải là chuỗi');
  }
  const trimmed = rawUri.trim();
  if (CHATGPT_GPT_CALLBACK_WILDCARDS.has(trimmed)) {
    return trimmed;
  }
  return validateClientRedirectUri(trimmed);
}

function isRedirectUriAllowed(requestedUri: string, registeredUris: string[]): boolean {
  let reqUrl: URL;
  try {
    validateClientRedirectUri(requestedUri);
    reqUrl = new URL(requestedUri);
  } catch {
    return false;
  }

  for (const reg of registeredUris) {
    if (CHATGPT_GPT_CALLBACK_WILDCARDS.has(reg)) {
      if (
        CHATGPT_GPT_CALLBACK_RE.test(requestedUri) &&
        !reqUrl.username &&
        !reqUrl.password &&
        !reqUrl.search &&
        !reqUrl.hash &&
        reqUrl.hostname.toLowerCase() === new URL(reg).hostname.toLowerCase()
      ) {
        return true;
      }
      continue;
    }
    if (requestedUri === reg) return true;
    let regUrl: URL;
    try {
      regUrl = new URL(reg);
    } catch {
      continue;
    }
    if (
      regUrl.protocol === 'http:' &&
      reqUrl.protocol === 'http:' &&
      isLoopbackHost(regUrl.hostname) &&
      regUrl.hostname.toLowerCase() === reqUrl.hostname.toLowerCase() &&
      regUrl.search === reqUrl.search
    ) {
      if (reqUrl.pathname === regUrl.pathname) return true;
      if (regUrl.pathname === '/callback' && reqUrl.pathname.startsWith('/callback/')) return true;
    }
  }
  return false;
}

function normalizeClientName(raw: unknown, fallback = 'MCP Client'): string {
  if (typeof raw !== 'string') return fallback;
  const clean = raw.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 100);
  return clean || fallback;
}

function isValidResource(rawResource: string | null, origin: string): boolean {
  if (!rawResource || !rawResource.trim()) return true;
  const normalized = rawResource.trim().replace(/\/+$/, '');
  return normalized === origin || normalized === `${origin}/mcp`;
}

const CHATGPT_SCOPED_CIMD_RE = /^https:\/\/chatgpt\.com\/oauth\/([A-Za-z0-9_-]{4,128})\/client\.json$/;

function resolveWellKnownChatGptCimdFallback(clientId: string): ResolvedOauthClient | null {
  if (clientId === 'https://chatgpt.com/oauth/client.json') {
    return {
      client_id: clientId,
      client_name: 'ChatGPT',
      redirect_uris: ['https://chatgpt.com/connector_platform_oauth_redirect'],
      token_endpoint_auth_method: 'none',
      client_secret_hash: null,
      is_cimd: true,
    };
  }
  if (clientId === 'https://chatgpt.com/oauth/codex/client.json') {
    return {
      client_id: clientId,
      client_name: 'Codex',
      redirect_uris: ['http://127.0.0.1/callback', 'http://localhost/callback'],
      token_endpoint_auth_method: 'none',
      client_secret_hash: null,
      is_cimd: true,
    };
  }
  const scoped = clientId.match(CHATGPT_SCOPED_CIMD_RE);
  if (scoped) {
    return {
      client_id: clientId,
      client_name: 'ChatGPT',
      redirect_uris: [
        `https://chatgpt.com/connector/oauth/${scoped[1]}`,
        'https://chatgpt.com/connector_platform_oauth_redirect',
      ],
      token_endpoint_auth_method: 'none',
      client_secret_hash: null,
      is_cimd: true,
    };
  }
  return null;
}

async function resolveOauthClient(clientId: string, env: Env): Promise<ResolvedOauthClient | null> {
  const trimmed = clientId.trim();
  if (!trimmed || trimmed.length > 512) return null;

  if (trimmed.startsWith('https://')) {
    if (trimmed.includes('#')) return null;
    let parsedUrl: URL;
    try {
      parsedUrl = assertAllowedWebhookUrl(trimmed, env.ALLOW_LOCAL_WEBHOOKS === 'true');
    } catch {
      return null;
    }
    let fetchedOk = false;
    try {
      const res = await fetch(trimmed, {
        method: 'GET',
        headers: {
          Accept: 'application/json',
          'User-Agent': 'PayPersonal-OAuth/1.0',
        },
        redirect: 'manual',
        signal: AbortSignal.timeout(5000),
      });
      if (res.status < 200 || res.status >= 300) {
        console.warn('[pay-personal] CIMD fetch non-2xx:', trimmed, res.status);
        if (res.status >= 300 && res.status < 400) return null;
        if (res.status === 403 || res.status === 429 || res.status >= 500) {
          return resolveWellKnownChatGptCimdFallback(trimmed);
        }
        return null;
      }
      fetchedOk = true;
      const bytes = await readResponseBytesBounded(res, MAX_CIMD_BYTES, 'CIMD metadata vượt quá 32KB');
      const json = JSON.parse(new TextDecoder().decode(bytes)) as Record<string, unknown>;
      if (!json || typeof json !== 'object' || Array.isArray(json)) return null;
      if (json.client_id !== trimmed) return null;
      if (!Array.isArray(json.redirect_uris) || json.redirect_uris.length === 0 || json.redirect_uris.length > 20) {
        return null;
      }
      const validUris: string[] = [];
      for (const uri of json.redirect_uris) {
        if (typeof uri !== 'string') return null;
        validUris.push(validateClientRedirectUri(uri));
      }
      return {
        client_id: trimmed,
        client_name: normalizeClientName(json.client_name, parsedUrl.hostname),
        redirect_uris: validUris,
        token_endpoint_auth_method: 'none',
        client_secret_hash: null,
        is_cimd: true,
      };
    } catch (err) {
      console.warn('[pay-personal] CIMD fetch error:', trimmed, err instanceof Error ? err.message : String(err));
      if (!fetchedOk) {
        return resolveWellKnownChatGptCimdFallback(trimmed);
      }
      return null;
    }
  }

  await ensureSchema(env.DB);
  const row = await env.DB.prepare(
    'SELECT client_id, client_secret_hash, client_name, redirect_uris_json, token_endpoint_auth_method FROM mcp_oauth_clients WHERE client_id = ?',
  )
    .bind(trimmed)
    .first<Record<string, unknown>>();
  if (!row) return null;

  let uris: string[] = [];
  try {
    const parsed = JSON.parse(String(row.redirect_uris_json || '[]'));
    if (Array.isArray(parsed)) uris = parsed.map(String);
  } catch {
    return null;
  }
  const rawMethod = String(row.token_endpoint_auth_method || 'none');
  const method: TokenEndpointAuthMethod =
    rawMethod === 'client_secret_post' || rawMethod === 'client_secret_basic' ? rawMethod : 'none';
  return {
    client_id: String(row.client_id),
    client_name: normalizeClientName(row.client_name),
    redirect_uris: uris,
    token_endpoint_auth_method: method,
    client_secret_hash: row.client_secret_hash ? String(row.client_secret_hash) : null,
    is_cimd: false,
  };
}

async function signAuthorizeCsrfToken(
  sessionSecret: string,
  params: { clientId: string; redirectUri: string; codeChallenge: string },
): Promise<string> {
  const exp = Math.floor(Date.now() / 1000) + CSRF_TTL_SEC;
  const payload = `${exp}|${params.clientId}|${params.redirectUri}|${params.codeChallenge}`;
  const sig = await hmacSha256Hex(`oauth-csrf:${sessionSecret}`, payload);
  return `${exp}.${sig}`;
}

async function verifyAuthorizeCsrfToken(
  token: string,
  sessionSecret: string,
  params: { clientId: string; redirectUri: string; codeChallenge: string },
): Promise<boolean> {
  if (!token || !sessionSecret) return false;
  const dotIdx = token.indexOf('.');
  if (dotIdx <= 0) return false;
  const expStr = token.slice(0, dotIdx);
  const sig = token.slice(dotIdx + 1);
  if (!/^\d+$/.test(expStr) || !/^[0-9a-f]{64}$/.test(sig)) return false;
  const exp = Number(expStr);
  if (!Number.isFinite(exp) || exp <= Math.floor(Date.now() / 1000)) return false;
  const expected = await hmacSha256Hex(
    `oauth-csrf:${sessionSecret}`,
    `${expStr}|${params.clientId}|${params.redirectUri}|${params.codeChallenge}`,
  );
  return timingSafeEqualStr(sig, expected);
}

async function computePkceS256(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
  const bytes = new Uint8Array(digest);
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function readBoundedText(request: Request, maxBytes: number): Promise<string> {
  const declared = Number(request.headers.get('content-length') || 0);
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new Error('PAYLOAD_TOO_LARGE');
  }
  const buf = await request.arrayBuffer();
  if (buf.byteLength > maxBytes) {
    throw new Error('PAYLOAD_TOO_LARGE');
  }
  return new TextDecoder().decode(buf);
}

async function parseTokenOrFormParams(request: Request): Promise<Record<string, string>> {
  const raw = await readBoundedText(request, MAX_OAUTH_BODY_BYTES);
  const ct = (request.headers.get('content-type') || '').toLowerCase();
  if (ct.includes('application/json')) {
    const parsed = raw.trim() ? JSON.parse(raw) : {};
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('INVALID_BODY');
    }
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (v !== undefined && v !== null) out[k] = String(v);
    }
    return out;
  }
  const sp = new URLSearchParams(raw);
  const out: Record<string, string> = {};
  for (const [k, v] of sp.entries()) {
    out[k] = v;
  }
  return out;
}

function authorizeHtmlResponse(
  html: string,
  status = 200,
  redirectOrigin?: string,
  allowTurnstile = false,
): Response {
  const formAction = redirectOrigin ? `'self' ${redirectOrigin}` : "'self'";
  const scriptSrc = allowTurnstile ? 'https://challenges.cloudflare.com' : "'none'";
  const frameSrc = allowTurnstile ? '; frame-src https://challenges.cloudflare.com' : '';
  return new Response(html, {
    status,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Frame-Options': 'DENY',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'same-origin',
      'Content-Security-Policy': `default-src 'none'; style-src 'unsafe-inline'; script-src ${scriptSrc}${frameSrc}; img-src 'self' data:; form-action ${formAction}; base-uri 'none'; frame-ancestors 'none'`,
    },
  });
}

function renderErrorHtml(title: string, message: string, status = 400): Response {
  const html = `<!doctype html>
<html lang="vi">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(title)}</title>
  <style>
    * { box-sizing: border-box; }
    body { margin: 0; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: #0b1426; color: #e2e8f0; min-height: 100vh; display: flex; align-items: center; justify-content: center; padding: 20px; }
    .card { width: 100%; max-width: 440px; background: #111c33; border: 1px solid #233354; border-radius: 16px; padding: 28px; box-shadow: 0 20px 50px rgba(0,0,0,0.45); }
    .badge { display: inline-block; padding: 4px 10px; border-radius: 999px; font-size: 12px; font-weight: 600; background: rgba(239,68,68,0.16); color: #fca5a5; border: 1px solid rgba(239,68,68,0.35); margin-bottom: 14px; }
    h1 { margin: 0 0 10px; font-size: 20px; color: #f8fafc; }
    p { margin: 0; font-size: 14px; line-height: 1.6; color: #cbd5e1; }
  </style>
</head>
<body>
  <main class="card">
    <span class="badge">OAuth 2.1 · Lỗi yêu cầu</span>
    <h1>${escapeHtml(title)}</h1>
    <p>${escapeHtml(message)}</p>
  </main>
</body>
</html>`;
  return authorizeHtmlResponse(html, status);
}

function renderConsentHtml(opts: {
  appTitle: string;
  clientName: string;
  clientId: string;
  isCimd: boolean;
  redirectUri: string;
  redirectHost: string;
  codeChallenge: string;
  state: string;
  resource: string;
  defaultScope: 'mcp:read' | 'mcp:read mcp:write';
  isAdminAuthenticated: boolean;
  csrfToken: string;
  turnstileSiteKey?: string | null;
  errorMessage?: string;
}): Response {
  const redirectOrigin = new URL(opts.redirectUri).origin;
  const readChecked = opts.defaultScope === 'mcp:read' ? 'checked' : '';
  const writeChecked = opts.defaultScope === 'mcp:read mcp:write' ? 'checked' : '';
  const showTurnstile = !opts.isAdminAuthenticated && Boolean(opts.turnstileSiteKey);
  const turnstileHead = showTurnstile
    ? '\n  <script src="https://challenges.cloudflare.com/turnstile/v0/api.js" async defer></script>'
    : '';
  const turnstileWidget = showTurnstile
    ? `\n       <div class="field"><div class="cf-turnstile" data-sitekey="${escapeHtml(opts.turnstileSiteKey!)}" data-action="login" data-theme="dark"></div></div>`
    : '';

  const authSection = opts.isAdminAuthenticated
    ? `<div class="session-pill">
         <span class="dot"></span>
         <span>Phiên Quản trị viên đang hoạt động</span>
       </div>`
    : `<div class="field">
         <label for="admin-password">Mật khẩu quản trị viên</label>
         <input id="admin-password" type="password" name="password" placeholder="Nhập mật khẩu quản trị Pay Personal" autocomplete="current-password" required />
       </div>${turnstileWidget}`;

  const errorBanner = opts.errorMessage
    ? `<div class="error-box" role="alert">${escapeHtml(opts.errorMessage)}</div>`
    : '';

  const html = `<!doctype html>
<html lang="vi">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Cấp quyền MCP · ${escapeHtml(opts.appTitle)}</title>${turnstileHead}
  <style>
    * { box-sizing: border-box; }
    body { margin: 0; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: #0b1426; color: #e2e8f0; min-height: 100vh; display: flex; align-items: center; justify-content: center; padding: 20px; }
    .card { width: 100%; max-width: 480px; background: #111c33; border: 1px solid #233354; border-radius: 18px; padding: 28px; box-shadow: 0 24px 60px rgba(0,0,0,0.5); }
    .header { display: flex; align-items: center; justify-content: space-between; gap: 12px; margin-bottom: 16px; }
    .brand { font-size: 13px; font-weight: 700; letter-spacing: 0.04em; text-transform: uppercase; color: #34d399; }
    .pkce-pill { font-size: 11px; font-weight: 600; padding: 4px 10px; border-radius: 999px; background: rgba(5,150,105,0.18); color: #6ee7b7; border: 1px solid rgba(5,150,105,0.4); }
    h1 { margin: 0 0 8px; font-size: 21px; line-height: 1.3; color: #f8fafc; }
    .subtitle { margin: 0 0 18px; font-size: 14px; line-height: 1.5; color: #94a3b8; }
    .client-box { background: #0d1629; border: 1px solid #1e2d4d; border-radius: 12px; padding: 14px; margin-bottom: 18px; }
    .client-name { font-size: 15px; font-weight: 700; color: #f8fafc; margin-bottom: 8px; word-break: break-word; }
    .badges { display: flex; flex-wrap: wrap; gap: 8px; }
    .badge { font-size: 12px; padding: 4px 10px; border-radius: 999px; background: #172542; color: #cbd5e1; border: 1px solid #283c66; }
    .badge-host { color: #93c5fd; border-color: rgba(59,130,246,0.35); background: rgba(59,130,246,0.12); }
    .section-label { font-size: 12px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.04em; color: #94a3b8; margin-bottom: 10px; }
    .scope-list { display: flex; flex-direction: column; gap: 10px; margin-bottom: 18px; }
    .scope-option { display: flex; align-items: flex-start; gap: 10px; padding: 12px 14px; border-radius: 12px; background: #0d1629; border: 1px solid #1e2d4d; cursor: pointer; }
    .scope-option input { margin-top: 3px; accent-color: #059669; }
    .scope-title { font-size: 14px; font-weight: 600; color: #f1f5f9; line-height: 1.45; }
    .session-pill { display: flex; align-items: center; gap: 10px; padding: 12px 14px; border-radius: 12px; background: rgba(5,150,105,0.14); border: 1px solid rgba(5,150,105,0.38); color: #a7f3d0; font-size: 13px; font-weight: 600; margin-bottom: 18px; }
    .dot { width: 8px; height: 8px; border-radius: 999px; background: #10b981; flex-shrink: 0; }
    .field { margin-bottom: 18px; }
    .field label { display: block; font-size: 13px; font-weight: 600; color: #cbd5e1; margin-bottom: 8px; }
    .field input { width: 100%; padding: 11px 13px; border-radius: 10px; border: 1px solid #2b3f6b; background: #091120; color: #f8fafc; font-size: 14px; }
    .field input:focus { outline: 2px solid #059669; border-color: #059669; }
    .error-box { background: rgba(239,68,68,0.14); border: 1px solid rgba(239,68,68,0.4); color: #fecaca; padding: 11px 14px; border-radius: 10px; font-size: 13px; margin-bottom: 16px; }
    .actions { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; }
    button { border: 0; border-radius: 10px; padding: 12px 16px; font-size: 14px; font-weight: 700; cursor: pointer; }
    .btn-allow { background: #059669; color: #ffffff; }
    .btn-deny { background: #1e293b; color: #cbd5e1; border: 1px solid #334155; }
    .footnote { margin-top: 14px; font-size: 12px; color: #64748b; line-height: 1.5; }
  </style>
</head>
<body>
  <main class="card">
    <div class="header">
      <span class="brand">${escapeHtml(opts.appTitle)} · MCP</span>
      <span class="pkce-pill">OAuth 2.1 + PKCE</span>
    </div>
    <h1>Cho phép ứng dụng kết nối MCP?</h1>
    <p class="subtitle">Ứng dụng bên dưới đang yêu cầu quyền truy cập vào cổng MCP của cửa hàng bạn.</p>

    <div class="client-box">
      <div class="client-name">${escapeHtml(opts.clientName)}</div>
      <div class="badges">
        <span class="badge badge-host">Chuyển hướng: ${escapeHtml(opts.redirectHost)}</span>
        <span class="badge">${opts.isCimd ? 'CIMD (HTTPS Metadata)' : 'DCR (Đã đăng ký)'}</span>
      </div>
    </div>

    ${errorBanner}

    <form method="POST" action="/oauth/authorize">
      <input type="hidden" name="response_type" value="code" />
      <input type="hidden" name="client_id" value="${escapeHtml(opts.clientId)}" />
      <input type="hidden" name="redirect_uri" value="${escapeHtml(opts.redirectUri)}" />
      <input type="hidden" name="code_challenge" value="${escapeHtml(opts.codeChallenge)}" />
      <input type="hidden" name="code_challenge_method" value="S256" />
      <input type="hidden" name="state" value="${escapeHtml(opts.state)}" />
      <input type="hidden" name="resource" value="${escapeHtml(opts.resource)}" />
      <input type="hidden" name="csrf_token" value="${escapeHtml(opts.csrfToken)}" />

      <div class="section-label">Phạm vi quyền hạn</div>
      <div class="scope-list">
        <label class="scope-option">
          <input type="radio" name="scope" value="mcp:read" ${readChecked} />
          <span class="scope-title">Chỉ đọc — Xem doanh thu, giao dịch &amp; tạo mã QR (mcp:read)</span>
        </label>
        <label class="scope-option">
          <input type="radio" name="scope" value="mcp:read mcp:write" ${writeChecked} />
          <span class="scope-title">Đọc &amp; Cấu hình — Tạo link thu tiền, sửa cài đặt &amp; mẫu hoá đơn (mcp:read mcp:write)</span>
        </label>
      </div>

      ${authSection}

      <div class="actions">
        <button type="submit" name="decision" value="deny" class="btn-deny" formnovalidate>Từ chối</button>
        <button type="submit" name="decision" value="allow" class="btn-allow">Cho phép kết nối</button>
      </div>
    </form>

    <p class="footnote">Bạn có thể thu hồi phiên kết nối này bất kỳ lúc nào trong trang Quản trị → MCP &amp; AI Agent.</p>
  </main>
</body>
</html>`;
  return authorizeHtmlResponse(html, opts.errorMessage ? 401 : 200, redirectOrigin, showTurnstile);
}

function redirectWithParams(targetUri: string, params: Record<string, string>): Response {
  const target = new URL(targetUri);
  for (const [k, v] of Object.entries(params)) {
    if (v) target.searchParams.set(k, v);
  }
  return new Response(null, {
    status: 302,
    headers: {
      Location: target.toString(),
      'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer',
      'X-Content-Type-Options': 'nosniff',
    },
  });
}

async function handleRegister(request: Request, env: Env): Promise<Response> {
  if (request.method.toUpperCase() === 'OPTIONS') {
    return new Response(null, { status: 204, headers: corsHeaders() });
  }
  if (request.method.toUpperCase() !== 'POST') {
    return oauthError('invalid_request', 'Chỉ hỗ trợ POST cho /oauth/register', 405, { Allow: 'POST, OPTIONS' });
  }

  await ensureSchema(env.DB);
  const ip = getClientIp(request);
  const rateKey = `dcr:${ip}`;
  const rate = await checkLoginRateLimit(env.DB, rateKey);
  if (!rate.allowed) {
    return oauthError(
      'too_many_requests',
      `Quá nhiều yêu cầu đăng ký client. Vui lòng thử lại sau ${rate.retryAfterSec} giây.`,
      429,
      { 'Retry-After': String(rate.retryAfterSec) },
    );
  }
  await recordLoginFailure(env.DB, rateKey);

  let body: Record<string, unknown>;
  try {
    const raw = await readBoundedText(request, MAX_OAUTH_BODY_BYTES);
    const parsed = raw.trim() ? JSON.parse(raw) : null;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return oauthError('invalid_client_metadata', 'Payload JSON không hợp lệ');
    }
    body = parsed as Record<string, unknown>;
  } catch (err) {
    if (err instanceof Error && err.message === 'PAYLOAD_TOO_LARGE') {
      return oauthError('invalid_client_metadata', 'Payload đăng ký vượt quá 32KB', 413);
    }
    return oauthError('invalid_client_metadata', 'Payload JSON không hợp lệ');
  }

  if (!Array.isArray(body.redirect_uris) || body.redirect_uris.length === 0 || body.redirect_uris.length > 10) {
    return oauthError('invalid_redirect_uri', 'redirect_uris phải là mảng gồm 1 đến 10 đường dẫn hợp lệ');
  }

  const validatedUris: string[] = [];
  for (const item of body.redirect_uris) {
    try {
      validatedUris.push(validateOauthClientRedirectUri(String(item)));
    } catch (err) {
      return oauthError(
        'invalid_redirect_uri',
        err instanceof Error ? err.message : 'redirect_uri không hợp lệ',
      );
    }
  }

  const authMethodRaw = body.token_endpoint_auth_method;
  const authMethod = authMethodRaw === undefined ? 'none' : String(authMethodRaw).trim();
  if (
    authMethod !== 'none' &&
    authMethod !== 'client_secret_post' &&
    authMethod !== 'client_secret_basic'
  ) {
    return oauthError(
      'invalid_client_metadata',
      'token_endpoint_auth_method chỉ hỗ trợ none, client_secret_post hoặc client_secret_basic',
    );
  }

  const clientName = normalizeClientName(body.client_name);
  const clientId = generateRandomSecret('dcr_', 12);
  const isConfidential = authMethod === 'client_secret_post' || authMethod === 'client_secret_basic';
  const clientSecret = isConfidential ? generateRandomSecret('dcs_', 24) : null;
  const clientSecretHash = clientSecret ? await sha256Hex(clientSecret) : null;
  const nowIso = new Date().toISOString();

  await env.DB.prepare(
    `INSERT INTO mcp_oauth_clients (
      client_id, client_secret_hash, client_name, redirect_uris_json, token_endpoint_auth_method, created_at
    ) VALUES (?, ?, ?, ?, ?, ?)`,
  )
    .bind(clientId, clientSecretHash, clientName, JSON.stringify(validatedUris), authMethod, nowIso)
    .run();

  return oauthJson(
    {
      client_id: clientId,
      ...(clientSecret ? { client_secret: clientSecret, client_secret_expires_at: 0 } : {}),
      client_id_issued_at: Math.floor(Date.now() / 1000),
      client_name: clientName,
      redirect_uris: validatedUris,
      token_endpoint_auth_method: authMethod,
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
    },
    201,
  );
}

async function handleAuthorize(
  request: Request,
  env: Env,
  isAdminAuthenticated: boolean,
): Promise<Response> {
  const url = new URL(request.url);
  const method = request.method.toUpperCase();
  if (method !== 'GET' && method !== 'POST') {
    return renderErrorHtml('Phương thức không hỗ trợ', 'Chỉ hỗ trợ GET và POST cho /oauth/authorize.', 405);
  }

  await ensureSchema(env.DB);
  const settings = await getSettings(env.DB, env);
  if (!settings.mcp_enabled) {
    return renderErrorHtml(
      'Cổng MCP đang tạm tắt',
      'Chủ cửa hàng hiện đang tắt cổng MCP trong phần Cài đặt. Vui lòng bật MCP trước khi kết nối.',
      403,
    );
  }

  let params: Record<string, string>;
  if (method === 'GET') {
    params = Object.fromEntries(url.searchParams.entries());
  } else {
    const originHeader = request.headers.get('origin');
    const fetchSite = request.headers.get('sec-fetch-site')?.toLowerCase();
    if (fetchSite && fetchSite !== 'same-origin' && fetchSite !== 'none') {
      return renderErrorHtml('Từ chối yêu cầu chéo nguồn', 'Sec-Fetch-Site không hợp lệ.', 403);
    }
    const isSameOriginNullOrigin = originHeader === 'null' && fetchSite === 'same-origin';
    if (originHeader !== null && originHeader !== url.origin && !isSameOriginNullOrigin) {
      return renderErrorHtml('Từ chối yêu cầu chéo nguồn', 'Origin của yêu cầu POST không khớp với máy chủ.', 403);
    }
    if (originHeader === null) {
      const referer = request.headers.get('referer');
      if (referer) {
        let refOrigin = '';
        try {
          refOrigin = new URL(referer).origin;
        } catch {
          refOrigin = '';
        }
        if (refOrigin !== url.origin) {
          return renderErrorHtml('Từ chối yêu cầu chéo nguồn', 'Referer của yêu cầu POST không khớp với máy chủ.', 403);
        }
      }
    }
    try {
      params = await parseTokenOrFormParams(request);
    } catch {
      return renderErrorHtml('Dữ liệu không hợp lệ', 'Không thể đọc dữ liệu biểu mẫu cấp quyền.', 400);
    }
  }

  const responseType = (params.response_type || '').trim();
  const clientId = (params.client_id || '').trim();
  const redirectUri = (params.redirect_uri || '').trim();
  const codeChallenge = (params.code_challenge || '').trim();
  const codeChallengeMethod = (params.code_challenge_method || '').trim();
  const state = (params.state || '').slice(0, 512);
  const resource = (params.resource || '').trim();
  const requestedScope = (params.scope || '').trim();

  if (responseType !== 'code') {
    return renderErrorHtml('Thiếu hoặc sai response_type', 'OAuth 2.1 chỉ hỗ trợ response_type=code.', 400);
  }
  if (!clientId || !redirectUri) {
    return renderErrorHtml('Thiếu thông tin ứng dụng', 'Thiếu client_id hoặc redirect_uri.', 400);
  }
  if (codeChallengeMethod !== 'S256' || !/^[A-Za-z0-9_-]{43,128}$/.test(codeChallenge)) {
    return renderErrorHtml(
      'PKCE S256 bắt buộc',
      'Yêu cầu phải có code_challenge_method=S256 và code_challenge hợp lệ (43-128 ký tự base64url).',
      400,
    );
  }
  if (!isValidResource(resource, url.origin)) {
    return renderErrorHtml(
      'Resource không hợp lệ',
      `Tham số resource phải là ${url.origin} hoặc ${url.origin}/mcp.`,
      400,
    );
  }

  const client = await resolveOauthClient(clientId, env);
  if (!client) {
    return renderErrorHtml(
      'Không nhận diện được ứng dụng MCP',
      'client_id chưa được đăng ký (DCR) hoặc không tải được tài liệu CIMD hợp lệ.',
      400,
    );
  }
  if (!isRedirectUriAllowed(redirectUri, client.redirect_uris)) {
    return renderErrorHtml(
      'redirect_uri không khớp',
      'Đường dẫn chuyển hướng redirect_uri không nằm trong danh sách cho phép của ứng dụng.',
      400,
    );
  }

  const secrets = await resolveRuntimeSecrets(env.DB, env);
  const turnstileSecret = env.TURNSTILE_SECRET_KEY?.trim() || '';
  const turnstileSiteKey = turnstileSecret ? (env.TURNSTILE_SITE_KEY?.trim() || null) : null;
  const appTitle = settings.shop_name.trim() || env.APP_TITLE || 'Pay Personal';
  const redirectHost = new URL(redirectUri).host;
  const normalizedResource = resource ? resource.replace(/\/+$/, '') : '';
  const defaultScope: 'mcp:read' | 'mcp:read mcp:write' = requestedScope.split(/\s+/).includes('mcp:write')
    ? 'mcp:read mcp:write'
    : 'mcp:read';

  if (method === 'GET') {
    const csrfToken = await signAuthorizeCsrfToken(secrets.sessionSecret, {
      clientId: client.client_id,
      redirectUri,
      codeChallenge,
    });
    return renderConsentHtml({
      appTitle,
      clientName: client.client_name,
      clientId: client.client_id,
      isCimd: client.is_cimd,
      redirectUri,
      redirectHost,
      codeChallenge,
      state,
      resource: normalizedResource,
      defaultScope,
      isAdminAuthenticated,
      csrfToken,
      turnstileSiteKey,
    });
  }

  // POST /oauth/authorize
  const decision = (params.decision || 'allow').trim();
  if (decision === 'deny') {
    return redirectWithParams(redirectUri, {
      error: 'access_denied',
      error_description: 'Người dùng đã từ chối cấp quyền',
      ...(state ? { state } : {}),
      iss: url.origin,
    });
  }

  const submittedScope: 'mcp:read' | 'mcp:read mcp:write' =
    params.scope === 'mcp:read mcp:write' ? 'mcp:read mcp:write' : 'mcp:read';
  const submittedCsrf = (params.csrf_token || '').trim();
  const submittedPassword = params.password ?? '';

  let authorized = false;
  if (isAdminAuthenticated) {
    authorized = await verifyAuthorizeCsrfToken(submittedCsrf, secrets.sessionSecret, {
      clientId: client.client_id,
      redirectUri,
      codeChallenge,
    });
    if (!authorized) {
      const freshCsrf = await signAuthorizeCsrfToken(secrets.sessionSecret, {
        clientId: client.client_id,
        redirectUri,
        codeChallenge,
      });
      return renderConsentHtml({
        appTitle,
        clientName: client.client_name,
        clientId: client.client_id,
        isCimd: client.is_cimd,
        redirectUri,
        redirectHost,
        codeChallenge,
        state,
        resource: normalizedResource,
        defaultScope: submittedScope,
        isAdminAuthenticated,
        csrfToken: freshCsrf,
        turnstileSiteKey,
        errorMessage: 'Phiên xác nhận đã hết hạn hoặc thiếu CSRF token hợp lệ. Vui lòng thử lại.',
      });
    }
  } else {
    if (
      submittedCsrf &&
      !(await verifyAuthorizeCsrfToken(submittedCsrf, secrets.sessionSecret, {
        clientId: client.client_id,
        redirectUri,
        codeChallenge,
      }))
    ) {
      const freshCsrf = await signAuthorizeCsrfToken(secrets.sessionSecret, {
        clientId: client.client_id,
        redirectUri,
        codeChallenge,
      });
      return renderConsentHtml({
        appTitle,
        clientName: client.client_name,
        clientId: client.client_id,
        isCimd: client.is_cimd,
        redirectUri,
        redirectHost,
        codeChallenge,
        state,
        resource: normalizedResource,
        defaultScope: submittedScope,
        isAdminAuthenticated: false,
        csrfToken: freshCsrf,
        turnstileSiteKey,
        errorMessage: 'Phiên xác nhận đã hết hạn hoặc CSRF token không hợp lệ. Vui lòng thử lại.',
      });
    }
    const clientIp = getClientIp(request);
    const rate = await checkLoginRateLimit(env.DB, clientIp);
    if (!rate.allowed) {
      return renderErrorHtml(
        'Quá nhiều lần nhập sai',
        `Bạn đã nhập sai mật khẩu quá nhiều lần. Vui lòng thử lại sau ${rate.retryAfterSec} giây.`,
        429,
      );
    }
    if (turnstileSecret) {
      const tsToken = (params['cf-turnstile-response'] || params.turnstile_token || '').trim();
      const tsCheck = await verifyTurnstileToken({
        token: tsToken,
        remoteIp: clientIp,
        expectedHostname: url.hostname,
        secretKey: turnstileSecret,
      });
      if (!tsCheck.ok) {
        const freshCsrf = await signAuthorizeCsrfToken(secrets.sessionSecret, {
          clientId: client.client_id,
          redirectUri,
          codeChallenge,
        });
        return renderConsentHtml({
          appTitle,
          clientName: client.client_name,
          clientId: client.client_id,
          isCimd: client.is_cimd,
          redirectUri,
          redirectHost,
          codeChallenge,
          state,
          resource: normalizedResource,
          defaultScope: submittedScope,
          isAdminAuthenticated: false,
          csrfToken: freshCsrf,
          turnstileSiteKey,
          errorMessage: tsCheck.error || 'Vui lòng hoàn tất xác minh bảo mật Turnstile.',
        });
      }
    }
    if (!submittedPassword || !(await verifyAdminPasswordInput(submittedPassword, secrets))) {
      await recordLoginFailure(env.DB, clientIp);
      const freshCsrf = await signAuthorizeCsrfToken(secrets.sessionSecret, {
        clientId: client.client_id,
        redirectUri,
        codeChallenge,
      });
      return renderConsentHtml({
        appTitle,
        clientName: client.client_name,
        clientId: client.client_id,
        isCimd: client.is_cimd,
        redirectUri,
        redirectHost,
        codeChallenge,
        state,
        resource: normalizedResource,
        defaultScope: submittedScope,
        isAdminAuthenticated: false,
        csrfToken: freshCsrf,
        turnstileSiteKey,
        errorMessage: 'Mật khẩu quản trị viên không chính xác.',
      });
    }
    await clearLoginFailures(env.DB, clientIp);
    if (secrets.adminPasswordGenerated && !secrets.adminPasswordClaimed) {
      await markGeneratedAdminPasswordClaimed(env.DB);
    }
    authorized = true;
  }

  if (!authorized) {
    return renderErrorHtml('Không đủ quyền', 'Xác thực quản trị viên thất bại.', 401);
  }

  const code = generateRandomSecret('mcp_code_', 24);
  const codeHash = await sha256Hex(code);
  const nowMs = Date.now();
  const createdAt = new Date(nowMs).toISOString();
  const expiresAt = new Date(nowMs + CODE_TTL_MS).toISOString();

  await env.DB.prepare(
    `INSERT INTO mcp_oauth_codes (
      code_hash, client_id, client_name, redirect_uri, scope, code_challenge, resource, expires_at, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(
      codeHash,
      client.client_id,
      client.client_name,
      redirectUri,
      submittedScope,
      codeChallenge,
      normalizedResource || null,
      expiresAt,
      createdAt,
    )
    .run();

  return redirectWithParams(redirectUri, {
    code,
    ...(state ? { state } : {}),
    iss: url.origin,
  });
}

export function extractBasicClientCredentials(
  request: Request,
): { clientId: string; clientSecret: string } | null {
  const auth = request.headers.get('authorization')?.trim();
  if (!auth) return null;
  const match = auth.match(/^Basic\s+(\S+)$/i);
  if (!match) return null;
  let decoded: string;
  try {
    const bin = atob(match[1]);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) {
      bytes[i] = bin.charCodeAt(i);
    }
    decoded = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes);
  } catch {
    return null;
  }
  const colonIdx = decoded.indexOf(':');
  if (colonIdx <= 0) return null;
  try {
    const clientId = decodeURIComponent(decoded.slice(0, colonIdx)).trim();
    const clientSecret = decodeURIComponent(decoded.slice(colonIdx + 1));
    if (!clientId) return null;
    return { clientId, clientSecret };
  } catch {
    return null;
  }
}

function extractRequestClientCredentials(
  request: Request,
  params: Record<string, string>,
):
  | { ok: true; clientId: string; clientSecret: string | undefined }
  | { ok: false; response: Response } {
  const authHeader = request.headers.get('authorization')?.trim() || '';
  const hasBasicScheme = /^Basic\s+/i.test(authHeader);
  const basic = extractBasicClientCredentials(request);
  if (hasBasicScheme && !basic) {
    return {
      ok: false,
      response: oauthError('invalid_client', 'Header Authorization Basic không hợp lệ', 401, {
        'WWW-Authenticate': 'Basic realm="oauth"',
      }),
    };
  }
  const postClientId = (params.client_id || '').trim();
  if (basic && postClientId && basic.clientId !== postClientId) {
    return {
      ok: false,
      response: oauthError('invalid_client', 'client_id trong Authorization Basic và body không khớp', 401),
    };
  }
  if (basic && params.client_secret !== undefined && params.client_secret !== basic.clientSecret) {
    return {
      ok: false,
      response: oauthError('invalid_client', 'client_secret trong Authorization Basic và body không khớp', 401),
    };
  }
  return {
    ok: true,
    clientId: basic?.clientId || postClientId,
    clientSecret: basic ? basic.clientSecret : params.client_secret,
  };
}

async function verifyDcrClientCredentials(
  clientId: string,
  clientSecret: string | undefined,
  env: Env,
): Promise<{ ok: true } | { ok: false; response: Response }> {
  if (clientId.startsWith('https://')) {
    return { ok: true };
  }
  const client = await resolveOauthClient(clientId, env);
  if (!client) {
    return { ok: false, response: oauthError('invalid_client', 'client_id không tồn tại', 401) };
  }
  const isConfidential =
    client.token_endpoint_auth_method === 'client_secret_post' ||
    client.token_endpoint_auth_method === 'client_secret_basic' ||
    Boolean(client.client_secret_hash);
  if (isConfidential) {
    if (!clientSecret || !client.client_secret_hash) {
      return { ok: false, response: oauthError('invalid_client', 'Thiếu client_secret hợp lệ', 401) };
    }
    const suppliedHash = await sha256Hex(clientSecret);
    if (!(await timingSafeEqualStr(suppliedHash, client.client_secret_hash))) {
      return { ok: false, response: oauthError('invalid_client', 'client_secret không chính xác', 401) };
    }
  }
  return { ok: true };
}

async function handleToken(request: Request, env: Env): Promise<Response> {
  if (request.method.toUpperCase() === 'OPTIONS') {
    return new Response(null, { status: 204, headers: corsHeaders() });
  }
  if (request.method.toUpperCase() !== 'POST') {
    return oauthError('invalid_request', 'Chỉ hỗ trợ POST cho /oauth/token', 405, { Allow: 'POST, OPTIONS' });
  }

  await ensureSchema(env.DB);
  const settings = await getSettings(env.DB, env);
  if (!settings.mcp_enabled) {
    return oauthError('access_denied', 'Cổng MCP đang tạm tắt trong cài đặt', 403);
  }

  const rateKey = `oauth_tok:${getClientIp(request)}`;
  const rate = await checkLoginRateLimit(env.DB, rateKey);
  if (!rate.allowed) {
    return oauthError(
      'too_many_requests',
      `Quá nhiều yêu cầu xác thực token thất bại. Vui lòng thử lại sau ${rate.retryAfterSec} giây.`,
      429,
      { 'Retry-After': String(rate.retryAfterSec) },
    );
  }

  let params: Record<string, string>;
  try {
    params = await parseTokenOrFormParams(request);
  } catch (err) {
    if (err instanceof Error && err.message === 'PAYLOAD_TOO_LARGE') {
      return oauthError('invalid_request', 'Payload vượt quá giới hạn 32KB', 413);
    }
    return oauthError('invalid_request', 'Nội dung yêu cầu token không hợp lệ');
  }

  const creds = extractRequestClientCredentials(request, params);
  if (!creds.ok) {
    await recordLoginFailure(env.DB, rateKey);
    return creds.response;
  }

  const grantType = (params.grant_type || '').trim();
  const clientId = creds.clientId;
  if (!clientId) {
    await recordLoginFailure(env.DB, rateKey);
    return oauthError('invalid_client', 'Thiếu client_id', 401);
  }

  const clientAuth = await verifyDcrClientCredentials(clientId, creds.clientSecret, env);
  if (!clientAuth.ok) {
    await recordLoginFailure(env.DB, rateKey);
    return clientAuth.response;
  }

  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();

  if (grantType === 'authorization_code') {
    const code = (params.code || '').trim();
    const redirectUri = (params.redirect_uri || '').trim();
    const codeVerifier = (params.code_verifier || '').trim();
    if (!code || !redirectUri || !codeVerifier) {
      return oauthError('invalid_request', 'Thiếu code, redirect_uri hoặc code_verifier');
    }
    if (!/^[A-Za-z0-9\-._~]{43,128}$/.test(codeVerifier)) {
      await recordLoginFailure(env.DB, rateKey);
      return oauthError('invalid_grant', 'code_verifier không đúng định dạng RFC 7636');
    }

    const codeHash = await sha256Hex(code);
    const codeRow = await env.DB.prepare('SELECT * FROM mcp_oauth_codes WHERE code_hash = ?')
      .bind(codeHash)
      .first<OauthCodeRow>();
    if (!codeRow) {
      await recordLoginFailure(env.DB, rateKey);
      return oauthError('invalid_grant', 'Mã authorization_code không tồn tại hoặc đã được sử dụng');
    }

    const delRes = await env.DB.prepare('DELETE FROM mcp_oauth_codes WHERE code_hash = ?').bind(codeHash).run();
    if (Number(delRes.meta.changes || 0) !== 1) {
      await recordLoginFailure(env.DB, rateKey);
      return oauthError('invalid_grant', 'Mã authorization_code đã được sử dụng');
    }

    if (codeRow.expires_at <= nowIso) {
      await recordLoginFailure(env.DB, rateKey);
      return oauthError('invalid_grant', 'Mã authorization_code đã hết hạn');
    }
    if (codeRow.client_id !== clientId || codeRow.redirect_uri !== redirectUri) {
      await recordLoginFailure(env.DB, rateKey);
      return oauthError('invalid_grant', 'client_id hoặc redirect_uri không khớp với mã cấp quyền');
    }

    const expectedChallenge = await computePkceS256(codeVerifier);
    if (!(await timingSafeEqualStr(expectedChallenge, codeRow.code_challenge))) {
      await recordLoginFailure(env.DB, rateKey);
      return oauthError('invalid_grant', 'Xác minh PKCE S256 thất bại');
    }

    const requestedResource = (params.resource || '').trim().replace(/\/+$/, '');
    if (requestedResource && codeRow.resource && requestedResource !== codeRow.resource) {
      return oauthError('invalid_target', 'Tham số resource không khớp');
    }

    const accessToken = generateRandomSecret('mcp_oa_', 24);
    const refreshToken = generateRandomSecret('mcp_rt_', 24);
    const [accessHash, refreshHash] = await Promise.all([sha256Hex(accessToken), sha256Hex(refreshToken)]);
    const accessExpiresAt = new Date(nowMs + ACCESS_TOKEN_TTL_SEC * 1000).toISOString();
    const refreshExpiresAt = new Date(nowMs + REFRESH_TOKEN_TTL_SEC * 1000).toISOString();

    await env.DB.prepare(
      `INSERT INTO mcp_oauth_tokens (
        access_token_hash, refresh_token_hash, client_id, client_name, scope, resource,
        expires_at, refresh_expires_at, last_used_at, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
      .bind(
        accessHash,
        refreshHash,
        codeRow.client_id,
        codeRow.client_name,
        codeRow.scope,
        codeRow.resource,
        accessExpiresAt,
        refreshExpiresAt,
        nowIso,
        nowIso,
      )
      .run();

    await clearLoginFailures(env.DB, rateKey);
    return oauthJson({
      access_token: accessToken,
      token_type: 'Bearer',
      expires_in: ACCESS_TOKEN_TTL_SEC,
      refresh_token: refreshToken,
      scope: codeRow.scope,
    });
  }

  if (grantType === 'refresh_token') {
    await ensurePrevRefreshColumn(env.DB);
    const refreshToken = (params.refresh_token || '').trim();
    if (!refreshToken) {
      return oauthError('invalid_request', 'Thiếu refresh_token');
    }
    const refreshHash = await sha256Hex(refreshToken);
    const tokenRow = await env.DB.prepare(
      'SELECT * FROM mcp_oauth_tokens WHERE refresh_token_hash = ? AND revoked_at IS NULL',
    )
      .bind(refreshHash)
      .first<OauthTokenRow>();

    if (!tokenRow) {
      // OAuth 2.1 refresh token reuse/replay detection (F-004): revoke entire grant if an already-rotated token is replayed
      const replayedRow = await env.DB.prepare(
        'SELECT id FROM mcp_oauth_tokens WHERE previous_refresh_token_hash = ? AND client_id = ? AND revoked_at IS NULL LIMIT 1',
      )
        .bind(refreshHash, clientId)
        .first<{ id: number }>();
      if (replayedRow) {
        await env.DB.prepare(
          'UPDATE mcp_oauth_tokens SET revoked_at = ?, previous_refresh_token_hash = NULL WHERE id = ? AND revoked_at IS NULL',
        )
          .bind(nowIso, replayedRow.id)
          .run();
      }
      await recordLoginFailure(env.DB, rateKey);
      return oauthError('invalid_grant', 'refresh_token không hợp lệ hoặc đã bị thu hồi');
    }
    if (tokenRow.client_id !== clientId) {
      await recordLoginFailure(env.DB, rateKey);
      return oauthError('invalid_grant', 'client_id không khớp với refresh_token');
    }
    if (!tokenRow.refresh_expires_at || tokenRow.refresh_expires_at <= nowIso) {
      await recordLoginFailure(env.DB, rateKey);
      return oauthError('invalid_grant', 'refresh_token đã hết hạn');
    }

    const newAccessToken = generateRandomSecret('mcp_oa_', 24);
    const newRefreshToken = generateRandomSecret('mcp_rt_', 24);
    const [newAccessHash, newRefreshHash] = await Promise.all([
      sha256Hex(newAccessToken),
      sha256Hex(newRefreshToken),
    ]);
    const newAccessExpiresAt = new Date(nowMs + ACCESS_TOKEN_TTL_SEC * 1000).toISOString();
    const newRefreshExpiresAt = new Date(nowMs + REFRESH_TOKEN_TTL_SEC * 1000).toISOString();

    const upd = await env.DB.prepare(
      `UPDATE mcp_oauth_tokens
       SET access_token_hash = ?, refresh_token_hash = ?, previous_refresh_token_hash = ?, expires_at = ?, refresh_expires_at = ?, last_used_at = ?
       WHERE id = ? AND refresh_token_hash = ? AND revoked_at IS NULL`,
    )
      .bind(
        newAccessHash,
        newRefreshHash,
        refreshHash,
        newAccessExpiresAt,
        newRefreshExpiresAt,
        nowIso,
        tokenRow.id,
        refreshHash,
      )
      .run();

    if (Number(upd.meta.changes || 0) !== 1) {
      await env.DB.prepare(
        'UPDATE mcp_oauth_tokens SET revoked_at = ?, previous_refresh_token_hash = NULL WHERE id = ? AND previous_refresh_token_hash = ? AND revoked_at IS NULL',
      )
        .bind(nowIso, tokenRow.id, refreshHash)
        .run();
      await recordLoginFailure(env.DB, rateKey);
      return oauthError('invalid_grant', 'refresh_token đã được sử dụng hoặc thu hồi');
    }

    await clearLoginFailures(env.DB, rateKey);
    return oauthJson({
      access_token: newAccessToken,
      token_type: 'Bearer',
      expires_in: ACCESS_TOKEN_TTL_SEC,
      refresh_token: newRefreshToken,
      scope: tokenRow.scope,
    });
  }

  return oauthError('unsupported_grant_type', 'Chỉ hỗ trợ authorization_code và refresh_token');
}

async function handleRevoke(request: Request, env: Env): Promise<Response> {
  if (request.method.toUpperCase() === 'OPTIONS') {
    return new Response(null, { status: 204, headers: corsHeaders() });
  }
  if (request.method.toUpperCase() !== 'POST') {
    return oauthError('invalid_request', 'Chỉ hỗ trợ POST cho /oauth/revoke', 405, { Allow: 'POST, OPTIONS' });
  }

  await ensureSchema(env.DB);
  const rateKey = `oauth_tok:${getClientIp(request)}`;
  const rate = await checkLoginRateLimit(env.DB, rateKey);
  if (!rate.allowed) {
    return oauthError(
      'too_many_requests',
      `Quá nhiều yêu cầu xác thực OAuth thất bại. Vui lòng thử lại sau ${rate.retryAfterSec} giây.`,
      429,
      { 'Retry-After': String(rate.retryAfterSec) },
    );
  }

  let params: Record<string, string>;
  try {
    params = await parseTokenOrFormParams(request);
  } catch {
    return oauthError('invalid_request', 'Dữ liệu thu hồi token không hợp lệ');
  }

  const creds = extractRequestClientCredentials(request, params);
  if (!creds.ok) {
    await recordLoginFailure(env.DB, rateKey);
    return creds.response;
  }

  if (creds.clientId) {
    const clientAuth = await verifyDcrClientCredentials(creds.clientId, creds.clientSecret, env);
    if (!clientAuth.ok) {
      await recordLoginFailure(env.DB, rateKey);
      return clientAuth.response;
    }
    await clearLoginFailures(env.DB, rateKey);
  }

  const token = (params.token || '').trim();
  if (token) {
    const tokenHash = await sha256Hex(token);
    const nowIso = new Date().toISOString();
    if (creds.clientId) {
      await env.DB.prepare(
        `UPDATE mcp_oauth_tokens
         SET revoked_at = ?
         WHERE (access_token_hash = ? OR refresh_token_hash = ?) AND client_id = ? AND revoked_at IS NULL`,
      )
        .bind(nowIso, tokenHash, tokenHash, creds.clientId)
        .run();
    } else {
      await env.DB.prepare(
        `UPDATE mcp_oauth_tokens
         SET revoked_at = ?
         WHERE (access_token_hash = ? OR refresh_token_hash = ?) AND revoked_at IS NULL`,
      )
        .bind(nowIso, tokenHash, tokenHash)
        .run();
    }
  }
  return oauthJson({ ok: true });
}

export async function handleOauthRequest(
  request: Request,
  env: Env,
  isAdminAuthenticated: boolean,
): Promise<Response> {
  const url = new URL(request.url);
  const path = url.pathname;
  const method = request.method.toUpperCase();
  const origin = url.origin;

  if (
    path === '/.well-known/oauth-protected-resource' ||
    path === '/.well-known/oauth-protected-resource/mcp'
  ) {
    if (method === 'OPTIONS') return new Response(null, { status: 204, headers: corsHeaders() });
    if (method !== 'GET') {
      return oauthError('invalid_request', 'Method Not Allowed', 405, { Allow: 'GET, OPTIONS' });
    }
    return oauthJson({
      resource: origin,
      authorization_servers: [origin],
      scopes_supported: [...SUPPORTED_SCOPES],
      bearer_methods_supported: ['header'],
      resource_documentation: `${origin}/#mcp`,
    });
  }

  if (
    path === '/.well-known/oauth-authorization-server' ||
    path === '/.well-known/openid-configuration'
  ) {
    if (method === 'OPTIONS') return new Response(null, { status: 204, headers: corsHeaders() });
    if (method !== 'GET') {
      return oauthError('invalid_request', 'Method Not Allowed', 405, { Allow: 'GET, OPTIONS' });
    }
    return oauthJson({
      issuer: origin,
      authorization_endpoint: `${origin}/oauth/authorize`,
      token_endpoint: `${origin}/oauth/token`,
      registration_endpoint: `${origin}/oauth/register`,
      revocation_endpoint: `${origin}/oauth/revoke`,
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none', 'client_secret_post', 'client_secret_basic'],
      client_id_metadata_document_supported: true,
      authorization_response_iss_parameter_supported: true,
      scopes_supported: [...SUPPORTED_SCOPES],
    });
  }

  if (path === '/oauth/register') {
    return handleRegister(request, env);
  }
  if (path === '/oauth/authorize') {
    return handleAuthorize(request, env, isAdminAuthenticated);
  }
  if (path === '/oauth/token') {
    return handleToken(request, env);
  }
  if (path === '/oauth/revoke') {
    return handleRevoke(request, env);
  }

  return oauthError('not_found', 'OAuth endpoint không tồn tại', 404);
}
