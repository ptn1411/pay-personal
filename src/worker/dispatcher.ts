import type {
  AppSettings,
  TransactionTagRecord,
  TransactionRecord,
  WebhookDeliveryRecord,
  WebhookRule,
} from '../shared/types';
import { formatVND } from '../shared/vietqr';
import { hmacSha256Hex } from './crypto';
import { getWebhookById, listTransactionTags, listWebhooks, mapDeliveryRow } from './db';

const RETRY_DELAYS_SECONDS = [0, 5, 15, 45, 120, 300, 480, 780] as const;
const MAX_ATTEMPTS = 8;
const MAX_RESPONSE_LOG_BYTES = 32 * 1024;
const responseTextDecoder = new TextDecoder();

/** Reads up to `maxBytes` of an upstream HTTP response body without throwing on larger streams. */
async function readResponseTextPrefix(resp: Response, maxBytes = MAX_RESPONSE_LOG_BYTES): Promise<string> {
  try {
    if (!resp.body) {
      const buf = new Uint8Array(await resp.arrayBuffer());
      return responseTextDecoder.decode(buf.byteLength > maxBytes ? buf.subarray(0, maxBytes) : buf);
    }
    const reader = resp.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    while (total < maxBytes) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      const remaining = maxBytes - total;
      if (value.byteLength > remaining) {
        chunks.push(value.subarray(0, remaining));
        total += remaining;
        try {
          await reader.cancel();
        } catch {
          // ignore cancel errors
        }
        break;
      }
      chunks.push(value);
      total += value.byteLength;
    }
    if (chunks.length === 0) return '';
    if (chunks.length === 1) return responseTextDecoder.decode(chunks[0]);
    const out = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      out.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return responseTextDecoder.decode(out);
  } catch {
    return '';
  }
}

export interface SepayWebhookPayload {
  id: number;
  gateway: string;
  transactionDate: string;
  accountNumber: string;
  subAccount: string;
  code: string | null;
  content: string;
  transferType: 'in' | 'out';
  description: string;
  transferAmount: number;
  accumulated: number;
  referenceCode: string;
}

