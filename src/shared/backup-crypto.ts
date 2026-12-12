import type { FullBackupPayload } from './types';

export interface EncryptedBackupEnvelope {
  format: 'pay-personal-encrypted-backup';
  version: 1;
  alg: 'AES-256-GCM';
  kdf: 'PBKDF2-SHA256';
  iterations: number;
  salt: string;
  iv: string;
  ciphertext: string;
  exported_at: string;
  include_secrets: boolean;
  counts: Record<string, number>;
}

const PBKDF2_ITERATIONS = 100_000;

function bytesToBase64(bytes: Uint8Array): string {
  let bin = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(bin);
}

function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    out[i] = bin.charCodeAt(i);
  }
  return out;
}

async function deriveAesKey(password: string, salt: Uint8Array, iterations: number): Promise<CryptoKey> {
  const keyMaterial = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(password),
    'PBKDF2',
    false,
    ['deriveKey'],
  );
  return crypto.subtle.deriveKey(
    {
      name: 'PBKDF2',
      salt: salt as BufferSource,
      iterations,
      hash: 'SHA-256',
    },
    keyMaterial,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

export function isEncryptedBackupEnvelope(raw: unknown): raw is EncryptedBackupEnvelope {
  if (!raw || typeof raw !== 'object') return false;
  const obj = raw as Record<string, unknown>;
  return (
    obj.format === 'pay-personal-encrypted-backup' &&
    obj.version === 1 &&
    typeof obj.salt === 'string' &&
    typeof obj.iv === 'string' &&
    typeof obj.ciphertext === 'string'
  );
}

export async function encryptBackupPayload(
  payload: FullBackupPayload,
  password: string,
): Promise<EncryptedBackupEnvelope> {
  const cleanPass = password.trim();
  if (!cleanPass) {
    throw new Error('Vui lòng nhập mật khẩu mã hoá');
  }
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await deriveAesKey(cleanPass, salt, PBKDF2_ITERATIONS);
  const plainBytes = new TextEncoder().encode(JSON.stringify(payload));
  const cipherBuf = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, plainBytes);

  return {
    format: 'pay-personal-encrypted-backup',
    version: 1,
    alg: 'AES-256-GCM',
    kdf: 'PBKDF2-SHA256',
    iterations: PBKDF2_ITERATIONS,
    salt: bytesToBase64(salt),
    iv: bytesToBase64(iv),
    ciphertext: bytesToBase64(new Uint8Array(cipherBuf)),
    exported_at: payload.exported_at,
    include_secrets: payload.include_secrets,
    counts: payload.counts,
  };
}

export async function decryptBackupPayload(
  envelope: EncryptedBackupEnvelope,
  password: string,
): Promise<FullBackupPayload> {
  const cleanPass = password.trim();
  if (!cleanPass) {
    throw new Error('File sao lưu đã được mã hoá — vui lòng nhập mật khẩu giải mã');
  }
  try {
    const salt = base64ToBytes(envelope.salt);
    const iv = base64ToBytes(envelope.iv);
    const cipherBytes = base64ToBytes(envelope.ciphertext);
    const iterations = Math.min(500_000, Math.max(10_000, Number(envelope.iterations) || PBKDF2_ITERATIONS));
    const key = await deriveAesKey(cleanPass, salt, iterations);
    const plainBuf = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: iv as BufferSource }, key, cipherBytes as BufferSource);
    const parsed = JSON.parse(new TextDecoder().decode(plainBuf)) as FullBackupPayload;
    if (!parsed || parsed.format !== 'pay-personal-backup' || parsed.version !== 1 || !parsed.tables) {
      throw new Error('Dữ liệu sau giải mã không hợp lệ');
    }
    return parsed;
  } catch (err) {
    if (err instanceof Error && err.message.includes('không hợp lệ')) {
      throw err;
    }
    throw new Error('Sai mật khẩu giải mã hoặc file sao lưu bị hỏng');
  }
}
