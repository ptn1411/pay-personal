import type { AppSettings, TransactionRecord } from '../shared/types';
import { formatVND } from '../shared/vietqr';
import { ensureSchema } from './db';
import { assertAllowedWebhookUrl } from './dispatcher';

export interface PushSubscriptionInput {
  endpoint?: unknown;
  keys?: {
    p256dh?: unknown;
    auth?: unknown;
  };
}

export interface ValidatedPushSubscription {
  endpoint: string;
  p256dh: string;
  auth: string;
}

export interface PushNotificationPayload {
  title: string;
  body: string;
  tag?: string;
  url?: string;
}

interface StoredPushRow {
  id: number;
  endpoint: string;
  p256dh: string;
  auth: string;
  role: string;
  session_id: string | null;
}

const VAPID_PUBLIC_SETTING_KEY = 'vapid_public_key';
const VAPID_PRIVATE_SETTING_KEY = 'vapid_private_jwk';
const MAX_SUBS_PER_ROLE = 10;
const NEUTRAL_VAPID_SUBJECT = 'mailto:webpush@pay-personal.app';
const VAPID_CACHE_TTL_MS = 60_000;
const MAX_VAPID_CRYPTO_KEYS = 8;
const vapidKeysCache = new WeakMap<object, { expiresAt: number; keys: { publicKey: string; privateJwk: JsonWebKey } }>();
const vapidSigningKeyCache = new Map<string, CryptoKey>();

const ALLOWED_PUSH_EXACT_HOSTS = new Set([
  'fcm.googleapis.com',
  'android.googleapis.com',
  'updates.push.services.mozilla.com',
  'web.push.apple.com',
]);

const ALLOWED_PUSH_HOST_SUFFIXES = [
  '.fcm.googleapis.com',
  '.push.googleapis.com',
  '.push.services.mozilla.com',
  '.push.apple.com',
  '.notify.windows.com',
];

export function isAllowedWebPushHost(hostname: string): boolean {
  const clean = hostname.trim().toLowerCase().replace(/\.$/, '');
  if (!clean) return false;
  if (ALLOWED_PUSH_EXACT_HOSTS.has(clean)) return true;
  return ALLOWED_PUSH_HOST_SUFFIXES.some((suffix) => clean.endsWith(suffix) && clean.length > suffix.length);
}

function base64UrlEncode(bytes: Uint8Array): string {
  let bin = '';
  for (let i = 0; i < bytes.length; i++) {
    bin += String.fromCharCode(bytes[i]);
  }
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function base64UrlDecode(str: string): Uint8Array {
  const clean = str.trim();
  if (!/^[A-Za-z0-9_-]+$/.test(clean)) {
    throw new Error('Dữ liệu khoá base64url không hợp lệ');
  }
  const pad = '='.repeat((4 - (clean.length % 4)) % 4);
  const bin = atob(clean.replace(/-/g, '+').replace(/_/g, '/') + pad);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    out[i] = bin.charCodeAt(i);
  }
  return out;
}

function concatBytes(...parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, part) => sum + part.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

function uint32Be(value: number): Uint8Array {
  const buf = new ArrayBuffer(4);
  new DataView(buf).setUint32(0, value, false);
  return new Uint8Array(buf);
}

