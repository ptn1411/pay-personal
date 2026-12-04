import QRCode from 'qrcode';
import { findBank } from '../shared/banks';
import type { CatalogFieldMapping, EdgeCapabilities, TransactionRecord } from '../shared/types';
import { inspectCatalogPayload } from '../shared/catalog';
import { fetchRemoteCatalogPayload, loadMergedCatalog, readResponseBytesBounded } from './catalog-fetcher';
import { generateVietQRPayload } from '../shared/vietqr';
import { classifyWithWorkersAi, shouldInvokeAiFallback } from './ai-classifier';
import {
  generateRandomSecret,
  sha256Hex,
  signAdminSession,
  timingSafeEqualStr,
  verifyAdminSession,
  verifyWebhookSignature,
} from './crypto';
import {
  cancelPaymentLink,
  checkLoginRateLimit,
  clearLoginFailures,
  createPaymentLink,
  createWebhook,
  ensureSchema,
  exportTransactionsCsv,
  getDashboardSummary,
  getInboundEvent,
  getPublicPaymentLinkBySlug,
  getSettings,
  getTransactionDetail,
  getWebhookById,
  listBankAccounts,
  listDeliveries,
  listInboundEvents,
  listPaymentLinks,
  listSepayApiTransactions,
  listStaffCreditTransactions,
  listTransactions,
  listWebhooks,
  markGeneratedAdminPasswordClaimed,
  recordLoginFailure,
  resolveRuntimeSecrets,
  updateSettings,
  updateWebhook,
  type RuntimeSecrets,
} from './db';
import {
  assertAllowedWebhookUrl,
  dispatchWebhooksForTransaction,
  executeDeliveryById,
  formatVietnamSqlDateTime,
  normalizeWebhookMethod,
  retryDueDeliveries,
  sendTelegramTransactionAlert,
  sendTestWebhook,
} from './dispatcher';
import { parseStoredMail } from '../shared/mail';
import type { Env } from './env';
import { htmlToCleanText, parseBankEmail, parseBankNotification, splitNotificationBatch } from './parser';
import { ingestJsonEmail, ingestRawMimeEmail, ingestWebhookJson, parseWebhookPayload } from './pipeline';
import { verifyCloudflareAccessJwt, verifyTurnstileToken } from './security';
import { autoBindCloudflareEmailDomain } from './email-routing';
import { runScheduledFinanceTasks } from './finance-db';
import { handleFinanceApiRequest } from './finance-routes';
import { handleMcpRequest } from './mcp';
import { synthesizeVietnameseSpeech } from './tts';

export { RealtimeHub } from './realtime';

const SESSION_COOKIE = 'pp_session';
const MAX_JSON_BYTES = 256 * 1024;
const MAX_EMAIL_BYTES = 2 * 1024 * 1024;

const SECURITY_HEADERS: Record<string, string> = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
  'Content-Security-Policy':
    "default-src 'self'; script-src 'self' https://challenges.cloudflare.com; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com data:; img-src 'self' data: blob: https://cdn.vietqr.io https://img.vietqr.io https://vietqr.net; media-src 'self' blob: data:; connect-src 'self' ws: wss: https://challenges.cloudflare.com; frame-src https://challenges.cloudflare.com; frame-ancestors 'none'; base-uri 'self'; form-action 'self'",
};

class HttpError extends Error {
  status: number;
  extraHeaders?: Record<string, string>;
  constructor(status: number, message: string, extraHeaders?: Record<string, string>) {
    super(message);
    this.status = status;
    this.extraHeaders = extraHeaders;
  }
}

function withSecurityHeaders(res: Response): Response {
  const headers = new Headers(res.headers);
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) {
    if (!headers.has(k)) headers.set(k, v);
  }
  return new Response(res.body, {
    status: res.status,
    statusText: res.statusText,
    headers,
  });
}

function json(data: unknown, status = 200, extraHeaders?: Record<string, string>): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...SECURITY_HEADERS,
      ...extraHeaders,
    },
  });
}

async function readBoundedBuffer(request: Request, maxBytes: number): Promise<ArrayBuffer> {
  const declared = Number(request.headers.get('content-length') || 0);
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new HttpError(413, 'Kích thước dữ liệu gửi lên vượt quá giới hạn cho phép');
  }
  const buf = await request.arrayBuffer();
  if (buf.byteLength > maxBytes) {
    throw new HttpError(413, 'Kích thước dữ liệu gửi lên vượt quá giới hạn cho phép');
  }
  return buf;
}

async function readBoundedText(request: Request, maxBytes = MAX_JSON_BYTES): Promise<string> {
  const buf = await readBoundedBuffer(request, maxBytes);
  return new TextDecoder().decode(buf);
}

async function readJsonBody<T = Record<string, unknown>>(
  request: Request,
  maxBytes = MAX_JSON_BYTES,
): Promise<T> {
  const raw = await readBoundedText(request, maxBytes);
  if (!raw.trim()) return {} as T;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new HttpError(400, 'Dữ liệu JSON phải là một đối tượng hợp lệ');
    }
    return parsed as T;
  } catch (err) {
    if (err instanceof HttpError) throw err;
    throw new HttpError(400, 'Dữ liệu JSON gửi lên không hợp lệ');
  }
}

function isSameOriginMutation(request: Request, expectedOrigin: string): boolean {
  const method = request.method.toUpperCase();
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return true;
  const origin = request.headers.get('origin');
  if (origin && origin !== expectedOrigin) return false;
  const fetchSite = request.headers.get('sec-fetch-site')?.toLowerCase();
  if (fetchSite && fetchSite !== 'same-origin' && fetchSite !== 'none') return false;
  return true;
}

function getClientIp(request: Request): string {
  return request.headers.get('cf-connecting-ip')?.trim() || 'local';
}

async function enforceTokenRateLimit(db: D1Database, request: Request): Promise<void> {
  const rate = await checkLoginRateLimit(db, `tok:${getClientIp(request)}`);
  if (!rate.allowed) {
    throw new HttpError(
      429,
      `Quá nhiều yêu cầu sai khoá xác thực. Vui lòng thử lại sau ${rate.retryAfterSec} giây.`,
      { 'Retry-After': String(rate.retryAfterSec) },
    );
  }
}

async function recordTokenFailure(db: D1Database, request: Request): Promise<void> {
  await recordLoginFailure(db, `tok:${getClientIp(request)}`);
}

async function revokeStaffRealtimeSockets(env: Env): Promise<void> {
  if (!env.REALTIME_HUB) return;
  try {
    const stub = env.REALTIME_HUB.getByName('default') as unknown as {
      disconnectStaffSockets?: () => Promise<number>;
    };
    if (typeof stub.disconnectStaffSockets === 'function') {
      await stub.disconnectStaffSockets();
    }
  } catch (err) {
    console.warn('[pay-personal] Failed to revoke staff sockets:', err instanceof Error ? err.message : err);
  }
}
function readCookie(request: Request, name: string): string | null {
  const raw = request.headers.get('cookie');
  if (!raw) return null;
  for (const part of raw.split(';')) {
    const idx = part.indexOf('=');
    if (idx > 0 && part.slice(0, idx).trim() === name) {
      try {
        return decodeURIComponent(part.slice(idx + 1).trim());
      } catch {
        return null;
      }
    }
  }
  return null;
}

