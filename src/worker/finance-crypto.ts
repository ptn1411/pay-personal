import { hmacSha256Hex, sha256Hex, timingSafeEqualStr } from './crypto';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function bytesToHex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 1) {
    out += bytes[i].toString(16).padStart(2, '0');
  }
  return out;
}

function hexToBytes(hex: string): Uint8Array {
  const clean = hex.trim();
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i += 1) {
    out[i] = Number.parseInt(clean.slice(i * 2, i * 2 + 2), 16) || 0;
  }
  return out;
}

function toBase64Url(str: string): string {
  const bytes = encoder.encode(str);
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromBase64Url(b64url: string): string {
  const padded = b64url.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((b64url.length + 3) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return decoder.decode(bytes);
}

export function newFinanceId(prefix: string): string {
  const raw = crypto.randomUUID().replace(/-/g, '').slice(0, 16);
  return `${prefix}_${raw}`;
}

export async function hashPasswordPbkdf2(
  password: string,
  saltHex?: string,
): Promise<{ hashHex: string; saltHex: string }> {
  const cleanSalt =
    saltHex && /^[0-9a-f]{16,}$/i.test(saltHex)
      ? saltHex
      : bytesToHex(crypto.getRandomValues(new Uint8Array(16)));
  const keyMaterial = await crypto.subtle.importKey('raw', encoder.encode(password), 'PBKDF2', false, [
    'deriveBits',
  ]);
  const bits = await crypto.subtle.deriveBits(
    {
      name: 'PBKDF2',
      salt: hexToBytes(cleanSalt),
      iterations: 100_000,
      hash: 'SHA-256',
    },
    keyMaterial,
    256,
  );
  return { hashHex: bytesToHex(new Uint8Array(bits)), saltHex: cleanSalt };
}

export async function verifyPasswordPbkdf2(
  password: string,
  storedHashHex: string | null | undefined,
  storedSaltHex: string | null | undefined,
): Promise<boolean> {
  if (!password || !storedHashHex || !storedSaltHex) return false;
  const { hashHex } = await hashPasswordPbkdf2(password, storedSaltHex);
  return timingSafeEqualStr(hashHex, storedHashHex);
}

export async function signFinanceSession(
  userId: string,
  secret: string,
  ttlSeconds = 7 * 24 * 3600,
): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const payload = toBase64Url(
    JSON.stringify({
      sub: userId,
      typ: 'pay_finance_user',
      iat: now,
      exp: now + ttlSeconds,
    }),
  );
  const sig = await hmacSha256Hex(`pfu:${secret}`, payload);
  return `pfu.${payload}.${sig}`;
}

export async function verifyFinanceSession(
  token: string | null | undefined,
  secret: string | undefined,
): Promise<{ ok: boolean; userId?: string }> {
  if (!token || !secret || !token.startsWith('pfu.')) return { ok: false };
  const parts = token.split('.');
  if (parts.length !== 3) return { ok: false };
  const [, payloadB64, sigHex] = parts;
  if (!/^[0-9a-f]{64}$/.test(sigHex)) return { ok: false };

  const expected = await hmacSha256Hex(`pfu:${secret}`, payloadB64);
  if (!(await timingSafeEqualStr(sigHex, expected))) return { ok: false };

  try {
    const parsed = JSON.parse(fromBase64Url(payloadB64)) as { sub?: string; typ?: string; exp?: number };
    const now = Math.floor(Date.now() / 1000);
    if (parsed.typ !== 'pay_finance_user' || !parsed.sub || typeof parsed.exp !== 'number' || parsed.exp <= now) {
      return { ok: false };
    }
    return { ok: true, userId: parsed.sub };
  } catch {
    return { ok: false };
  }
}

async function importAesKey(secret: string): Promise<CryptoKey> {
  const hashHex = await sha256Hex(`pf-aes-key:${secret}`);
  return crypto.subtle.importKey('raw', hexToBytes(hashHex), { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
}

export async function encryptSensitiveField(plain: string, secret: string): Promise<string> {
  const clean = String(plain || '').trim();
  if (!clean) return '';
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await importAesKey(secret);
  const encrypted = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, encoder.encode(clean));
  return `enc1:${bytesToHex(iv)}:${bytesToHex(new Uint8Array(encrypted))}`;
}

export async function decryptSensitiveField(cipherText: string | null | undefined, secret: string): Promise<string> {
  if (!cipherText) return '';
  if (!cipherText.startsWith('enc1:')) return cipherText;
  const [, ivHex, dataHex] = cipherText.split(':');
  if (!ivHex || !dataHex) return '';
  try {
    const key = await importAesKey(secret);
    const decrypted = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: hexToBytes(ivHex) },
      key,
      hexToBytes(dataHex),
    );
    return decoder.decode(decrypted);
  } catch {
    return '';
  }
}

export async function hashIpForAudit(ip: string): Promise<string> {
  const hex = await sha256Hex(`pf-audit-ip:${ip || 'local'}`);
  return hex.slice(0, 24);
}