export async function getOrCreateVapidKeys(
  db: D1Database,
): Promise<{ publicKey: string; privateJwk: JsonWebKey }> {
  await ensureSchema(db);
  const dbKey = db as unknown as object;
  const now = Date.now();
  const cached = vapidKeysCache.get(dbKey);
  if (cached && cached.expiresAt > now) {
    return cached.keys;
  }

  const [pubRow, privRow] = await db.batch([
    db.prepare('SELECT value FROM settings WHERE key = ?').bind(VAPID_PUBLIC_SETTING_KEY),
    db.prepare('SELECT value FROM settings WHERE key = ?').bind(VAPID_PRIVATE_SETTING_KEY),
  ]);
  const existingPub = (pubRow.results[0] as { value?: string } | undefined)?.value?.trim();
  const existingPriv = (privRow.results[0] as { value?: string } | undefined)?.value?.trim();
  if (existingPub && existingPriv) {
    try {
      const keys = { publicKey: existingPub, privateJwk: JSON.parse(existingPriv) as JsonWebKey };
      vapidKeysCache.set(dbKey, { expiresAt: now + VAPID_CACHE_TTL_MS, keys });
      return keys;
    } catch {
      // regenerate if corrupted
    }
  }

  const keyPair = (await crypto.subtle.generateKey(
    { name: 'ECDSA', namedCurve: 'P-256' },
    true,
    ['sign', 'verify'],
  )) as CryptoKeyPair;
  const rawPub = new Uint8Array((await crypto.subtle.exportKey('raw', keyPair.publicKey)) as ArrayBuffer);
  const jwkPriv = (await crypto.subtle.exportKey('jwk', keyPair.privateKey)) as JsonWebKey;
  const pubB64 = base64UrlEncode(rawPub);
  const privStr = JSON.stringify(jwkPriv);
  const nowIso = new Date().toISOString();

  await db.batch([
    db
      .prepare('INSERT OR IGNORE INTO settings (key, value, updated_at) VALUES (?, ?, ?)')
      .bind(VAPID_PUBLIC_SETTING_KEY, pubB64, nowIso),
    db
      .prepare('INSERT OR IGNORE INTO settings (key, value, updated_at) VALUES (?, ?, ?)')
      .bind(VAPID_PRIVATE_SETTING_KEY, privStr, nowIso),
  ]);

  const [persistedPub, persistedPriv] = await db.batch([
    db.prepare('SELECT value FROM settings WHERE key = ?').bind(VAPID_PUBLIC_SETTING_KEY),
    db.prepare('SELECT value FROM settings WHERE key = ?').bind(VAPID_PRIVATE_SETTING_KEY),
  ]);
  const finalPub = (persistedPub.results[0] as { value?: string } | undefined)?.value?.trim() || pubB64;
  const finalPrivRaw = (persistedPriv.results[0] as { value?: string } | undefined)?.value?.trim() || privStr;
  const result = {
    publicKey: finalPub,
    privateJwk: JSON.parse(finalPrivRaw) as JsonWebKey,
  };
  vapidKeysCache.set(dbKey, { expiresAt: Date.now() + VAPID_CACHE_TTL_MS, keys: result });
  return result;
}

export function validatePushSubscriptionInput(
  input: PushSubscriptionInput,
  allowLocal = false,
): ValidatedPushSubscription {
  const endpointRaw = typeof input.endpoint === 'string' ? input.endpoint.trim() : '';
  if (!endpointRaw || endpointRaw.length > 2048) {
    throw new Error('Endpoint Web Push không hợp lệ');
  }
  const parsedUrl = assertAllowedWebhookUrl(endpointRaw, allowLocal);
  if (!allowLocal && !isAllowedWebPushHost(parsedUrl.hostname)) {
    throw new Error('Máy chủ Web Push không nằm trong danh sách nhà cung cấp trình duyệt hợp lệ');
  }

  const p256dhRaw = typeof input.keys?.p256dh === 'string' ? input.keys.p256dh.trim() : '';
  const authRaw = typeof input.keys?.auth === 'string' ? input.keys.auth.trim() : '';
  if (!p256dhRaw || !authRaw) {
    throw new Error('Thiếu khoá p256dh hoặc auth của Web Push');
  }
  const p256dhBytes = base64UrlDecode(p256dhRaw);
  const authBytes = base64UrlDecode(authRaw);
  if (p256dhBytes.length !== 65 || p256dhBytes[0] !== 0x04) {
    throw new Error('Khoá công khai p256dh không đúng chuẩn P-256 uncompressed (65 bytes)');
  }
  if (authBytes.length !== 16) {
    throw new Error('Khoá auth Web Push phải dài đúng 16 bytes');
  }

  return {
    endpoint: parsedUrl.toString(),
    p256dh: p256dhRaw,
    auth: authRaw,
  };
}