async function resolveAdminAuth(
  request: Request,
  env: Env,
  secrets?: RuntimeSecrets,
): Promise<{ authenticated: boolean; accessEmail: string | null }> {
  const url = new URL(request.url);
  if (env.CF_ACCESS_TEAM_DOMAIN?.trim() && env.CF_ACCESS_AUD?.trim()) {
    const access = await verifyCloudflareAccessJwt(request, env);
    if (access.ok) {
      if (!isSameOriginMutation(request, url.origin)) {
        return { authenticated: false, accessEmail: null };
      }
      return { authenticated: true, accessEmail: access.email || null };
    }
  }

  const resolved = secrets ?? (await resolveRuntimeSecrets(env.DB, env));
  const secret = resolved.sessionSecret;
  if (!secret || !resolved.adminPassword) {
    return { authenticated: false, accessEmail: null };
  }

  const authHeader = request.headers.get('authorization') || '';
  if (/^Bearer\s+/i.test(authHeader)) {
    const bearer = authHeader.replace(/^Bearer\s+/i, '').trim();
    if (await verifyAdminSession(bearer, secret)) {
      return { authenticated: true, accessEmail: null };
    }
  }

  const cookieToken = readCookie(request, SESSION_COOKIE);
  if (cookieToken && (await verifyAdminSession(cookieToken, secret))) {
    if (!isSameOriginMutation(request, url.origin)) {
      return { authenticated: false, accessEmail: null };
    }
    return { authenticated: true, accessEmail: null };
  }
  return { authenticated: false, accessEmail: null };
}

async function isAdminAuthenticated(request: Request, env: Env, secrets?: RuntimeSecrets): Promise<boolean> {
  const auth = await resolveAdminAuth(request, env, secrets);
  return auth.authenticated;
}

function getEdgeCapabilities(env: Env): EdgeCapabilities {
  return {
    ai_bound: Boolean(env.AI),
    realtime_bound: Boolean(env.REALTIME_HUB),
    turnstile_configured: Boolean(env.TURNSTILE_SITE_KEY?.trim() && env.TURNSTILE_SECRET_KEY?.trim()),
    access_configured: Boolean(env.CF_ACCESS_TEAM_DOMAIN?.trim() && env.CF_ACCESS_AUD?.trim()),
    google_tts_configured: Boolean(env.GOOGLE_TTS_API_KEY?.trim()),
    smart_placement: true,
  };
}

async function verifyApiKeyAuth(request: Request, env: Env): Promise<{ ok: boolean; reason?: string }> {
  await enforceTokenRateLimit(env.DB, request);
  const settings = await getSettings(env.DB, env);
  const suppliedKey =
    request.headers.get('x-api-key')?.trim() ||
    request.headers
      .get('authorization')
      ?.replace(/^(?:Bearer|Apikey)\s+/i, '')
      .trim() ||
    '';
  if (suppliedKey && (await timingSafeEqualStr(suppliedKey, settings.ingest_api_key))) {
    return { ok: true };
  }
  await recordTokenFailure(env.DB, request);
  return { ok: false, reason: 'Thiếu hoặc sai API Key (X-Api-Key / Authorization: Bearer)' };
}

async function verifyStaffToken(
  request: Request,
  env: Env,
  recordEmpty = false,
): Promise<{ ok: boolean; allowedBanks: string[]; appTitle: string }> {
  const url = new URL(request.url);
  const supplied =
    request.headers.get('x-staff-token')?.trim() ||
    url.searchParams.get('staff_token')?.trim() ||
    '';
  if (!supplied && !recordEmpty) {
    return { ok: false, allowedBanks: [], appTitle: env.APP_TITLE || 'Pay Personal' };
  }
  await enforceTokenRateLimit(env.DB, request);
  const settings = await getSettings(env.DB, env);
  if (!supplied || !settings.staff_viewer_enabled || !settings.staff_viewer_token) {
    await recordTokenFailure(env.DB, request);
    return { ok: false, allowedBanks: [], appTitle: env.APP_TITLE || 'Pay Personal' };
  }
  const ok = await timingSafeEqualStr(supplied, settings.staff_viewer_token);
  if (!ok) {
    await recordTokenFailure(env.DB, request);
  }
  return {
    ok,
    allowedBanks: ok ? settings.staff_allowed_banks : [],
    appTitle: env.APP_TITLE || 'Pay Personal',
  };
}

function toSepayTransactionDto(tx: TransactionRecord) {
  return {
    id: String(tx.id),
    bank_brand_name: tx.bank_name,
    account_number: tx.account_number || '',
    transaction_date: formatVietnamSqlDateTime(tx.transaction_date),
    amount_out: tx.transaction_type === 'debit' ? String(Math.round(tx.amount)) : '0',
    amount_in: tx.transaction_type === 'credit' ? String(Math.round(tx.amount)) : '0',
    accumulated: tx.balance_after !== null && tx.balance_after !== undefined ? String(Math.round(tx.balance_after)) : '0',
    transaction_content: tx.description || '',
    reference_number: tx.reference_code || '',
    code: tx.order_id || null,
    sub_account: null,
    bank_account_id: tx.bank_code,
  };
}

async function verifyIngestAuth(
  request: Request,
  rawBody: string,
  env: Env,
): Promise<{ ok: boolean; reason?: string }> {
  await enforceTokenRateLimit(env.DB, request);
  const settings = await getSettings(env.DB, env);

  // 1. Check API Key header (X-Api-Key or Authorization: Bearer/Apikey)
  const suppliedKey =
    request.headers.get('x-api-key')?.trim() ||
    request.headers
      .get('authorization')
      ?.replace(/^(?:Bearer|Apikey)\s+/i, '')
      .trim() ||
    '';

  if (suppliedKey && (await timingSafeEqualStr(suppliedKey, settings.ingest_api_key))) {
    return { ok: true };
  }

  // 2. Check HMAC-SHA256 signature header (X-Webhook-Signature or X-SePay-Signature)
  const sigHeader =
    request.headers.get('x-webhook-signature') ||
    request.headers.get('x-sepay-signature') ||
    request.headers.get('x-signature');
  const tsHeader = request.headers.get('x-sepay-timestamp');

  if (sigHeader) {
    const valid = await verifyWebhookSignature(settings.ingest_hmac_secret, rawBody, sigHeader, tsHeader);
    if (valid) return { ok: true };
    await recordTokenFailure(env.DB, request);
    return { ok: false, reason: 'Chữ ký HMAC không hợp lệ' };
  }

  await recordTokenFailure(env.DB, request);
  return { ok: false, reason: 'Thiếu hoặc sai X-Api-Key / X-Webhook-Signature' };
}

function parseInboundWebhookBody(rawBody: string, contentType: string): Record<string, unknown> | null {
  const trimmed = rawBody.trim();
  if (!trimmed) return null;

  const ct = contentType.toLowerCase();
  if (ct.includes('application/x-www-form-urlencoded')) {
    return Object.fromEntries(new URLSearchParams(rawBody).entries());
  }

  if (trimmed.startsWith('{') || ct.includes('application/json')) {
    try {
      const parsed = JSON.parse(rawBody) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
      if (typeof parsed === 'string') return { message: parsed };
    } catch {
      // Salvage iOS Shortcuts JSON templates containing raw unescaped newlines inside string values
      if (trimmed.startsWith('{')) {
        try {
          const salvaged = JSON.parse(rawBody.replace(/\r?\n/g, '\\n')) as unknown;
          if (salvaged && typeof salvaged === 'object' && !Array.isArray(salvaged)) {
            return salvaged as Record<string, unknown>;
          }
        } catch {
          return null;
        }
      }
      if (ct.includes('application/json')) return null;
    }
  }

  if (ct.includes('text/plain') || !ct) {
    return { message: rawBody };
  }

  return null;
}

