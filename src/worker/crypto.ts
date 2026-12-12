const encoder = new TextEncoder();

const PBKDF2_MIN_ITERATIONS = 10_000;
const PBKDF2_MAX_ITERATIONS = 500_000;
const PBKDF2_DEFAULT_ITERATIONS = 100_000;

function toHex(buffer: ArrayBuffer | Uint8Array): string {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  let out = '';
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, '0');
  }
  return out;
}

function fromHex(hex: string): Uint8Array {
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}

async function derivePbkdf2Hex(password: string, salt: Uint8Array, iterations: number): Promise<string> {
  const keyMaterial = await crypto.subtle.importKey('raw', encoder.encode(password), 'PBKDF2', false, [
    'deriveBits',
  ]);
  const derived = await crypto.subtle.deriveBits(
    {
      name: 'PBKDF2',
      salt,
      iterations,
      hash: 'SHA-256',
    },
    keyMaterial,
    256,
  );
  return toHex(derived);
}

/**
 * Hash a password using Web Crypto PBKDF2-HMAC-SHA256 with a 16-byte random salt.
 */
export async function hashPasswordPbkdf2(
  password: string,
  iterations = PBKDF2_DEFAULT_ITERATIONS,
): Promise<string> {
  if (typeof password !== 'string' || !password) {
    throw new Error('Password must not be empty');
  }
  const safeIter = Math.floor(iterations);
  if (!Number.isFinite(safeIter) || safeIter < PBKDF2_MIN_ITERATIONS || safeIter > PBKDF2_MAX_ITERATIONS) {
    throw new Error(`PBKDF2 iterations must be between ${PBKDF2_MIN_ITERATIONS} and ${PBKDF2_MAX_ITERATIONS}`);
  }
  const salt = new Uint8Array(16);
  crypto.getRandomValues(salt);
  const hashHex = await derivePbkdf2Hex(password, salt, safeIter);
  return `pbkdf2$${safeIter}$${toHex(salt)}$${hashHex}`;
}

/**
 * Verify a plaintext password against a stored `pbkdf2$<iter>$<saltHex>$<hashHex>` hash.
 */
export async function verifyPasswordPbkdf2(password: string, stored: string): Promise<boolean> {
  if (typeof password !== 'string' || !password || typeof stored !== 'string') {
    return false;
  }
  const match = /^pbkdf2\$(\d+)\$([0-9a-f]{32})\$([0-9a-f]{64})$/i.exec(stored.trim());
  if (!match) return false;
  const iterations = Number(match[1]);
  if (
    !Number.isSafeInteger(iterations) ||
    iterations < PBKDF2_MIN_ITERATIONS ||
    iterations > PBKDF2_MAX_ITERATIONS
  ) {
    return false;
  }
  try {
    const salt = fromHex(match[2].toLowerCase());
    const computedHex = await derivePbkdf2Hex(password, salt, iterations);
    return timingSafeEqualStr(computedHex, match[3].toLowerCase());
  } catch {
    return false;
  }
}

function toBase64Url(str: string): string {
  const bytes = encoder.encode(str);
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromBase64Url(b64url: string): string {
  const padded = b64url.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((b64url.length + 3) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new TextDecoder().decode(bytes);
}

export async function sha256Hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(input));
  return toHex(digest);
}

const HMAC_KEY_CACHE_MAX = 64;
const hmacKeyCache = new Map<string, CryptoKey>();

export async function hmacSha256Hex(secret: string, message: string): Promise<string> {
  if (!secret || !secret.trim()) {
    throw new Error('HMAC secret must not be empty');
  }
  let cryptoKey = hmacKeyCache.get(secret);
  if (!cryptoKey) {
    const keyData = encoder.encode(secret);
    cryptoKey = await crypto.subtle.importKey(
      'raw',
      keyData,
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['sign'],
    );
    if (!hmacKeyCache.has(secret)) {
      if (hmacKeyCache.size >= HMAC_KEY_CACHE_MAX) {
        const oldestKey = hmacKeyCache.keys().next().value;
        if (oldestKey !== undefined) hmacKeyCache.delete(oldestKey);
      }
      hmacKeyCache.set(secret, cryptoKey);
    }
  }
  const sig = await crypto.subtle.sign('HMAC', cryptoKey, encoder.encode(message));
  return toHex(sig);
}

/**
 * Constant-time string comparison via SHA-256 digest XOR (never leaks string length or prefix).
 */