export async function upsertPushSubscription(
  db: D1Database,
  params: {
    subscription: ValidatedPushSubscription;
    role: 'admin' | 'staff';
    sessionId?: string | null;
    userAgent?: string | null;
  },
): Promise<void> {
  await ensureSchema(db);
  const existing = await db
    .prepare('SELECT role FROM push_subscriptions WHERE endpoint = ? LIMIT 1')
    .bind(params.subscription.endpoint)
    .first<{ role: string }>();
  if (existing && existing.role !== params.role) {
    throw new Error('Endpoint Web Push đã gắn với vai trò khác');
  }

  const nowIso = new Date().toISOString();
  await db
    .prepare(
      `INSERT INTO push_subscriptions (
        endpoint, p256dh, auth, role, session_id, user_agent, created_at, last_used_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(endpoint) DO UPDATE SET
        p256dh = excluded.p256dh,
        auth = excluded.auth,
        role = excluded.role,
        session_id = excluded.session_id,
        user_agent = excluded.user_agent,
        last_used_at = excluded.last_used_at`,
    )
    .bind(
      params.subscription.endpoint,
      params.subscription.p256dh,
      params.subscription.auth,
      params.role,
      params.sessionId || null,
      params.userAgent ? params.userAgent.slice(0, 240) : null,
      nowIso,
      nowIso,
    )
    .run();

  await db
    .prepare(
      `DELETE FROM push_subscriptions
       WHERE role = ?
         AND id NOT IN (
           SELECT id FROM push_subscriptions
           WHERE role = ?
           ORDER BY last_used_at DESC, id DESC
           LIMIT ?
         )`,
    )
    .bind(params.role, params.role, MAX_SUBS_PER_ROLE)
    .run();
}

export async function removePushSubscriptionByEndpoint(
  db: D1Database,
  endpoint: string,
  role?: 'admin' | 'staff',
): Promise<boolean> {
  await ensureSchema(db);
  const clean = endpoint.trim();
  if (!clean) return false;
  const res = role
    ? await db.prepare('DELETE FROM push_subscriptions WHERE endpoint = ? AND role = ?').bind(clean, role).run()
    : await db.prepare('DELETE FROM push_subscriptions WHERE endpoint = ?').bind(clean).run();
  return Number(res.meta.changes || 0) > 0;
}

export async function deletePushSubscriptionsForSessions(
  db: D1Database,
  sessionIds: string[],
): Promise<void> {
  await ensureSchema(db);
  const cleanIds = Array.from(new Set(sessionIds.map((s) => s.trim()).filter(Boolean)));
  if (cleanIds.length === 0) return;
  const placeholders = cleanIds.map(() => '?').join(', ');
  await db
    .prepare(`DELETE FROM push_subscriptions WHERE role = 'admin' AND session_id IN (${placeholders})`)
    .bind(...cleanIds)
    .run();
}

export async function deleteAllOtherAdminPushSubscriptions(
  db: D1Database,
  keepSessionId: string | null,
): Promise<void> {
  await ensureSchema(db);
  if (keepSessionId && keepSessionId.trim()) {
    await db
      .prepare("DELETE FROM push_subscriptions WHERE role = 'admin' AND (session_id IS NULL OR session_id != ?)")
      .bind(keepSessionId.trim())
      .run();
    return;
  }
  await db.prepare("DELETE FROM push_subscriptions WHERE role = 'admin'").run();
}

export async function deleteStaffPushSubscriptions(db: D1Database): Promise<void> {
  await ensureSchema(db);
  await db.prepare("DELETE FROM push_subscriptions WHERE role = 'staff'").run();
}

export async function encryptWebPushAes128Gcm(
  plaintext: Uint8Array,
  uaPublicBytes: Uint8Array,
  authSecretBytes: Uint8Array,
): Promise<Uint8Array> {
  const uaPublicKey = await crypto.subtle.importKey(
    'raw',
    uaPublicBytes,
    { name: 'ECDH', namedCurve: 'P-256' },
    false,
    [],
  );
  const asKeyPair = (await crypto.subtle.generateKey(
    { name: 'ECDH', namedCurve: 'P-256' },
    true,
    ['deriveBits'],
  )) as CryptoKeyPair;
  const asPublicBytes = new Uint8Array((await crypto.subtle.exportKey('raw', asKeyPair.publicKey)) as ArrayBuffer);
  const ecdhSecret = new Uint8Array(
    await crypto.subtle.deriveBits(
      { name: 'ECDH', public: uaPublicKey } as unknown as Parameters<SubtleCrypto['deriveBits']>[0],
      asKeyPair.privateKey,
      256,
    ),
  );

  const salt = crypto.getRandomValues(new Uint8Array(16));
  const te = new TextEncoder();
  const keyInfo = concatBytes(te.encode('WebPush: info\0'), uaPublicBytes, asPublicBytes);

  const ecdhKey = await crypto.subtle.importKey('raw', ecdhSecret, 'HKDF', false, ['deriveBits']);
  const ikm = new Uint8Array(
    await crypto.subtle.deriveBits(
      { name: 'HKDF', hash: 'SHA-256', salt: authSecretBytes, info: keyInfo },
      ecdhKey,
      256,
    ),
  );

  const prkKey = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
  const cekBits = await crypto.subtle.deriveBits(
    { name: 'HKDF', hash: 'SHA-256', salt, info: te.encode('Content-Encoding: aes128gcm\0') },
    prkKey,
    128,
  );
  const nonceBits = await crypto.subtle.deriveBits(
    { name: 'HKDF', hash: 'SHA-256', salt, info: te.encode('Content-Encoding: nonce\0') },
    prkKey,
    96,
  );

  const cekKey = await crypto.subtle.importKey('raw', cekBits, 'AES-GCM', false, ['encrypt']);
  const paddedRecord = concatBytes(plaintext, new Uint8Array([0x02]));
  const ciphertext = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv: new Uint8Array(nonceBits), tagLength: 128 },
      cekKey,
      paddedRecord,
    ),
  );

  const header = concatBytes(salt, uint32Be(4096), new Uint8Array([asPublicBytes.length]), asPublicBytes);
  return concatBytes(header, ciphertext);
}