async function handleApiRequest(
  request: Request,
  env: Env,
  ctx?: ExecutionContext,
): Promise<Response> {
  const url = new URL(request.url);
  const path = url.pathname;
  const method = request.method.toUpperCase();
  const waitUntil = ctx ? (p: Promise<unknown>) => ctx.waitUntil(p) : undefined;

  // ─── Public Health & Auth Routes ─────────────────────────────────────────
  if (method === 'GET' && path === '/api/health') {
    const secrets = await resolveRuntimeSecrets(env.DB, env);
    return json({
      ok: true,
      service: 'pay-personal',
      app_title: env.APP_TITLE || 'Pay Personal',
      password_configured: Boolean(secrets.adminPassword),
    });
  }

  if (method === 'GET' && path === '/api/auth/me') {
    const secrets = await resolveRuntimeSecrets(env.DB, env);
    const auth = await resolveAdminAuth(request, env, secrets);
    return json({
      authenticated: auth.authenticated,
      access_email: auth.accessEmail,
      app_title: env.APP_TITLE || 'Pay Personal',
      password_configured: Boolean(secrets.adminPassword),
      generated_admin_password:
        !auth.authenticated && secrets.adminPasswordGenerated && !secrets.adminPasswordClaimed
          ? secrets.adminPassword
          : null,
      turnstile_site_key: env.TURNSTILE_SITE_KEY?.trim() || null,
      edge_capabilities: getEdgeCapabilities(env),
    });
  }

  if (method === 'POST' && path === '/api/auth/login') {
    const secrets = await resolveRuntimeSecrets(env.DB, env);
    const adminPass = secrets.adminPassword;
    if (!adminPass) {
      return json(
        { error: 'Chưa cấu hình ADMIN_PASSWORD trên Worker (chạy wrangler secret put ADMIN_PASSWORD)' },
        503,
      );
    }
    const clientIp = request.headers.get('cf-connecting-ip')?.trim() || 'local';
    const rate = await checkLoginRateLimit(env.DB, clientIp);
    if (!rate.allowed) {
      return json(
        { error: `Đăng nhập sai quá nhiều lần. Vui lòng thử lại sau ${rate.retryAfterSec} giây.` },
        429,
        { 'Retry-After': String(rate.retryAfterSec) },
      );
    }

    const body = await readJsonBody<{ password?: string; turnstile_token?: string }>(request, 16 * 1024);
    const turnstileSecret = env.TURNSTILE_SECRET_KEY?.trim();
    if (turnstileSecret) {
      const check = await verifyTurnstileToken({
        token: String(body.turnstile_token || ''),
        remoteIp: clientIp,
        expectedHostname: url.hostname,
        secretKey: turnstileSecret,
      });
      if (!check.ok) {
        return json({ error: check.error || 'Xác minh Cloudflare Turnstile thất bại' }, 403);
      }
    }

    const supplied = String(body.password || '');
    if (!(await timingSafeEqualStr(supplied, adminPass))) {
      await recordLoginFailure(env.DB, clientIp);
      return json({ error: 'Mật khẩu quản trị không chính xác' }, 401);
    }
    await clearLoginFailures(env.DB, clientIp);
    if (secrets.adminPasswordGenerated && !secrets.adminPasswordClaimed) {
      await markGeneratedAdminPasswordClaimed(env.DB);
    }
    const token = await signAdminSession(secrets.sessionSecret);
    const isSecure = url.protocol === 'https:';
    const cookie = `${SESSION_COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${7 * 86400}${isSecure ? '; Secure' : ''}`;
    return json({ ok: true }, 200, { 'Set-Cookie': cookie });
  }

  if (method === 'POST' && path === '/api/auth/logout') {
    if (!isSameOriginMutation(request, url.origin)) {
      return json({ error: 'Yêu cầu đăng xuất chéo nguồn bị từ chối' }, 403);
    }
    const isSecure = url.protocol === 'https:';
    return json({ ok: true }, 200, {
      'Set-Cookie': `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0${isSecure ? '; Secure' : ''}`,
    });
  }

  // ─── Inbound Gateways (Email HTTP & Webhook HTTP) ────────────────────────
  if (method === 'POST' && path === '/api/ingest/webhook') {
    const rawBody = await readBoundedText(request, MAX_JSON_BYTES);
    const auth = await verifyIngestAuth(request, rawBody, env);
    if (!auth.ok) return json({ error: auth.reason || 'Unauthorized' }, 401);

    const parsedBody = parseInboundWebhookBody(rawBody, request.headers.get('content-type') || '');
    if (!parsedBody) {
      return json({ error: 'Payload không phải JSON hoặc văn bản thông báo hợp lệ' }, 400);
    }

    const outcome = await ingestWebhookJson({
      db: env.DB,
      env,
      rawBody,
      body: parsedBody,
      waitUntil,
    });
    return json({ success: true, ...outcome });
  }

  if (method === 'POST' && path === '/api/ingest/email') {
    const contentType = (request.headers.get('content-type') || '').toLowerCase();
    if (contentType.includes('application/json')) {
      const rawBody = await readBoundedText(request, MAX_EMAIL_BYTES);
      const auth = await verifyIngestAuth(request, rawBody, env);
      if (!auth.ok) return json({ error: auth.reason || 'Unauthorized' }, 401);
      let body: Record<string, string>;
      try {
        const parsed = JSON.parse(rawBody) as unknown;
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          return json({ error: 'Payload JSON email không hợp lệ' }, 400);
        }
        body = parsed as Record<string, string>;
      } catch {
        return json({ error: 'Payload JSON email không hợp lệ' }, 400);
      }
      const outcome = await ingestJsonEmail({ db: env.DB, env, body, waitUntil });
      return json({ success: true, ...outcome });
    } else {
      const rawBuffer = await readBoundedBuffer(request, MAX_EMAIL_BYTES);
      const rawText = new TextDecoder().decode(rawBuffer);
      const auth = await verifyIngestAuth(request, rawText, env);
      if (!auth.ok) return json({ error: auth.reason || 'Unauthorized' }, 401);
      const outcome = await ingestRawMimeEmail({ db: env.DB, env, rawBuffer, waitUntil });
      return json({ success: true, ...outcome });
    }
  }

  // ─── Public Payment Link Checkout & Dynamic QR Image ────────────────────
  const publicPayMatch = path.match(/^\/api\/public\/pay\/([a-zA-Z0-9_-]{4,32})$/);
  if (method === 'GET' && publicPayMatch) {
    const settings = await getSettings(env.DB, env);
    const checkout = await getPublicPaymentLinkBySlug(
      env.DB,
      publicPayMatch[1],
      settings.shop_name.trim() || env.APP_TITLE || 'Pay Personal',
    );
    if (!checkout) return json({ error: 'Không tìm thấy liên kết thanh toán' }, 404);
    return json({ data: checkout });
  }

  if (method === 'GET' && path === '/api/qr/img') {
    const bankParam = (url.searchParams.get('bank') || '').trim();
    const accParam = (url.searchParams.get('acc') || url.searchParams.get('account') || '').trim();
    const amountRaw = Number(url.searchParams.get('amount') || 0);
    const desParam = (url.searchParams.get('des') || url.searchParams.get('addInfo') || '').trim();
    const bank = findBank(bankParam);
    if (!bank || !/^[A-Za-z0-9]{4,24}$/.test(accParam)) {
      return json({ error: 'Thiếu hoặc sai tham số bank / acc hợp lệ' }, 400);
    }
    const payload = generateVietQRPayload({
      bin: bank.bin,
      accountNumber: accParam,
      amount: Number.isFinite(amountRaw) && amountRaw > 0 ? Math.round(amountRaw) : undefined,
      addInfo: desParam || undefined,
    });
    const svg = await QRCode.toString(payload, {
      type: 'svg',
      margin: 1,
      width: 320,
      color: { dark: '#0b1426', light: '#ffffff' },
    });
    return new Response(svg, {
      status: 200,
      headers: {
        'Content-Type': 'image/svg+xml; charset=utf-8',
        'Cache-Control': 'public, max-age=86400',
        'Cross-Origin-Resource-Policy': 'cross-origin',
        ...SECURITY_HEADERS,
      },
    });
  }

  // ─── SePay-Compatible Pull API (/api/sepay/* & /userapi/*) ───────────────
  if (
    method === 'GET' &&
    (path === '/api/sepay/transactions/list' ||
      path === '/userapi/transactions/list' ||
      path === '/userapi/v2/transactions')
  ) {
    const auth = await verifyApiKeyAuth(request, env);
    if (!auth.ok) return json({ status: 401, error: auth.reason || 'Unauthorized' }, 401);
    const sinceIdRaw = url.searchParams.get('since_id');
    const amtInRaw = url.searchParams.get('amount_in');
    const amtOutRaw = url.searchParams.get('amount_out');
    const list = await listSepayApiTransactions(env.DB, {
      account_number: url.searchParams.get('account_number') || undefined,
      transaction_date_min: url.searchParams.get('transaction_date_min') || undefined,
      transaction_date_max: url.searchParams.get('transaction_date_max') || undefined,
      since_id: sinceIdRaw ? Number(sinceIdRaw) : undefined,
      limit: Number(url.searchParams.get('limit') || 50),
      reference_number: url.searchParams.get('reference_number') || undefined,
      amount_in: amtInRaw ? Number(amtInRaw) : undefined,
      amount_out: amtOutRaw ? Number(amtOutRaw) : undefined,
    });
    return json({
      status: 200,
      error: null,
      messages: { success: true },
      transactions: list.map(toSepayTransactionDto),
    });
  }

  const sepayDetailMatch = path.match(/^\/(?:api\/sepay|userapi)\/transactions\/details\/(\d+)$/);
  if (method === 'GET' && sepayDetailMatch) {
    const auth = await verifyApiKeyAuth(request, env);
    if (!auth.ok) return json({ status: 401, error: auth.reason || 'Unauthorized' }, 401);
    const tx = await getTransactionDetail(env.DB, Number(sepayDetailMatch[1]));
    if (!tx) return json({ status: 404, error: 'Transaction not found' }, 404);
    return json({
      status: 200,
      error: null,
      messages: { success: true },
      transaction: toSepayTransactionDto(tx),
    });
  }

  if (
    method === 'GET' &&
    (path === '/api/sepay/bankaccounts/list' || path === '/userapi/bankaccounts/list')
  ) {
    const auth = await verifyApiKeyAuth(request, env);
    if (!auth.ok) return json({ status: 401, error: auth.reason || 'Unauthorized' }, 401);
    const accounts = await listBankAccounts(env.DB);
    return json({
      status: 200,
      error: null,
      messages: { success: true },
      bankaccounts: accounts.map((a) => ({
        id: String(a.id),
        bank_short_name: a.bank_name,
        bank_code: a.bank_code,
        account_number: a.account_number,
        account_holder_name: a.account_holder,
        active: '1',
      })),
    });
  }

  // ─── Staff / Cashier Read-Only Feed (Hides balance_after & debits) ───────
  if (method === 'GET' && path === '/api/staff/feed') {
    const staff = await verifyStaffToken(request, env, true);
    if (!staff.ok) {
      return json({ error: 'Liên kết thu ngân đã bị tắt hoặc mã truy cập không đúng' }, 401);
    }
    const [allAccounts, transactions] = await Promise.all([
      listBankAccounts(env.DB),
      listStaffCreditTransactions(env.DB, staff.allowedBanks, 40),
    ]);
    const filteredAccounts =
      staff.allowedBanks.length > 0
        ? allAccounts.filter((a) => staff.allowedBanks.includes(a.bank_code.toUpperCase()))
        : allAccounts;
    return json({
      data: {
        app_title: staff.appTitle,
        allowed_banks: staff.allowedBanks,
        bank_accounts: filteredAccounts,
        transactions,
      },
    });
  }

  // ─── Realtime WebSocket & Google TTS (Admin OR valid Staff Token) ────────
  if (method === 'GET' && path === '/api/realtime/ws') {
    const isAdmin = await isAdminAuthenticated(request, env);
    const staff = isAdmin ? { ok: false, allowedBanks: [] as string[] } : await verifyStaffToken(request, env);
    if (!isAdmin && !staff.ok) {
      return json({ error: 'Phiên đăng nhập hết hạn hoặc chưa xác thực' }, 401);
    }
    const originHeader = request.headers.get('origin');
    if (originHeader && originHeader !== url.origin) {
      return json({ error: 'Kết nối WebSocket chéo nguồn bị từ chối' }, 403);
    }
    if (!env.REALTIME_HUB) {
      return json({ error: 'Chưa gắn Durable Object REALTIME_HUB trong cấu hình Worker' }, 503);
    }
    const stub = env.REALTIME_HUB.getByName('default');
    const hubUrl = new URL(request.url);
    hubUrl.searchParams.delete('role');
    hubUrl.searchParams.delete('banks');
    if (!isAdmin && staff.ok) {
      hubUrl.searchParams.set('role', 'staff');
      hubUrl.searchParams.set('banks', staff.allowedBanks.join(','));
    } else {
      hubUrl.searchParams.set('role', 'admin');
    }
    return stub.fetch(new Request(hubUrl.toString(), request));
  }

  if (method === 'GET' && path === '/api/tts') {
    const isAdmin = await isAdminAuthenticated(request, env);
    const staff = isAdmin ? { ok: false } : await verifyStaffToken(request, env);
    if (!isAdmin && !staff.ok) {
      return json({ error: 'Phiên đăng nhập hết hạn hoặc chưa xác thực' }, 401);
    }
    const rawText = (url.searchParams.get('text') || '').trim();
    const voice = (url.searchParams.get('voice') || 'google-vi').trim();
    if (!rawText || rawText.length > 800) {
      return json({ error: 'Nội dung TTS phải dài từ 1 đến 800 ký tự' }, 400);
    }

    const edgeCache =
      typeof caches !== 'undefined' ? (caches as unknown as { default?: Cache }).default : undefined;
    const cacheKey = new Request(
      `https://tts-cache.pay-personal.local/v1?voice=${encodeURIComponent(voice)}&text=${encodeURIComponent(rawText)}`,
    );
    if (edgeCache) {
      const cached = await edgeCache.match(cacheKey);
      if (cached) return withSecurityHeaders(cached);
    }

    try {
      const audioBytes = await synthesizeVietnameseSpeech({
        text: rawText,
        voice,
        googleApiKey: env.GOOGLE_TTS_API_KEY,
      });
      const bodyBuffer = audioBytes.buffer.slice(
        audioBytes.byteOffset,
        audioBytes.byteOffset + audioBytes.byteLength,
      ) as ArrayBuffer;
      const resp = new Response(bodyBuffer, {
        status: 200,
        headers: {
          'Content-Type': 'audio/mpeg',
          'Cache-Control': 'private, max-age=86400',
          ...SECURITY_HEADERS,
        },
      });
      if (edgeCache) {
        const cacheCopy = resp.clone();
        if (ctx) ctx.waitUntil(edgeCache.put(cacheKey, cacheCopy));
        else await edgeCache.put(cacheKey, cacheCopy);
      }
      return resp;
    } catch (err) {
      return json(
        { error: err instanceof Error ? err.message : 'Không thể tạo giọng đọc tiếng Việt' },
        502,
      );
    }
  }

  // ─── Pay Finance v1 REST API (own multi-user auth OR Owner SSO fallback) ─
  if (path === '/api/v1/finance' || path.startsWith('/api/v1/finance/')) {
    const adminFallback = await resolveAdminAuth(request, env);
    return handleFinanceApiRequest(request, env, adminFallback, json, SECURITY_HEADERS);
  }

  // ─── Admin Authentication Gate for all remaining /api/* routes ───────────
  const adminSecrets = await resolveRuntimeSecrets(env.DB, env);
  if (!(await isAdminAuthenticated(request, env, adminSecrets))) {
    return json({ error: 'Phiên đăng nhập hết hạn hoặc chưa xác thực' }, 401);
  }

  await ensureSchema(env.DB);
  const allowLocal = env.ALLOW_LOCAL_WEBHOOKS === 'true';

  // Dashboard
  if (method === 'GET' && path === '/api/dashboard') {
    return json({ data: await getDashboardSummary(env.DB) });
  }

  // Transactions
  if (method === 'GET' && path === '/api/transactions') {
    const result = await listTransactions(env.DB, {
      page: Number(url.searchParams.get('page') || 1),
      limit: Number(url.searchParams.get('limit') || 30),
      search: url.searchParams.get('search') || undefined,
      bank_code: url.searchParams.get('bank_code') || undefined,
      type: url.searchParams.get('type') || undefined,
      source: url.searchParams.get('source') || undefined,
      webhook_status: url.searchParams.get('webhook_status') || undefined,
      date_from: url.searchParams.get('date_from') || undefined,
      date_to: url.searchParams.get('date_to') || undefined,
    });
    return json(result);
  }

  if (method === 'GET' && path === '/api/transactions/export.csv') {
    const csv = await exportTransactionsCsv(env.DB, {
      search: url.searchParams.get('search') || undefined,
      bank_code: url.searchParams.get('bank_code') || undefined,
      type: url.searchParams.get('type') || undefined,
      source: url.searchParams.get('source') || undefined,
      webhook_status: url.searchParams.get('webhook_status') || undefined,
      date_from: url.searchParams.get('date_from') || undefined,
      date_to: url.searchParams.get('date_to') || undefined,
    });
    return new Response(csv, {
      status: 200,
      headers: {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': 'attachment; filename="transactions_export.csv"',
        'Cache-Control': 'no-store',
        ...SECURITY_HEADERS,
      },
    });
  }

  if (method === 'POST' && path === '/api/transactions/bulk-delete') {
    const body = await readJsonBody<{ ids?: number[] }>(request);
    const ids = (Array.isArray(body.ids) ? body.ids : [])
      .map(Number)
      .filter((n) => Number.isInteger(n) && n > 0)
      .slice(0, 500);
    if (ids.length > 0) {
      await env.DB.batch([
        ...ids.map((id) => env.DB.prepare('DELETE FROM webhook_deliveries WHERE transaction_id = ?').bind(id)),
        ...ids.map((id) => env.DB.prepare('DELETE FROM transactions WHERE id = ?').bind(id)),
      ]);
    }
    return json({ ok: true, deleted: ids.length });
  }

  const txIdMatch = path.match(/^\/api\/transactions\/(\d+)(?:\/(retry))?$/);
  if (txIdMatch) {
    const txId = Number(txIdMatch[1]);
    const action = txIdMatch[2];
    if (method === 'GET' && !action) {
      const detail = await getTransactionDetail(env.DB, txId);
      if (!detail) return json({ error: 'Không tìm thấy giao dịch' }, 404);
      return json({ data: detail });
    }
    if (method === 'DELETE' && !action) {
      await env.DB.batch([
        env.DB.prepare('DELETE FROM webhook_deliveries WHERE transaction_id = ?').bind(txId),
        env.DB.prepare('DELETE FROM transactions WHERE id = ?').bind(txId),
      ]);
      return json({ ok: true });
    }
    if (method === 'POST' && action === 'retry') {
      const detail = await getTransactionDetail(env.DB, txId);
      if (!detail) return json({ error: 'Không tìm thấy giao dịch' }, 404);
      const settings = await getSettings(env.DB, env);
      const existingFailed = (detail.deliveries || []).filter((d) => d.status !== 'success');
      if (existingFailed.length > 0) {
        await Promise.allSettled(
          existingFailed.map(async (d) => {
            await env.DB
              .prepare("UPDATE webhook_deliveries SET status = 'pending', attempt_number = 0 WHERE id = ?")
              .bind(d.id)
              .run();
            await executeDeliveryById(env.DB, d.id, allowLocal);
          }),
        );
      } else {
        await dispatchWebhooksForTransaction(env.DB, detail, settings, allowLocal);
      }
      return json({ ok: true, data: await getTransactionDetail(env.DB, txId) });
    }
  }

  // Inbound Events
  if (method === 'GET' && path === '/api/inbound-events') {
    const summary = url.searchParams.get('view') === 'summary';
    const data = await listInboundEvents(env.DB, {
      channel: url.searchParams.get('channel') || undefined,
      status: url.searchParams.get('status') || undefined,
      limit: Number(url.searchParams.get('limit') || 60),
      includePayload: !summary,
    });
    return json({ data });
  }

  const inboundReadMatch = path.match(/^\/api\/inbound-events\/(\d+)$/);
  if (method === 'GET' && inboundReadMatch) {
    const row = await getInboundEvent(env.DB, Number(inboundReadMatch[1]));
    if (!row) return json({ error: 'Không tìm thấy thư' }, 404);
    const mail = row.channel === 'email' ? parseStoredMail(row.payload_json) : null;
    return json({ data: row, mail });
  }

  const dismissMatch = path.match(/^\/api\/inbound-events\/(\d+)\/dismiss$/);
  if (method === 'POST' && dismissMatch) {
    await env.DB
      .prepare("UPDATE inbound_events SET status = 'confirmed' WHERE id = ?")
      .bind(Number(dismissMatch[1]))
      .run();
    return json({ ok: true });
  }

  // Outbound Webhooks CRUD & Live Test
  if (path === '/api/webhooks') {
    if (method === 'GET') {
      return json({ data: await listWebhooks(env.DB) });
    }
    if (method === 'POST') {
      const body = await readJsonBody<Record<string, unknown>>(request);
      if (!body.name || !body.url) return json({ error: 'Tên và URL là bắt buộc' }, 400);
      try {
        assertAllowedWebhookUrl(String(body.url), allowLocal);
        body.http_method = normalizeWebhookMethod(body.http_method as string | undefined);
        const created = await createWebhook(env.DB, body);
        return json({ data: created }, 201);
      } catch (err) {
        return json({ error: err instanceof Error ? err.message : 'Cấu hình Webhook không hợp lệ' }, 400);
      }
    }
  }

  const whMatch = path.match(/^\/api\/webhooks\/(\d+)(?:\/(test))?$/);
  if (whMatch) {
    const whId = Number(whMatch[1]);
    const sub = whMatch[2];
    if (method === 'PUT' && !sub) {
      const body = await readJsonBody<Record<string, unknown>>(request);
      try {
        if (body.url !== undefined) assertAllowedWebhookUrl(String(body.url), allowLocal);
        if (body.http_method !== undefined) {
          body.http_method = normalizeWebhookMethod(body.http_method as string | undefined);
        }
        const updated = await updateWebhook(env.DB, whId, body);
        if (!updated) return json({ error: 'Webhook không tồn tại' }, 404);
        return json({ data: updated });
      } catch (err) {
        return json({ error: err instanceof Error ? err.message : 'Cấu hình Webhook không hợp lệ' }, 400);
      }
    }
    if (method === 'DELETE' && !sub) {
      await env.DB.batch([
        env.DB.prepare('DELETE FROM webhook_deliveries WHERE webhook_id = ?').bind(whId),
        env.DB.prepare('DELETE FROM webhooks WHERE id = ?').bind(whId),
      ]);
      return json({ ok: true });
    }
    if (method === 'POST' && sub === 'test') {
      const rule = await getWebhookById(env.DB, whId);
      if (!rule) return json({ error: 'Webhook không tồn tại' }, 404);
      const overrides = await readJsonBody<Record<string, unknown>>(request);
      const result = await sendTestWebhook(rule, overrides, allowLocal);
      return json({ data: result });
    }
  }

  // Deliveries
  if (method === 'GET' && path === '/api/deliveries') {
    const data = await listDeliveries(
      env.DB,
      Number(url.searchParams.get('limit') || 60),
      url.searchParams.get('status') || undefined,
    );
    return json({ data });
  }

  const delivMatch = path.match(/^\/api\/deliveries\/(\d+)\/retry$/);
  if (method === 'POST' && delivMatch) {
    const delivId = Number(delivMatch[1]);
    await env.DB
      .prepare("UPDATE webhook_deliveries SET status = 'pending', attempt_number = 0 WHERE id = ?")
      .bind(delivId)
      .run();
    const updated = await executeDeliveryById(env.DB, delivId, allowLocal);
    if (!updated) return json({ error: 'Không tìm thấy bản ghi gửi Webhook' }, 404);
    return json({ data: updated });
  }

  // Bank Accounts (for VietQR)
  if (path === '/api/bank-accounts') {
    if (method === 'GET') {
      return json({ data: await listBankAccounts(env.DB) });
    }
    if (method === 'POST') {
      const body = await readJsonBody<{
        bank_code?: string;
        account_number?: string;
        account_holder?: string;
        default_prefix?: string;
        is_default?: boolean;
      }>(request);
      const bank = findBank(body.bank_code);
      if (!bank || !body.account_number?.trim() || !body.account_holder?.trim()) {
        return json({ error: 'Vui lòng chọn ngân hàng, số tài khoản và tên chủ tài khoản' }, 400);
      }
      if (body.is_default) {
        await env.DB.prepare('UPDATE bank_accounts SET is_default = 0').run();
      }
      const nowIso = new Date().toISOString();
      await env.DB
        .prepare(
          `INSERT INTO bank_accounts (
            bank_code, bank_bin, bank_name, account_number, account_holder, default_prefix, is_default, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(
          bank.code,
          bank.bin,
          bank.shortName,
          body.account_number.trim(),
          body.account_holder.trim().toUpperCase(),
          (body.default_prefix || 'DH').trim().toUpperCase(),
          body.is_default ? 1 : 0,
          nowIso,
        )
        .run();
      return json({ data: await listBankAccounts(env.DB) }, 201);
    }
  }

  const bankAccMatch = path.match(/^\/api\/bank-accounts\/(\d+)(?:\/(default))?$/);
  if (bankAccMatch && bankAccMatch[2] === 'default' && method === 'POST') {
    const id = Number(bankAccMatch[1]);
    const exists = await env.DB.prepare('SELECT id FROM bank_accounts WHERE id = ?').bind(id).first<{ id: number }>();
    if (!exists) return json({ error: 'Không tìm thấy tài khoản ngân hàng' }, 404);
    await env.DB.batch([
      env.DB.prepare('UPDATE bank_accounts SET is_default = 0'),
      env.DB.prepare('UPDATE bank_accounts SET is_default = 1 WHERE id = ?').bind(id),
    ]);
    return json({ data: await listBankAccounts(env.DB) });
  }
  if (method === 'DELETE' && bankAccMatch && !bankAccMatch[2]) {
    await env.DB.prepare('DELETE FROM bank_accounts WHERE id = ?').bind(Number(bankAccMatch[1])).run();
    return json({ ok: true });
  }

  // Payment Links & Order Reconciliation
  if (path === '/api/payment-links') {
    if (method === 'GET') {
      const status = url.searchParams.get('status') || undefined;
      const limit = Number(url.searchParams.get('limit') || 60);
      return json({ data: await listPaymentLinks(env.DB, { status, limit }) });
    }
    if (method === 'POST') {
      const body = await readJsonBody<{
        title?: string;
        order_code?: string;
        customer_name?: string;
        expected_amount?: number;
        bank_code?: string;
        account_number?: string;
        account_holder?: string;
        expires_in_minutes?: number | null;
      }>(request);
      try {
        const created = await createPaymentLink(env.DB, {
          title: String(body.title || ''),
          order_code: body.order_code,
          customer_name: body.customer_name,
          expected_amount: body.expected_amount,
          bank_code: String(body.bank_code || ''),
          account_number: String(body.account_number || ''),
          account_holder: String(body.account_holder || ''),
          expires_in_minutes: body.expires_in_minutes,
        });
        return json({ data: created }, 201);
      } catch (err) {
        return json(
          { error: err instanceof Error ? err.message : 'Không thể tạo link thanh toán' },
          400,
        );
      }
    }
  }

  const payLinkMatch = path.match(/^\/api\/payment-links\/(\d+)(?:\/(cancel))?$/);
  if (payLinkMatch) {
    const linkId = Number(payLinkMatch[1]);
    const action = payLinkMatch[2];
    if (method === 'POST' && action === 'cancel') {
      const updated = await cancelPaymentLink(env.DB, linkId);
      if (!updated) return json({ error: 'Không tìm thấy link thanh toán' }, 404);
      return json({ data: updated });
    }
    if (method === 'DELETE' && !action) {
      await env.DB.prepare('DELETE FROM payment_links WHERE id = ?').bind(linkId).run();
      return json({ ok: true });
    }
  }

  // Settings
  if (path === '/api/settings') {
    if (method === 'GET') {
      return json({ data: await getSettings(env.DB, env) });
    }
    if (method === 'PUT') {
      const body = await readJsonBody<Record<string, unknown>>(request);
      try {
        const updated = await updateSettings(env.DB, body, env);
        if (
          body.staff_viewer_enabled === false ||
          body.staff_viewer_token !== undefined ||
          body.staff_allowed_banks !== undefined
        ) {
          await revokeStaffRealtimeSockets(env);
        }
        return json({ data: updated });
      } catch (err) {
        return json({ error: err instanceof Error ? err.message : 'Cập nhật cài đặt không hợp lệ' }, 400);
      }
    }
  }

  if (method === 'POST' && path === '/api/settings/rotate-keys') {
    const body = await readJsonBody<{ target?: 'api_key' | 'hmac' | 'both' | 'staff_token' | 'mcp_key' }>(request);
    const target = body.target || 'both';
    const patch: Record<string, string> = {};
    if (target === 'api_key' || target === 'both') patch.ingest_api_key = generateRandomSecret('pp_live_', 16);
    if (target === 'hmac' || target === 'both') patch.ingest_hmac_secret = generateRandomSecret('whsec_', 16);
    if (target === 'staff_token') patch.staff_viewer_token = generateRandomSecret('stf_', 16);
    if (target === 'mcp_key') patch.mcp_api_key = generateRandomSecret('mcp_live_', 16);
    const updated = await updateSettings(env.DB, patch, env);
    if (target === 'staff_token') {
      await revokeStaffRealtimeSockets(env);
    }
    return json({ data: updated });
  }

  if (method === 'POST' && path === '/api/settings/test-telegram') {
    const settings = await getSettings(env.DB, env);
    const sampleTx = {
      id: 999999,
      order_id: `${settings.order_prefixes[0] || 'DH'}8888`,
      reference_code: 'FT260000111222',
      amount: 150000,
      bank_code: 'ACB',
      bank_name: 'ACB',
      account_number: '1234567890',
      sender_name: 'TEST PAY PERSONAL',
      transaction_type: 'credit' as const,
      transaction_date: new Date().toISOString(),
      description: `${settings.order_prefixes[0] || 'DH'}8888 kiem tra ket noi Telegram`,
      balance_after: 5000000,
      source: 'webhook',
      webhook_status: 'success',
      raw_data: null,
      created_at: new Date().toISOString(),
    };
    const res = await sendTelegramTransactionAlert(settings, sampleTx);
    return json({ data: res }, res.ok ? 200 : 400);
  }

  // Product / Service Catalog API (SSRF-protected remote sync + JSON mapping + saved preset menu)
  if (method === 'GET' && path === '/api/catalog/items') {
    const settings = await getSettings(env.DB, env);
    return json({ data: await loadMergedCatalog(settings, allowLocal) });
  }

  if (method === 'POST' && path === '/api/catalog/test') {
    const body = await readJsonBody<{
      url?: string;
      api_key?: string;
      mapping?: Partial<CatalogFieldMapping>;
      raw_json?: string;
    }>(request, 256 * 1024);
    try {
      let rawPayload: unknown;
      if (typeof body.raw_json === 'string' && body.raw_json.trim()) {
        try {
          rawPayload = JSON.parse(body.raw_json);
        } catch {
          return json({ error: 'Nội dung JSON dán vào chưa đúng định dạng JSON hợp lệ' }, 400);
        }
      } else {
        const cleanUrl = String(body.url || '').trim();
        let apiKey = typeof body.api_key === 'string' ? body.api_key : '';
        if (body.api_key === undefined && cleanUrl) {
          const settings = await getSettings(env.DB, env);
          if (cleanUrl === settings.catalog_api_url) {
            apiKey = settings.catalog_api_key;
          }
        }
        rawPayload = await fetchRemoteCatalogPayload(cleanUrl, apiKey, allowLocal);
      }
      const report = inspectCatalogPayload(rawPayload, body.mapping);
      return json({ data: report });
    } catch (err) {
      return json(
        { error: err instanceof Error ? err.message : 'Không kết nối được API danh sách sản phẩm' },
        400,
      );
    }
  }

  if (method === 'POST' && path === '/api/settings/fetch-logo') {
    const body = await readJsonBody<{ url?: string }>(request, 8 * 1024);
    const cleanUrl = String(body.url || '').trim();
    if (!cleanUrl) {
      return json({ error: 'Vui lòng nhập đường dẫn ảnh logo (https://...)' }, 400);
    }
    try {
      assertAllowedWebhookUrl(cleanUrl, allowLocal);
      const res = await fetch(cleanUrl, {
        method: 'GET',
        headers: {
          Accept: 'image/png,image/jpeg,image/webp,image/*',
          'User-Agent': 'PayPersonal-LogoFetcher/1.0',
        },
        redirect: 'manual',
        signal: AbortSignal.timeout(8000),
      });
      if (res.status >= 300 && res.status < 400) {
        return json({ error: 'Không hỗ trợ chuyển hướng (redirect) khi tải logo' }, 400);
      }
      if (!res.ok) {
        return json({ error: `Không tải được ảnh (mã lỗi ${res.status})` }, 400);
      }
      const rawMime = (res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
      const mime = rawMime === 'image/jpg' ? 'image/jpeg' : rawMime;
      if (mime !== 'image/png' && mime !== 'image/jpeg' && mime !== 'image/webp' && mime !== 'image/gif') {
        return json({ error: 'Chỉ hỗ trợ ảnh PNG, JPG, WebP hoặc GIF trực tiếp' }, 400);
      }
      const bytes = await readResponseBytesBounded(
        res,
        1.5 * 1024 * 1024,
        'Ảnh logo phải nhỏ hơn 1.5 MB',
      );
      if (bytes.byteLength === 0) {
        return json({ error: 'Ảnh logo phải nhỏ hơn 1.5 MB' }, 400);
      }
      let bin = '';
      for (let i = 0; i < bytes.length; i += 0x8000) {
        bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
      }
      return json({ data: { data_url: `data:${mime};base64,${btoa(bin)}` } });
    } catch (err) {
      return json(
        { error: err instanceof Error ? err.message : 'Không tải được ảnh logo từ đường dẫn này' },
        400,
      );
    }
  }

  if (method === 'POST' && path === '/api/settings/test-ai') {
    const settings = await getSettings(env.DB, env);
    const body = await readJsonBody<{ text?: string; sender?: string; subject?: string }>(request, 32 * 1024);
    const sampleText =
      body.text?.trim() ||
      'MoMo: Bạn vừa nhận được 284.416đ từ PHAM VAN B. Lời nhắn: DH2026 thanh toan hoa don';
    const sampleSender = body.sender?.trim() || 'MoMo';
    const sampleSubject = body.subject?.trim() || '';
    const regexParsed = parseBankNotification({
      sender: sampleSender,
      subject: sampleSubject,
      text: sampleText,
      customPrefixes: settings.order_prefixes,
    });

    if (!env.AI) {
      return json({
        data: {
          ok: false,
          ai_bound: false,
          model: settings.ai_model,
          used_ai: false,
          ai_reason: 'Workers AI binding chưa khả dụng ở môi trường hiện tại',
          parsed: regexParsed,
        },
      });
    }

    const aiRes = await classifyWithWorkersAi({
      ai: env.AI,
      model: settings.ai_model,
      sender: sampleSender,
      subject: sampleSubject,
      text: sampleText,
      customPrefixes: settings.order_prefixes,
      fallback: regexParsed,
    });
    return json({
      data: {
        ok: true,
        ai_bound: true,
        model: settings.ai_model,
        used_ai: aiRes.usedAi,
        ai_reason: aiRes.aiReason,
        parsed: aiRes.result,
      },
    });
  }

  // Admin Parser Sandbox & Simulator
  if (method === 'POST' && path === '/api/sandbox/simulate') {
    const contentType = (request.headers.get('content-type') || '').toLowerCase();
    const commit = url.searchParams.get('commit') === 'true';
    const settings = await getSettings(env.DB, env);

    if (!contentType.includes('application/json')) {
      const rawBuffer = await readBoundedBuffer(request, MAX_EMAIL_BYTES);
      if (commit) {
        const outcome = await ingestRawMimeEmail({ db: env.DB, env, rawBuffer, waitUntil });
        return json({ data: outcome });
      }
      // Dry-run parse .eml
      const PostalMime = (await import('postal-mime')).default;
      const mime = await new PostalMime().parse(rawBuffer);
      const parsed = parseBankEmail({
        from: mime.from?.address || '',
        subject: mime.subject || '',
        text: mime.text || '',
        html: mime.html || '',
        customPrefixes: settings.order_prefixes,
      });
      return json({ data: { status: 'dry_run', parsed } });
    }

    const body = await readJsonBody<{
      mode?: 'email' | 'webhook';
      commit?: boolean;
      from?: string;
      subject?: string;
      text?: string;
      html?: string;
      webhook_payload?: Record<string, unknown>;
    }>(request, MAX_EMAIL_BYTES);
    const shouldCommit = Boolean(body.commit || commit);

    if (body.mode === 'webhook' && body.webhook_payload) {
      if (shouldCommit) {
        const rawStr = JSON.stringify(body.webhook_payload);
        const outcome = await ingestWebhookJson({
          db: env.DB,
          env,
          rawBody: rawStr,
          body: body.webhook_payload,
          waitUntil,
        });
        return json({ data: outcome });
      }
      const wp = body.webhook_payload;
      const freeText = String(wp.message || wp.text || wp.body || wp.content || wp.description || '');
      const isBatchCandidate =
        !wp.transaction && wp.transferAmount === undefined && wp.gateway === undefined && wp.amount === undefined;
      const segments = isBatchCandidate ? splitNotificationBatch(freeText) : [];
      if (segments.length > 1) {
        const titleHint = String(wp.title || wp.subject || '');
        const sender = String(wp.sender || wp.appName || wp.bank || wp.from || titleHint || 'Webhook');
        const batchParsed = segments.map((seg) =>
          parseBankNotification({
            sender,
            subject: titleHint,
            text: seg,
            customPrefixes: settings.order_prefixes,
          }),
        );
        return json({
          data: {
            status: 'dry_run',
            message: `Tách được ${batchParsed.length} thông báo từ chuỗi gộp`,
            parsed: batchParsed[0],
            batch_count: batchParsed.length,
            batch_parsed: batchParsed,
          },
        });
      }
      const { parsed: initialParsed, sender: wpSender, subject: wpSubject } = parseWebhookPayload(
        body.webhook_payload,
        settings.order_prefixes,
      );
      const parsed =
        isBatchCandidate && settings.ai_fallback_enabled && env.AI && shouldInvokeAiFallback(initialParsed, wpSubject || '', freeText)
          ? (
              await classifyWithWorkersAi({
                ai: env.AI,
                model: settings.ai_model,
                sender: wpSender,
                subject: wpSubject || '',
                text: freeText,
                customPrefixes: settings.order_prefixes,
                fallback: initialParsed,
              })
            ).result
          : initialParsed;
      return json({ data: { status: 'dry_run', parsed, batch_count: 1 } });
    }

    if (shouldCommit) {
      const outcome = await ingestJsonEmail({
        db: env.DB,
        env,
        body: {
          from: body.from,
          subject: body.subject,
          text: body.text,
          html: body.html,
        },
        waitUntil,
      });
      return json({ data: outcome });
    }

    const parsed = parseBankEmail({
      from: body.from || '',
      subject: body.subject || '',
      text: body.text || htmlToCleanText(body.html || ''),
      html: body.html || '',
      customPrefixes: settings.order_prefixes,
    });
    return json({ data: { status: 'dry_run', parsed } });
  }

  // Cloudflare Email Routing Auto-Bind for Fixed Domain
  if (method === 'POST' && path === '/api/email-routing/auto-bind') {
    const body = await readJsonBody<{
      domain?: string;
      local_part?: string;
      catch_all?: boolean;
      worker_name?: string;
      api_token?: string;
      backup_forward_to?: string;
    }>(request, 16 * 1024);

    const apiToken = (body.api_token || env.CF_API_TOKEN || '').trim();
    try {
      const bound = await autoBindCloudflareEmailDomain({
        domain: String(body.domain || ''),
        localPart: body.local_part,
        catchAll: Boolean(body.catch_all),
        workerName: body.worker_name?.trim() || env.WORKER_NAME?.trim() || 'pay-personal',
        apiToken,
      });
      const patch: Record<string, unknown> = {
        inbound_email_address: bound.email_address,
      };
      if (body.backup_forward_to !== undefined) {
        patch.email_backup_forward_to = String(body.backup_forward_to).trim();
      }
      const updatedSettings = await updateSettings(env.DB, patch, env);
      return json({
        data: {
          ...bound,
          settings: updatedSettings,
        },
      });
    } catch (err) {
      return json(
        { error: err instanceof Error ? err.message : 'Tự động gắn domain Email Routing thất bại' },
        400,
      );
    }
  }

  return json({ error: 'API endpoint không tồn tại' }, 404);
}

export default {
  async fetch(request: Request, env: Env, ctx?: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === '/mcp' || url.pathname === '/api/mcp') {
      try {
        const isSameOriginAdmin =
          request.method.toUpperCase() === 'POST' ? await isAdminAuthenticated(request, env) : false;
        return await handleMcpRequest(request, env, ctx, isSameOriginAdmin);
      } catch (err) {
        console.error('[pay-personal] Unhandled MCP error:', err);
        return json({ jsonrpc: '2.0', id: null, error: { code: -32603, message: 'Internal MCP error' } }, 500);
      }
    }
    if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/userapi/')) {
      try {
        return await handleApiRequest(request, env, ctx);
      } catch (err) {
        if (err instanceof HttpError) {
          return json({ error: err.message }, err.status, err.extraHeaders);
        }
        console.error('[pay-personal] Unhandled API error:', err);
        return json({ error: 'Lỗi máy chủ nội bộ' }, 500);
      }
    }

    if (env.ASSETS) {
      const assetRes = await env.ASSETS.fetch(request);
      return withSecurityHeaders(assetRes);
    }

    return json({
      service: 'pay-personal',
      message: 'Worker đang chạy. Biên dịch giao diện React bằng pnpm build để phục vụ Admin UI.',
    });
  },

  async email(message: ForwardableEmailMessage, env: Env, ctx: ExecutionContext): Promise<void> {
    try {
      const rawBuffer = await new Response(message.raw).arrayBuffer();
      if (rawBuffer.byteLength > MAX_EMAIL_BYTES) {
        console.warn('[pay-personal] Rejected oversized inbound email:', rawBuffer.byteLength);
        return;
      }
      const outcome = await ingestRawMimeEmail({
        db: env.DB,
        env,
        rawBuffer,
        envelopeFrom: message.from,
        envelopeTo: message.to,
        trustedAuthResults: message.headers?.get('authentication-results') || undefined,
        isExternalSmtp: true,
        waitUntil: (p) => ctx?.waitUntil(p),
      });

      if (outcome.status === 'rejected_spoof') {
        message.setReject?.(outcome.message || 'SPF/DKIM/DMARC alignment failed');
        return;
      }

      const settings = await getSettings(env.DB, env);
      const backupTo = settings.email_backup_forward_to?.trim();
      const envelopeToLower = (message.to || '').trim().toLowerCase();
      if (
        backupTo &&
        backupTo.toLowerCase() !== envelopeToLower &&
        typeof message.forward === 'function'
      ) {
        const fwdPromise = Promise.resolve(message.forward(backupTo)).catch((err) => {
          console.warn('[pay-personal] Backup email forward failed:', err);
        });
        if (ctx?.waitUntil) ctx.waitUntil(fwdPromise);
        else await fwdPromise;
      }
    } catch (err) {
      console.error('[pay-personal] Error processing inbound email:', err);
    }
  },

  async scheduled(_controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    const allowLocal = env.ALLOW_LOCAL_WEBHOOKS === 'true';
    ctx.waitUntil(
      Promise.allSettled([
        retryDueDeliveries(env.DB, allowLocal),
        runScheduledFinanceTasks(env.DB, env),
      ]),
    );
  },
} satisfies ExportedHandler<Env>;