export function formatVietnamSqlDateTime(isoOrDate: string | Date): string {
  const date = isoOrDate instanceof Date ? isoOrDate : new Date(isoOrDate);
  const safeDate = Number.isNaN(date.getTime()) ? new Date() : date;
  const vn = new Date(safeDate.getTime() + 7 * 3600 * 1000);
  const yyyy = vn.getUTCFullYear();
  const mm = String(vn.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(vn.getUTCDate()).padStart(2, '0');
  const hh = String(vn.getUTCHours()).padStart(2, '0');
  const mi = String(vn.getUTCMinutes()).padStart(2, '0');
  const ss = String(vn.getUTCSeconds()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd} ${hh}:${mi}:${ss}`;
}

function isPrivateOrReservedIpv4(ip: string): boolean {
  const m = ip.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!m) return false;
  const [a, b, c, d] = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])];
  if (a > 255 || b > 255 || c > 255 || d > 255) return true;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true; // RFC 6890 / TEST-NET-1
  if (a === 100 && b >= 64 && b <= 127) return true; // RFC 6598 CGNAT / Tailscale
  if (a === 198 && (b === 18 || b === 19)) return true; // RFC 2544 benchmark
  if (a >= 224) return true; // Multicast & reserved
  return false;
}

function extractMappedIpv4FromIpv6(host: string): string | null {
  const dotted = host.match(/^(?:::ffff:(?:0:)?|::|64:ff9b::)(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/i);
  if (dotted) return dotted[1];
  const hex =
    host.match(/^(?:0*:){5}ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i) ||
    host.match(/^(?:::ffff:(?:0:)?|::|64:ff9b::)([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i) ||
    host.match(/^2002:([0-9a-f]{1,4}):([0-9a-f]{1,4})(?::|$)/i);
  if (hex) {
    const hi = Number.parseInt(hex[1], 16);
    const lo = Number.parseInt(hex[2], 16);
    return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
  }
  return null;
}

export function normalizeWebhookMethod(raw?: string): 'POST' | 'PUT' | 'PATCH' {
  const m = String(raw || 'POST').trim().toUpperCase();
  if (m === 'POST' || m === 'PUT' || m === 'PATCH') return m;
  throw new Error('Phương thức HTTP chỉ hỗ trợ POST, PUT hoặc PATCH');
}

export function assertAllowedWebhookUrl(rawUrl: string, allowLocal = false): URL {
  let url: URL;
  try {
    url = new URL(String(rawUrl || '').trim());
  } catch {
    throw new Error('Webhook URL không hợp lệ');
  }
  if (url.username || url.password) {
    throw new Error('Webhook URL không được chứa thông tin xác thực');
  }
  if (!allowLocal && url.protocol !== 'https:') {
    throw new Error('Webhook URL bắt buộc sử dụng HTTPS');
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new Error('Giao thức URL không được hỗ trợ');
  }

  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (!host) {
    throw new Error('Webhook URL thiếu tên miền');
  }

  if (!allowLocal) {
    const mappedV4 = extractMappedIpv4FromIpv6(host);
    const isPrivateOrLocal =
      host === 'localhost' ||
      host.endsWith('.localhost') ||
      host.endsWith('.local') ||
      host.endsWith('.internal') ||
      host === 'metadata.google.internal' ||
      host === '::' ||
      host === '::1' ||
      /^(?:0+:){7}0*1?$/.test(host) ||
      isPrivateOrReservedIpv4(host) ||
      (mappedV4 !== null && isPrivateOrReservedIpv4(mappedV4)) ||
      /^(?:fc|fd)[0-9a-f]{0,2}:/i.test(host) ||
      /^fe[89ab][0-9a-f]:/i.test(host) ||
      /^ff[0-9a-f]{2}:/i.test(host) ||
      /^64:ff9b:/i.test(host) ||
      /^2001:db8:/i.test(host) ||
      /^2001:0?:/i.test(host) ||
      /^100::/i.test(host);
    if (isPrivateOrLocal) {
      throw new Error('Webhook target nội bộ bị chặn (bật ALLOW_LOCAL_WEBHOOKS khi test local)');
    }
  }
  return url;
}

export function buildSepayPayload(tx: TransactionRecord, matchedCode?: string | null): SepayWebhookPayload {
  const desc = tx.description || '';
  const code = matchedCode?.trim() || tx.order_id?.trim() || null;
  const ref = tx.reference_code?.trim() || tx.order_id?.trim() || `FT${tx.id}`;
  return {
    id: tx.id,
    gateway: tx.bank_name || tx.bank_code || 'Unknown',
    transactionDate: formatVietnamSqlDateTime(tx.transaction_date),
    accountNumber: tx.account_number || '',
    subAccount: '',
    code,
    content: desc,
    transferType: tx.transaction_type === 'debit' ? 'out' : 'in',
    description: desc,
    transferAmount: Math.round(Number(tx.amount)),
    accumulated: tx.balance_after ? Math.round(Number(tx.balance_after)) : 0,
    referenceCode: ref,
  };
}

export function buildWebhookPayload(
  rule: WebhookRule,
  tx: TransactionRecord,
  matchedCode?: string | null,
): string {
  if (rule.payload_format === 'sepay') {
    return JSON.stringify(buildSepayPayload(tx, matchedCode));
  }

  const code = matchedCode?.trim() || tx.order_id || null;
  if (rule.payload_format === 'custom' && rule.custom_template?.trim()) {
    const vars: Record<string, string | number> = {
      id: tx.id,
      order_id: code || '',
      amount: Math.round(Number(tx.amount)),
      bank_code: tx.bank_code,
      bank_name: tx.bank_name,
      account_number: tx.account_number || '',
      sender_name: tx.sender_name || '',
      transaction_type: tx.transaction_type,
      transfer_type: tx.transaction_type === 'debit' ? 'out' : 'in',
      transaction_date: tx.transaction_date,
      description: tx.description || '',
      reference_code: tx.reference_code || `FT${tx.id}`,
    };

    const escapeJsonInner = (val: string) => JSON.stringify(val).slice(1, -1);
    return rule.custom_template.replace(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g, (_, key: string) => {
      const v = vars[key];
      if (v === undefined) return '';
      return typeof v === 'number' ? String(v) : escapeJsonInner(String(v));
    });
  }

  return JSON.stringify({
    id: tx.id,
    order_id: code,
    reference_code: tx.reference_code,
    amount: Math.round(Number(tx.amount)),
    bank_code: tx.bank_code,
    bank_name: tx.bank_name,
    account_number: tx.account_number,
    sender_name: tx.sender_name,
    transaction_type: tx.transaction_type,
    transaction_date: tx.transaction_date,
    description: tx.description,
    balance_after: tx.balance_after,
  });
}

export function matchWebhookRule(
  rule: WebhookRule,
  tx: TransactionRecord,
): { matches: boolean; matchedCode: string | null } {
  if (!rule.is_active) return { matches: false, matchedCode: null };

  if (rule.filter_type === 'credit' && tx.transaction_type !== 'credit') {
    return { matches: false, matchedCode: null };
  }
  if (rule.filter_type === 'debit' && tx.transaction_type !== 'debit') {
    return { matches: false, matchedCode: null };
  }

  if (rule.min_amount > 0 && tx.amount < rule.min_amount) {
    return { matches: false, matchedCode: null };
  }

  if (rule.filter_account?.trim()) {
    const targetAcc = rule.filter_account.trim();
    const txAcc = (tx.account_number || '').trim();
    const maskedParts = txAcc.match(/^(\d*)[xX*]+(\d{2,})$/);
    const matchedAcc =
      Boolean(txAcc) &&
      (txAcc.includes(targetAcc) ||
        (maskedParts ? (!maskedParts[1] || targetAcc.startsWith(maskedParts[1])) && targetAcc.endsWith(maskedParts[2]) : false));
    if (!matchedAcc) {
      return { matches: false, matchedCode: null };
    }
  }

  if (rule.filter_banks.length > 0) {
    const allowed = rule.filter_banks.map((b) => b.trim().toUpperCase());
    const txCode = tx.bank_code.toUpperCase();
    const txName = tx.bank_name.toUpperCase();
    const hit = allowed.some((b) => b === txCode || txName.includes(b));
    if (!hit) return { matches: false, matchedCode: null };
  }

  let matchedCode: string | null = tx.order_id;
  if (rule.code_prefixes.length > 0) {
    matchedCode = null;
    const orderUpper = (tx.order_id || '').toUpperCase();
    const prefixHit = rule.code_prefixes.find((p) => orderUpper.startsWith(p.toUpperCase()));
    if (prefixHit && tx.order_id) {
      matchedCode = tx.order_id;
    } else if (tx.description) {
      for (const p of rule.code_prefixes) {
        const escaped = p.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        if (!escaped) continue;
        const re = new RegExp(`\\b(${escaped}[-_\\s]?[A-Za-z0-9_-]{2,36})\\b`, 'i');
        const m = tx.description.match(re);
        if (m) {
          matchedCode = m[1].replace(/\s+/g, '').toUpperCase();
          break;
        }
      }
    }
    if (!matchedCode) return { matches: false, matchedCode: null };
  }

  if (rule.only_with_code && !matchedCode) {
    return { matches: false, matchedCode: null };
  }

  return { matches: true, matchedCode };
}

const HEADER_TOKEN_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]{1,80}$/;
const FORBIDDEN_EXTRA_HEADERS = new Set([
  'host',
  'content-length',
  'transfer-encoding',
  'connection',
  'keep-alive',
  'upgrade',
]);
const SENSITIVE_LOG_HEADERS = new Set([
  'authorization',
  'proxy-authorization',
  'x-api-key',
  'api-key',
  'cookie',
  'set-cookie',
  'x-webhook-secret',
]);

export function redactHeadersForLog(headers: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    if (SENSITIVE_LOG_HEADERS.has(k.toLowerCase())) {
      const m = v.match(/^(Bearer|Apikey)\s+(.+)$/i);
      const rawSecret = m ? m[2] : v;
      const tail = rawSecret.length >= 8 ? rawSecret.slice(-4) : '';
      out[k] = m ? `${m[1]} ****${tail}` : `****${tail}`;
    } else {
      out[k] = v;
    }
  }
  return out;
}

function parseExtraHeaders(raw: string | null): Record<string, string> {
  if (!raw) return {};
  try {
    const obj = JSON.parse(raw) as unknown;
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return {};
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
      const name = k.trim();
      if (!name || !HEADER_TOKEN_RE.test(name)) continue;
      if (FORBIDDEN_EXTRA_HEADERS.has(name.toLowerCase())) continue;
      if (typeof v === 'string' || typeof v === 'number') {
        const strVal = String(v).replace(/[\r\n\0]+/g, ' ').trim();
        out[name] = strVal;
      }
    }
    return out;
  } catch {
    return {};
  }
}

async function buildSignedHeaders(
  rule: WebhookRule,
  serializedBody: string,
  deliveryMeta?: { id: number; attempt: number },
): Promise<Record<string, string>> {
  const map = new Map<string, [string, string]>();
  const setHeader = (name: string, val: string) => {
    map.set(name.toLowerCase(), [name, val]);
  };

  setHeader('Content-Type', 'application/json');
  setHeader('User-Agent', 'PayPersonal-Worker/1.0 (SePay-Compatible)');
  for (const [k, v] of Object.entries(parseExtraHeaders(rule.extra_headers))) {
    setHeader(k, v);
  }

  if (deliveryMeta) {
    setHeader('X-Delivery-Id', String(deliveryMeta.id));
    setHeader('X-Delivery-Attempt', String(deliveryMeta.attempt));
  }

  if (rule.auth_type === 'hmac' && rule.secret_key?.trim()) {
    const secret = rule.secret_key.trim();
    const ts = String(Math.floor(Date.now() / 1000));
    const [sepaySig, rawSig] = await Promise.all([
      hmacSha256Hex(secret, `${ts}.${serializedBody}`),
      hmacSha256Hex(secret, serializedBody),
    ]);
    setHeader('X-SePay-Signature', `sha256=${sepaySig}`);
    setHeader('X-SePay-Timestamp', ts);
    setHeader('X-Signature', `sha256=${rawSig}`);
  } else if (rule.auth_type === 'api_key' && rule.api_key?.trim()) {
    setHeader('Authorization', `Apikey ${rule.api_key.trim()}`);
  } else if (rule.auth_type === 'bearer' && rule.api_key?.trim()) {
    setHeader('Authorization', `Bearer ${rule.api_key.trim()}`);
  }

  const headers: Record<string, string> = {};
  for (const [origName, val] of map.values()) {
    headers[origName] = val;
  }
  return headers;
}

export async function recomputeTransactionWebhookStatus(
  db: D1Database,
  transactionId: number,
): Promise<string> {
  const { results } = await db
    .prepare(
      "SELECT status FROM webhook_deliveries WHERE transaction_id = ? AND (error_code IS NULL OR error_code != 'SUPERSEDED')",
    )
    .bind(transactionId)
    .all<{ status: string }>();

  let nextStatus = 'no_endpoint';
  if (results.length > 0) {
    const okCount = results.filter((r) => r.status === 'success').length;
    const allTerminal = results.every((r) => r.status === 'success' || r.status === 'dead' || r.status === 'failed');
    if (okCount === results.length) nextStatus = 'success';
    else if (allTerminal) nextStatus = okCount > 0 ? 'partial' : 'failed';
    else nextStatus = 'pending';
  }

  await db
    .prepare('UPDATE transactions SET webhook_status = ? WHERE id = ?')
    .bind(nextStatus, transactionId)
    .run();
  return nextStatus;
}

async function fetchWebhookWithSafeAppsScriptRedirect(
  targetUrl: URL,
  init: RequestInit,
  allowLocal: boolean,
): Promise<Response> {
  const resp = await fetch(targetUrl.toString(), {
    ...init,
    redirect: 'manual',
    signal: AbortSignal.timeout(8000),
  });

  if (resp.status >= 300 && resp.status < 400 && targetUrl.hostname.toLowerCase() === 'script.google.com') {
    const location = resp.headers.get('location');
    if (location) {
      const nextUrl = assertAllowedWebhookUrl(location, allowLocal);
      const nextHost = nextUrl.hostname.toLowerCase();
      if (nextHost === 'script.googleusercontent.com' || nextHost.endsWith('.googleusercontent.com')) {
        await resp.body?.cancel().catch(() => {});
        return fetch(nextUrl.toString(), {
          method: 'GET',
          redirect: 'manual',
          signal: AbortSignal.timeout(8000),
        });
      }
    }
  }

  return resp;
}

export async function executeDeliveryById(
  db: D1Database,
  deliveryId: number,
  allowLocal = false,
): Promise<WebhookDeliveryRecord | null> {
  const rawRow = await db
    .prepare('SELECT * FROM webhook_deliveries WHERE id = ?')
    .bind(deliveryId)
    .first<Record<string, unknown>>();
  if (!rawRow) return null;

  const delivery = mapDeliveryRow(rawRow);
  const rule = await getWebhookById(db, delivery.webhook_id);
  const attempt = delivery.attempt_number + 1;
  const started = Date.now();

  let responseCode: number | null = null;
  let responseBody = '';
  let errorCode: string | null = null;
  let errorMessage: string | null = null;
  let succeeded = false;
  let headersSent: Record<string, string> = {};

  try {
    const targetUrl = assertAllowedWebhookUrl(delivery.url, allowLocal);
    if (rule) {
      headersSent = await buildSignedHeaders(rule, delivery.payload_json, {
        id: delivery.id,
        attempt,
      });
    } else {
      headersSent = { 'Content-Type': 'application/json' };
    }

    const resp = await fetchWebhookWithSafeAppsScriptRedirect(
      targetUrl,
      {
        method: rule?.http_method || 'POST',
        headers: headersSent,
        body: delivery.payload_json,
      },
      allowLocal,
    );

    responseCode = resp.status;
    responseBody = (await readResponseTextPrefix(resp)).slice(0, 1000);

    if (resp.status >= 300 && resp.status < 400) {
      errorCode = 'REDIRECT_BLOCKED';
      errorMessage = `HTTP ${resp.status} redirect không được phép`;
    } else if (rule?.payload_format === 'sepay' && rule.require_sepay_ack) {
      let ackOk = false;
      try {
        const parsed = JSON.parse(responseBody) as { success?: boolean };
        ackOk = parsed?.success === true;
      } catch {
        ackOk = false;
      }
      succeeded = (resp.status === 200 || resp.status === 201) && ackOk;
      if (!succeeded) {
        errorCode = resp.status >= 200 && resp.status < 300 ? 'INVALID_SEPAY_ACK' : `HTTP_${resp.status}`;
        errorMessage =
          errorCode === 'INVALID_SEPAY_ACK'
            ? 'Phản hồi thiếu {"success": true}'
            : `HTTP ${resp.status}`;
      }
    } else {
      succeeded = resp.status >= 200 && resp.status < 300;
      if (!succeeded) {
        errorCode = `HTTP_${resp.status}`;
        errorMessage = `HTTP ${resp.status}`;
      }
    }
  } catch (err) {
    errorMessage = (err instanceof Error ? err.message : String(err)).slice(0, 300);
    errorCode = /timeout|abort/i.test(errorMessage) ? 'TIMEOUT' : 'NETWORK_ERROR';
  }

  const durationMs = Date.now() - started;
  const nowIso = new Date().toISOString();
  const isTerminal = attempt >= MAX_ATTEMPTS;
  const status: WebhookDeliveryRecord['status'] = succeeded
    ? 'success'
    : isTerminal
      ? 'dead'
      : 'pending';
  const delaySec = RETRY_DELAYS_SECONDS[Math.min(attempt, RETRY_DELAYS_SECONDS.length - 1)];
  const nextAttemptIso =
    succeeded || isTerminal
      ? nowIso
      : new Date(Date.now() + delaySec * 1000).toISOString();

  await db
    .prepare(
      `UPDATE webhook_deliveries SET
        status = ?, response_code = ?, response_body = ?, response_time_ms = ?,
        error_code = ?, error_message = ?, request_headers_json = ?,
        attempt_number = ?, last_attempt_at = ?, next_attempt_at = ?
       WHERE id = ?`,
    )
    .bind(
      status,
      responseCode,
      responseBody || null,
      durationMs,
      errorCode,
      errorMessage,
      JSON.stringify(redactHeadersForLog(headersSent)),
      attempt,
      nowIso,
      nextAttemptIso,
      deliveryId,
    )
    .run();

  if (delivery.transaction_id) {
    await recomputeTransactionWebhookStatus(db, delivery.transaction_id);
  }

  const updated = await db
    .prepare('SELECT * FROM webhook_deliveries WHERE id = ?')
    .bind(deliveryId)
    .first<Record<string, unknown>>();
  return updated ? mapDeliveryRow(updated) : null;
}

export interface TelegramAlertDispatchResult {
  ok: boolean;
  skipped?: boolean;
  description?: string;
}

export async function dispatchTelegramAlertForTransaction(
  db: D1Database,
  tx: TransactionRecord,
  settings: AppSettings,
): Promise<TelegramAlertDispatchResult> {
  if (!settings.telegram_enabled) {
    return { ok: true, skipped: true, description: 'Thông báo Telegram đang tắt' };
  }
  const targetChatIds = resolveTelegramTargetChatIds(settings, tx);
  if (!settings.telegram_bot_token?.trim() || targetChatIds.length === 0) {
    return { ok: false, skipped: true, description: 'Thiếu Bot Token hoặc Chat ID Telegram' };
  }
  try {
    const tags = await listTransactionTags(db).catch(() => [] as TransactionTagRecord[]);
    const res = await sendTelegramTransactionAlert(settings, tx, tags);
    if (!res.ok) {
      console.error('[pay-personal] Telegram alert failed:', res.description || 'Unknown error');
    }
    return res;
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[pay-personal] Telegram alert error:', err);
    return { ok: false, description: msg };
  }
}

export async function dispatchWebhooksForTransaction(
  db: D1Database,
  tx: TransactionRecord,
  settings: AppSettings,
  allowLocal = false,
  options?: { skipTelegram?: boolean },
): Promise<number[]> {
  const telegramPromise = options?.skipTelegram
    ? Promise.resolve<TelegramAlertDispatchResult>({ ok: true, skipped: true })
    : dispatchTelegramAlertForTransaction(db, tx, settings);

  const webhookWork = (async (): Promise<number[]> => {
    const rules = await listWebhooks(db, true);
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const leaseIso = new Date(nowMs + 30_000).toISOString();
    const insertStmts: D1PreparedStatement[] = [];
    for (const rule of rules) {
      const { matches, matchedCode } = matchWebhookRule(rule, tx);
      if (!matches) continue;
      const payloadJson = buildWebhookPayload(rule, tx, matchedCode);
      insertStmts.push(
        db
          .prepare(
            `INSERT INTO webhook_deliveries (
              transaction_id, webhook_id, webhook_name, url, payload_json,
              status, attempt_number, next_attempt_at, created_at
            ) VALUES (?, ?, ?, ?, ?, 'pending', 0, ?, ?)`,
          )
          .bind(tx.id, rule.id, rule.name, rule.url, payloadJson, leaseIso, nowIso),
      );
    }

    if (insertStmts.length === 0) {
      await db
        .prepare("UPDATE transactions SET webhook_status = 'no_endpoint' WHERE id = ?")
        .bind(tx.id)
        .run();
      return [];
    }

    const runResults = await Promise.all(insertStmts.map((s) => s.run()));
    const createdIds = runResults.map((r) => Number(r.meta.last_row_id)).filter((id) => id > 0);
    if (createdIds.length === 0) {
      await db
        .prepare("UPDATE transactions SET webhook_status = 'no_endpoint' WHERE id = ?")
        .bind(tx.id)
        .run();
      return [];
    }

    await Promise.allSettled(createdIds.map((id) => executeDeliveryById(db, id, allowLocal)));
    await recomputeTransactionWebhookStatus(db, tx.id);
    return createdIds;
  })();

  const [, webhookRes] = await Promise.allSettled([telegramPromise, webhookWork]);
  if (webhookRes.status === 'rejected') throw webhookRes.reason;
  return webhookRes.value;
}

export async function retryTransactionDeliveries(
  db: D1Database,
  tx: TransactionRecord,
  settings: AppSettings,
  allowLocal = false,
): Promise<{ deliveries_retried: number; telegram: TelegramAlertDispatchResult }> {
  const telegramPromise = dispatchTelegramAlertForTransaction(db, tx, settings);
  const existingFailed = (tx.deliveries || []).filter(
    (d) => d.status !== 'success' && d.error_code !== 'SUPERSEDED',
  );
  if (existingFailed.length === 0) {
    const [, createdIds] = await Promise.all([
      telegramPromise,
      dispatchWebhooksForTransaction(db, tx, settings, allowLocal, { skipTelegram: true }),
    ]);
    return { deliveries_retried: createdIds.length, telegram: await telegramPromise };
  }

  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const eligible = existingFailed.filter(
    (d) => !(d.status === 'pending' && d.attempt_number === 0 && d.next_attempt_at > nowIso),
  );
  if (eligible.length === 0) {
    return { deliveries_retried: 0, telegram: await telegramPromise };
  }

  const leaseIso = new Date(nowMs + 30_000).toISOString();
  await Promise.all(
    eligible.map((d) =>
      db
        .prepare("UPDATE webhook_deliveries SET status = 'pending', attempt_number = 0, next_attempt_at = ? WHERE id = ?")
        .bind(leaseIso, d.id)
        .run(),
    ),
  );
  await Promise.allSettled([
    telegramPromise,
    ...eligible.map((d) => executeDeliveryById(db, d.id, allowLocal)),
  ]);
  await recomputeTransactionWebhookStatus(db, tx.id);
  return { deliveries_retried: eligible.length, telegram: await telegramPromise };
}

export async function retryDueDeliveries(
  db: D1Database,
  allowLocal = false,
  onTransactionUpdated?: (txId: number) => Promise<void>,
): Promise<number> {
  const nowIso = new Date().toISOString();
  const { results } = await db
    .prepare(
      "SELECT id, transaction_id FROM webhook_deliveries WHERE status = 'pending' AND next_attempt_at <= ? ORDER BY next_attempt_at ASC LIMIT 15",
    )
    .bind(nowIso)
    .all<{ id: number; transaction_id: number | null }>();

  const updatedTxIds = new Set<number>();
  for (const row of results) {
    const res = await executeDeliveryById(db, Number(row.id), allowLocal);
    const txId = Number(res?.transaction_id ?? row.transaction_id ?? 0);
    if (txId > 0) updatedTxIds.add(txId);
  }
  if (onTransactionUpdated) {
    for (const txId of updatedTxIds) {
      await onTransactionUpdated(txId).catch((err) => {
        console.warn('[pay-personal] onTransactionUpdated callback error:', err instanceof Error ? err.message : err);
      });
    }
  }
  return results.length;
}

export async function sendTestWebhook(
  rule: WebhookRule,
  overrides: Partial<TransactionRecord> = {},
  allowLocal = false,
): Promise<{
  ok: boolean;
  status: number | null;
  response_time_ms: number;
  response_body: string;
  request_headers: Record<string, string>;
  payload: unknown;
  error?: string;
}> {
  const sampleTx: TransactionRecord = {
    id: Math.floor(100000 + Math.random() * 900000),
    order_id: overrides.order_id ?? (rule.code_prefixes[0] ? `${rule.code_prefixes[0]}1024` : 'DH1024'),
    reference_code: overrides.reference_code ?? 'FT2633099887766',
    amount: overrides.amount ?? Math.max(50000, rule.min_amount || 0),
    bank_code: overrides.bank_code ?? (rule.filter_banks[0] || 'ACB'),
    bank_name: overrides.bank_name ?? (rule.filter_banks[0] || 'ACB'),
    account_number: overrides.account_number ?? (rule.filter_account || '1234567890'),
    sender_name: 'NGUYEN VAN TEST',
    transaction_type: overrides.transaction_type ?? (rule.filter_type === 'debit' ? 'debit' : 'credit'),
    transaction_date: new Date().toISOString(),
    description: overrides.description ?? `${rule.code_prefixes[0] || 'DH'}1024 thanh toan don hang test`,
    balance_after: 12500000,
    source: 'webhook',
    webhook_status: 'pending',
    raw_data: null,
    created_at: new Date().toISOString(),
  };

  const payloadStr = buildWebhookPayload(rule, sampleTx, sampleTx.order_id);
  let parsedPayload: unknown = payloadStr;
  try {
    parsedPayload = JSON.parse(payloadStr);
  } catch {
    // raw custom string
  }

  const started = Date.now();
  try {
    const targetUrl = assertAllowedWebhookUrl(rule.url, allowLocal);
    const headers = await buildSignedHeaders(rule, payloadStr, { id: 0, attempt: 1 });
    const resp = await fetchWebhookWithSafeAppsScriptRedirect(
      targetUrl,
      {
        method: rule.http_method || 'POST',
        headers,
        body: payloadStr,
      },
      allowLocal,
    );
    const bodyText = (await readResponseTextPrefix(resp)).slice(0, 1500);
    const ok = resp.status >= 200 && resp.status < 300;
    return {
      ok,
      status: resp.status,
      response_time_ms: Date.now() - started,
      response_body: bodyText,
      request_headers: redactHeadersForLog(headers),
      payload: parsedPayload,
    };
  } catch (err) {
    return {
      ok: false,
      status: null,
      response_time_ms: Date.now() - started,
      response_body: '',
      request_headers: {},
      payload: parsedPayload,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export function parseTelegramChatIds(raw: string | null | undefined): string[] {
  if (!raw) return [];
  return Array.from(
    new Set(
      String(raw)
        .split(/[\s,;]+/)
        .map((s) => s.trim())
        .filter((s) => /^(?:-?\d{4,20}|@[A-Za-z0-9_]{5,64})$/.test(s)),
    ),
  );
}

export async function telegramApiCall<T = unknown>(
  botToken: string,
  method: string,
  payload: Record<string, unknown>,
): Promise<{ ok: boolean; description?: string; result?: T }> {
  const token = botToken.trim();
  if (!token || !/^\d{5,20}:[A-Za-z0-9_-]{20,100}$/.test(token)) {
    return { ok: false, description: 'Telegram Bot Token không đúng định dạng' };
  }
  const resp = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(7000),
  });
  const data = (await resp.json().catch(() => ({}))) as { ok?: boolean; description?: string; result?: T };
  return { ok: Boolean(resp.ok && data.ok !== false), description: data.description, result: data.result };
}

export async function sendTelegramPhoto(
  botToken: string,
  chatId: string,
  pngBytes: Uint8Array,
  caption: string,
  extra?: { reply_markup?: unknown },
): Promise<{ ok: boolean; description?: string; message_id?: number }> {
  const token = botToken.trim();
  const chat = chatId.trim();
  if (!token || !chat) return { ok: false, description: 'Thiếu Bot Token hoặc Chat ID' };
  const form = new FormData();
  form.append('chat_id', chat);
  form.append('caption', caption.slice(0, 1024));
  form.append('parse_mode', 'HTML');
  if (extra?.reply_markup) {
    form.append('reply_markup', JSON.stringify(extra.reply_markup));
  }
  const ab = pngBytes.buffer.slice(pngBytes.byteOffset, pngBytes.byteOffset + pngBytes.byteLength) as ArrayBuffer;
  form.append('photo', new Blob([ab], { type: 'image/png' }), 'vietqr.png');
  const resp = await fetch(`https://api.telegram.org/bot${token}/sendPhoto`, {
    method: 'POST',
    body: form,
    signal: AbortSignal.timeout(10000),
  });
  const data = (await resp.json().catch(() => ({}))) as {
    ok?: boolean;
    description?: string;
    result?: { message_id?: number };
  };
  return {
    ok: Boolean(resp.ok && data.ok !== false),
    description: data.description,
    message_id: data.result?.message_id,
  };
}