export async function timingSafeEqualStr(a: string, b: string): Promise<boolean> {
  const [da, db] = await Promise.all([
    crypto.subtle.digest('SHA-256', encoder.encode(a)),
    crypto.subtle.digest('SHA-256', encoder.encode(b)),
  ]);
  const ba = new Uint8Array(da);
  const bb = new Uint8Array(db);
  let diff = a.length === b.length ? 0 : 1;
  for (let i = 0; i < ba.length; i++) {
    diff |= ba[i] ^ bb[i];
  }
  return diff === 0;
}

export async function verifyWebhookSignature(
  secret: string,
  rawBody: string,
  signatureHeader: string | null | undefined,
  timestampHeader?: string | null,
): Promise<boolean> {
  if (!secret || !signatureHeader) return false;
  const cleanedSig = signatureHeader.trim().replace(/^sha256=/i, '').toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(cleanedSig)) return false;

  // 1. Check SePay timestamped signature if timestamp header is supplied
  if (timestampHeader) {
    const tsNum = Number(timestampHeader);
    if (Number.isFinite(tsNum) && Math.abs(Date.now() / 1000 - tsNum) <= 600) {
      const expectedSepay = await hmacSha256Hex(secret, `${timestampHeader}.${rawBody}`);
      if (await timingSafeEqualStr(cleanedSig, expectedSepay)) {
        return true;
      }
    }
  }

  // 2. Check standard raw-body HMAC signature
  const expectedRaw = await hmacSha256Hex(secret, rawBody);
  return timingSafeEqualStr(cleanedSig, expectedRaw);
}

export interface AdminSessionMeta {
  jti?: string;
  email?: string;
  method?: 'password' | 'google' | 'passkey';
}

export interface DecodedAdminSession {
  valid: boolean;
  jti?: string;
  email?: string;
  method?: 'password' | 'google' | 'passkey';
  exp?: number;
}

export async function signAdminSession(
  secret: string,
  ttlSeconds = 7 * 24 * 3600,
  meta?: AdminSessionMeta,
): Promise<string> {
  if (!secret || !secret.trim()) {
    throw new Error('Session secret must not be empty');
  }
  const now = Math.floor(Date.now() / 1000);
  const payloadObj: Record<string, unknown> = {
    sub: 'owner',
    iat: now,
    exp: now + ttlSeconds,
  };
  if (meta?.jti) payloadObj.jti = meta.jti;
  if (meta?.email) payloadObj.email = meta.email;
  if (meta?.method) payloadObj.method = meta.method;

  const encodedPayload = toBase64Url(JSON.stringify(payloadObj));
  const sig = await hmacSha256Hex(`session:${secret}`, encodedPayload);
  return `${encodedPayload}.${sig}`;
}

export async function verifyAdminSessionDecoded(
  token: string | null | undefined,
  secret: string | undefined,
): Promise<DecodedAdminSession> {
  if (!token || !secret || !secret.trim()) return { valid: false };
  const dotIdx = token.indexOf('.');
  if (dotIdx <= 0) return { valid: false };
  const encodedPayload = token.slice(0, dotIdx);
  const suppliedSig = token.slice(dotIdx + 1);
  if (!/^[0-9a-f]{64}$/.test(suppliedSig)) return { valid: false };

  const expectedSig = await hmacSha256Hex(`session:${secret}`, encodedPayload);
  if (!(await timingSafeEqualStr(suppliedSig, expectedSig))) {
    return { valid: false };
  }

  try {
    const parsed = JSON.parse(fromBase64Url(encodedPayload)) as {
      sub?: unknown;
      exp?: unknown;
      jti?: unknown;
      email?: unknown;
      method?: unknown;
    };
    const now = Math.floor(Date.now() / 1000);
    if (parsed.sub !== 'owner' || typeof parsed.exp !== 'number' || parsed.exp <= now) {
      return { valid: false };
    }
    return {
      valid: true,
      exp: parsed.exp,
      ...(typeof parsed.jti === 'string' && parsed.jti ? { jti: parsed.jti } : {}),
      ...(typeof parsed.email === 'string' && parsed.email ? { email: parsed.email } : {}),
      ...(parsed.method === 'password' || parsed.method === 'google' || parsed.method === 'passkey' ? { method: parsed.method } : {}),
    };
  } catch {
    return { valid: false };
  }
}

export async function verifyAdminSession(
  token: string | null | undefined,
  secret: string | undefined,
): Promise<boolean> {
  const decoded = await verifyAdminSessionDecoded(token, secret);
  return decoded.valid;
}

export function generateRandomSecret(prefix = '', byteCount = 16): string {
  const bytes = new Uint8Array(byteCount);
  crypto.getRandomValues(bytes);
  return `${prefix}${toHex(bytes)}`;
}