export async function buildVapidAuthHeader(
  endpointOrigin: string,
  subject: string,
  vapidPublicKey: string,
  vapidPrivateJwk: JsonWebKey,
): Promise<string> {
  const te = new TextEncoder();
  const headerB64 = base64UrlEncode(te.encode(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const exp = Math.floor(Date.now() / 1000) + 12 * 3600;
  const payloadB64 = base64UrlEncode(
    te.encode(JSON.stringify({ aud: endpointOrigin, exp, sub: subject })),
  );
  const signingInput = `${headerB64}.${payloadB64}`;

  let privateKey = vapidSigningKeyCache.get(vapidPublicKey);
  if (!privateKey) {
    privateKey = await crypto.subtle.importKey(
      'jwk',
      vapidPrivateJwk,
      { name: 'ECDSA', namedCurve: 'P-256' },
      false,
      ['sign'],
    );
    if (vapidSigningKeyCache.size >= MAX_VAPID_CRYPTO_KEYS) {
      const oldest = vapidSigningKeyCache.keys().next().value;
      if (oldest !== undefined) vapidSigningKeyCache.delete(oldest);
    }
    vapidSigningKeyCache.set(vapidPublicKey, privateKey);
  }
  const sig = new Uint8Array(
    await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, privateKey, te.encode(signingInput)),
  );
  const jwt = `${signingInput}.${base64UrlEncode(sig)}`;
  return `vapid t=${jwt}, k=${vapidPublicKey}`;
}

async function sendToSubscriptionRow(
  db: D1Database,
  row: StoredPushRow,
  payload: PushNotificationPayload,
  vapid: { publicKey: string; privateJwk: JsonWebKey },
  subject: string,
  allowLocal: boolean,
): Promise<'sent' | 'gone' | 'failed'> {
  try {
    const parsedUrl = assertAllowedWebhookUrl(row.endpoint, allowLocal);
    if (!allowLocal && !isAllowedWebPushHost(parsedUrl.hostname)) {
      return 'failed';
    }
    const uaPublic = base64UrlDecode(row.p256dh);
    const authSecret = base64UrlDecode(row.auth);
    const plaintext = new TextEncoder().encode(JSON.stringify(payload));
    const encryptedBody = await encryptWebPushAes128Gcm(plaintext, uaPublic, authSecret);
    const authHeader = await buildVapidAuthHeader(
      parsedUrl.origin,
      subject,
      vapid.publicKey,
      vapid.privateJwk,
    );

    const bodyBuffer = encryptedBody.buffer.slice(
      encryptedBody.byteOffset,
      encryptedBody.byteOffset + encryptedBody.byteLength,
    ) as ArrayBuffer;
    const resp = await fetch(parsedUrl.toString(), {
      method: 'POST',
      headers: {
        Authorization: authHeader,
        'Content-Encoding': 'aes128gcm',
        'Content-Type': 'application/octet-stream',
        TTL: '1800',
        Urgency: 'high',
      },
      body: bodyBuffer,
      redirect: 'manual',
      signal: AbortSignal.timeout(6000),
    });

    if (resp.status === 404 || resp.status === 410) {
      await db.prepare('DELETE FROM push_subscriptions WHERE id = ?').bind(row.id).run();
      return 'gone';
    }
    return resp.ok ? 'sent' : 'failed';
  } catch {
    return 'failed';
  }
}

export function buildLockScreenPushPayload(
  tx: TransactionRecord,
  url: string,
): PushNotificationPayload {
  const sign = tx.transaction_type === 'debit' ? '-' : '+';
  const title = `${sign}${formatVND(tx.amount)} · ${tx.bank_name || tx.bank_code}`;
  const detail = [
    tx.order_id ? `Đơn ${tx.order_id}` : null,
    (tx.description || tx.sender_name || 'Biến động số dư mới').slice(0, 90),
  ]
    .filter(Boolean)
    .join(' · ');
  return {
    title,
    body: detail,
    tag: `tx-${tx.id}`,
    url,
  };
}

export async function dispatchTransactionWebPush(
  db: D1Database,
  tx: TransactionRecord,
  settings: AppSettings,
  allowLocal = false,
): Promise<{ sent: number; removed: number }> {
  await ensureSchema(db);
  const [adminRowsRes, staffRowsRes] = await db.batch([
    db
      .prepare(
        "SELECT id, endpoint, p256dh, auth, role, session_id FROM push_subscriptions WHERE role = 'admin' ORDER BY last_used_at DESC, id DESC LIMIT ?",
      )
      .bind(MAX_SUBS_PER_ROLE),
    db
      .prepare(
        "SELECT id, endpoint, p256dh, auth, role, session_id FROM push_subscriptions WHERE role = 'staff' ORDER BY last_used_at DESC, id DESC LIMIT ?",
      )
      .bind(MAX_SUBS_PER_ROLE),
  ]);
  const adminRows = (adminRowsRes.results || []) as StoredPushRow[];
  const staffRows = (staffRowsRes.results || []) as StoredPushRow[];

  const allowedBanksUpper = settings.staff_allowed_banks.map((b) => b.trim().toUpperCase()).filter(Boolean);
  const staffBankAllowed =
    settings.staff_viewer_enabled &&
    tx.transaction_type === 'credit' &&
    (allowedBanksUpper.length === 0 || allowedBanksUpper.includes((tx.bank_code || '').toUpperCase()));

  const targets = staffBankAllowed ? [...adminRows, ...staffRows] : adminRows;
  if (targets.length === 0) return { sent: 0, removed: 0 };

  const vapid = await getOrCreateVapidKeys(db);

  let sent = 0;
  let removed = 0;
  await Promise.allSettled(
    targets.map(async (row) => {
      const targetUrl =
        row.role === 'staff' && settings.staff_viewer_token
          ? `/staff/${encodeURIComponent(settings.staff_viewer_token)}`
          : '/#transactions';
      const payload = buildLockScreenPushPayload(tx, targetUrl);
      const outcome = await sendToSubscriptionRow(db, row, payload, vapid, NEUTRAL_VAPID_SUBJECT, allowLocal);
      if (outcome === 'sent') sent += 1;
      else if (outcome === 'gone') removed += 1;
    }),
  );
  return { sent, removed };
}

export async function sendTestWebPush(
  db: D1Database,
  settings: AppSettings,
  allowLocal = false,
): Promise<{ total: number; sent: number; removed: number }> {
  await ensureSchema(db);
  const { results } = await db
    .prepare(
      "SELECT id, endpoint, p256dh, auth, role, session_id FROM push_subscriptions WHERE role = 'admin' ORDER BY last_used_at DESC, id DESC LIMIT ?",
    )
    .bind(MAX_SUBS_PER_ROLE)
    .all<StoredPushRow>();
  if (results.length === 0) return { total: 0, sent: 0, removed: 0 };

  const vapid = await getOrCreateVapidKeys(db);

  const payload: PushNotificationPayload = {
    title: `+150.000 đ · ${settings.shop_name.trim() || 'Pay Personal'}`,
    body: 'Kiểm tra thông báo đẩy màn hình khoá thành công (PWA Web Push)',
    tag: `push-test-${Date.now()}`,
    url: '/#voice',
  };

  let sent = 0;
  let removed = 0;
  await Promise.allSettled(
    results.map(async (row) => {
      const outcome = await sendToSubscriptionRow(db, row, payload, vapid, NEUTRAL_VAPID_SUBJECT, allowLocal);
      if (outcome === 'sent') sent += 1;
      else if (outcome === 'gone') removed += 1;
    }),
  );
  return { total: results.length, sent, removed };
}