export async function sendTelegramDocument(
  botToken: string,
  chatId: string,
  filename: string,
  content: string,
  mimeType = 'text/csv; charset=utf-8',
  caption?: string,
): Promise<{ ok: boolean; description?: string }> {
  const token = botToken.trim();
  const chat = chatId.trim();
  if (!token || !chat) return { ok: false, description: 'Thiếu Bot Token hoặc Chat ID' };
  const form = new FormData();
  form.append('chat_id', chat);
  if (caption) {
    form.append('caption', caption.slice(0, 1024));
    form.append('parse_mode', 'HTML');
  }
  form.append('document', new Blob([content], { type: mimeType }), filename);
  const resp = await fetch(`https://api.telegram.org/bot${token}/sendDocument`, {
    method: 'POST',
    body: form,
    signal: AbortSignal.timeout(10000),
  });
  const data = (await resp.json().catch(() => ({}))) as { ok?: boolean; description?: string };
  return { ok: Boolean(resp.ok && data.ok !== false), description: data.description };
}

export async function sendTelegramMessage(
  botToken: string,
  chatId: string,
  htmlText: string,
  extra?: { reply_markup?: unknown },
): Promise<{ ok: boolean; description?: string; message_id?: number }> {
  const token = botToken.trim();
  const chat = chatId.trim();
  if (!token || !chat) return { ok: false, description: 'Thiếu Bot Token hoặc Chat ID' };
  if (!/^\d{5,20}:[A-Za-z0-9_-]{20,100}$/.test(token)) {
    return { ok: false, description: 'Telegram Bot Token không đúng định dạng' };
  }
  const res = await telegramApiCall<{ message_id?: number }>(token, 'sendMessage', {
    chat_id: chat,
    text: htmlText,
    parse_mode: 'HTML',
    disable_web_page_preview: true,
    ...(extra?.reply_markup ? { reply_markup: extra.reply_markup } : {}),
  });
  return { ok: res.ok, description: res.description, message_id: res.result?.message_id };
}

export function formatTransactionAlertHtml(tx: TransactionRecord): string {
  const sign = tx.transaction_type === 'debit' ? '🔻 -' : '💰 +';
  const tagLabels =
    tx.tags && tx.tags.length > 0
      ? `🏷️ Thẻ: ${tx.tags.map((t) => `#${escapeHtml(t.name)}`).join(' ')}`
      : null;
  const lines = [
    `<b>${sign}${formatVND(tx.amount)}</b> — <b>${escapeHtml(tx.bank_name || tx.bank_code || 'Ngân hàng')}</b> (<code>#${tx.id}</code>)`,
    tx.order_id ? `🧾 Mã đơn: <code>${escapeHtml(tx.order_id)}</code>` : null,
    tx.account_number ? `🏦 STK: <code>${escapeHtml(tx.account_number)}</code>` : null,
    tx.sender_name ? `👤 Người gửi: ${escapeHtml(tx.sender_name)}` : null,
    `📝 Nội dung: ${escapeHtml((tx.description || '—').slice(0, 220))}`,
    tagLabels,
    tx.exclude_from_report ? '🙈 Báo cáo: <i>Đã ẩn khỏi báo cáo thu chi</i>' : null,
    `🕒 Thời gian giao dịch: <code>${formatVietnamSqlDateTime(tx.transaction_date)}</code>`,
    `📌 Thời gian lưu sổ: <code>${formatVietnamSqlDateTime(tx.created_at || tx.transaction_date)}</code>`,
  ].filter(Boolean);
  return lines.join('\n');
}

export function buildTransactionInlineKeyboard(
  tx: TransactionRecord,
  allTags: TransactionTagRecord[] = [],
  tagPage = 1,
): { inline_keyboard: Array<Array<{ text: string; callback_data: string }>> } {
  const perPage = 6;
  const totalPages = Math.max(1, Math.ceil(allTags.length / perPage));
  const safePage = Math.min(totalPages, Math.max(1, Math.floor(tagPage) || 1));
  const sliceTags = allTags.slice((safePage - 1) * perPage, safePage * perPage);

  const tagRows: Array<Array<{ text: string; callback_data: string }>> = [];
  for (let i = 0; i < sliceTags.length; i += 3) {
    tagRows.push(
      sliceTags.slice(i, i + 3).map((tg) => {
        const active = Boolean(tx.tags?.some((x) => x.id === tg.id));
        return {
          text: `${active ? '✅ ' : '🏷️ '}${tg.name}`,
          callback_data: `tx:tag:${tx.id}:${tg.id}:${safePage}`,
        };
      }),
    );
  }
  if (totalPages > 1) {
    const navRow: Array<{ text: string; callback_data: string }> = [];
    if (safePage > 1) navRow.push({ text: '⬅️ Thẻ trước', callback_data: `tx:tagpage:${tx.id}:${safePage - 1}` });
    navRow.push({ text: `📑 Thẻ ${safePage}/${totalPages}`, callback_data: 'ui:noop' });
    if (safePage < totalPages) navRow.push({ text: 'Thẻ sau ➡️', callback_data: `tx:tagpage:${tx.id}:${safePage + 1}` });
    tagRows.push(navRow);
  }
  const actionRow1 = [
    { text: '✏️ Sửa nội dung', callback_data: `tx:editprompt:${tx.id}` },
    { text: '➕ Thêm thẻ', callback_data: `tx:addtagprompt:${tx.id}` },
    {
      text: tx.exclude_from_report ? '👁️ Hiện trong BC' : '🙈 Ẩn khỏi BC',
      callback_data: `tx:togglereport:${tx.id}`,
    },
  ];
  const actionRow2 = [
    ...(allTags.length > 0 ? [{ text: '🗑️ Xóa thẻ', callback_data: `tx:deltagmenu:${tx.id}` }] : []),
    { text: '🗑️ Xóa GD', callback_data: `tx:del:${tx.id}` },
    { text: '✖️ Đóng', callback_data: 'tx:hidekbd' },
  ];
  return {
    inline_keyboard: [...tagRows, actionRow1, actionRow2],
  };
}

export function resolveTelegramTargetChatIds(
  settings: AppSettings,
  tx?: Pick<TransactionRecord, 'exclude_from_report'>,
): string[] {
  const mainIds = parseTelegramChatIds(settings.telegram_chat_id);
  const hiddenIds = parseTelegramChatIds(settings.telegram_hidden_chat_id || '');
  const mode = settings.telegram_hidden_mode || 'same';

  if (tx?.exclude_from_report && hiddenIds.length > 0) {
    if (mode === 'only_hidden') {
      return hiddenIds;
    }
    if (mode === 'parallel') {
      const seen = new Set<string>();
      const combined: string[] = [];
      for (const id of [...mainIds, ...hiddenIds]) {
        const key = id.toLowerCase();
        if (!seen.has(key)) {
          seen.add(key);
          combined.push(id);
        }
      }
      return combined;
    }
  }
  return mainIds;
}

export async function sendTelegramTransactionAlert(
  settings: AppSettings,
  tx: TransactionRecord,
  allTags: TransactionTagRecord[] = [],
): Promise<{ ok: boolean; description?: string }> {
  const token = settings.telegram_bot_token.trim();
  const chatIds = resolveTelegramTargetChatIds(settings, tx);
  if (!token || chatIds.length === 0) return { ok: false, description: 'Thiếu Bot Token hoặc Chat ID' };
  if (!/^\d{5,20}:[A-Za-z0-9_-]{20,100}$/.test(token)) {
    return { ok: false, description: 'Telegram Bot Token không đúng định dạng' };
  }

  const bodyText = formatTransactionAlertHtml(tx);
  const replyMarkup = tx.id === 999999 ? undefined : buildTransactionInlineKeyboard(tx, allTags);
  const results = await Promise.all(
    chatIds.map(async (id) => {
      const first = await sendTelegramMessage(
        token,
        id,
        bodyText,
        replyMarkup ? { reply_markup: replyMarkup } : undefined,
      );
      if (!first.ok && replyMarkup) {
        console.warn('[pay-personal] Telegram sendMessage with reply_markup failed, retrying plain:', first.description);
        const plain = await sendTelegramMessage(token, id, bodyText);
        if (plain.ok) return plain;
      }
      return first;
    }),
  );
  const okCount = results.filter((r) => r.ok).length;
  if (okCount > 0) {
    return {
      ok: true,
      description: okCount < chatIds.length ? `Đã gửi ${okCount}/${chatIds.length} người nhận` : undefined,
    };
  }
  return {
    ok: false,
    description: results.map((r) => r.description).filter(Boolean).join('; ') || 'Gửi Telegram thất bại',
  };
}

export function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
