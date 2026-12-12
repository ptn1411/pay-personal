import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticationResponseJSON,
  type RegistrationResponseJSON,
} from '@simplewebauthn/server';
import { isoBase64URL, toHash } from '@simplewebauthn/server/helpers';
import type { AdminPasskey } from '../shared/types';

const timeout = 120_000;
const invalidLogin = { error: 'Passkey không hợp lệ hoặc đã hết hạn. Vui lòng thử lại.' };

interface PasskeyRequest {
  method: string;
  path: string;
  origin: string;
  appTitle: string;
  // Supplied by the authenticated router only, never taken from the request body.
  sessionId?: string;
  body: Record<string, unknown>;
}

async function list(db: D1Database): Promise<[number, object]> {
  const { results } = await db.prepare(
    'SELECT id, name, rp_id, created_at, last_used_at FROM admin_passkeys ORDER BY id DESC',
  ).all<AdminPasskey>();
  return [200, { data: results }];
}

async function remember(db: D1Database, challenge: string, origin: string, session: string) {
  const now = Date.now();
  await db.batch([
    db.prepare('DELETE FROM passkey_challenges WHERE expires_at <= ?').bind(now),
    db.prepare(`INSERT INTO passkey_challenges (challenge, origin, purpose, session_id, expires_at)
      VALUES (?, ?, ?, ?, ?)`).bind(challenge, origin, session ? 'register' : 'login', session, now + timeout),
  ]);
}

// Consume before verification so even concurrent submissions cannot reuse a challenge.
async function consume(db: D1Database, challenge: string, origin: string, session: string) {
  if (!challenge) return false;
  const result = await db.prepare(`DELETE FROM passkey_challenges
    WHERE challenge = ? AND origin = ? AND purpose = ? AND session_id = ? AND expires_at > ?`)
    .bind(challenge, origin, session ? 'register' : 'login', session, Date.now()).run();
  return result.meta.changes === 1;
}

export async function passkeyRequest(
  db: D1Database, { method, path, origin, appTitle, sessionId, body }: PasskeyRequest,
): Promise<[number, object]> {
  const { hostname: rpID, protocol } = new URL(origin);
  const login = path === '/api/auth/passkeys/login/options' || path === '/api/auth/passkeys/login/verify';
  if (!login && !sessionId) return [401, { error: 'Vui lòng đăng nhập lại.' }];
  if (method === 'GET' && path === '/api/auth/passkeys') return list(db);
  const deletion = path.match(/^\/api\/auth\/passkeys\/(\d+)$/);
  if (method === 'DELETE' && deletion) {
    await db.prepare('DELETE FROM admin_passkeys WHERE id = ?').bind(deletion[1]).run();
    return list(db);
  }
  if (method !== 'POST') return [404, { error: 'Không tìm thấy chức năng.' }];
  if (protocol !== 'https:' && rpID !== 'localhost') {
    return [400, { error: 'Passkey cần HTTPS hoặc localhost.' }];
  }

  if (path === '/api/auth/passkeys/login/options') {
    const exists = await db.prepare('SELECT 1 FROM admin_passkeys WHERE rp_id = ? LIMIT 1').bind(rpID).first();
    if (!exists) return [404, { error: 'Chưa có passkey cho tên miền này. Hãy đăng nhập và thêm passkey trong Cài đặt.' }];
    // Discoverable credentials keep credential IDs out of public responses.
    const options = await generateAuthenticationOptions({ rpID, timeout, userVerification: 'required' });
    await remember(db, options.challenge, origin, '');
    return [200, options];
  }

  // Pay Personal has one owner account. Give it a stable opaque handle per RP.
  const userID = await toHash('pay-personal:owner:' + rpID);
  if (path === '/api/auth/passkeys/register/options' && sessionId) {
    const keys = await db.prepare('SELECT credential_id AS id FROM admin_passkeys WHERE rp_id = ?')
      .bind(rpID).all<{ id: string }>();
    const options = await generateRegistrationOptions({
      rpName: appTitle, rpID, userID, userName: 'admin', userDisplayName: 'Quản trị ' + appTitle,
      timeout, excludeCredentials: keys.results,
      authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
    });
    await remember(db, options.challenge, origin, sessionId);
    return [200, options];
  }

  const challenge = typeof body.challenge === 'string' ? body.challenge : '';
  const expected = {
    expectedChallenge: challenge, expectedOrigin: origin, expectedRPID: rpID,
    requireUserVerification: true,
  };
  if (path === '/api/auth/passkeys/register/verify' && sessionId) {
    const name = typeof body.name === 'string' ? body.name.trim() : '';
    if (!name || name.length > 64) return [400, { error: 'Tên passkey cần từ 1 đến 64 ký tự.' }];
    if (!await consume(db, challenge, origin, sessionId)) {
      return [400, { error: 'Yêu cầu thêm passkey đã hết hạn. Vui lòng thử lại.' }];
    }
    const result = await verifyRegistrationResponse({
      ...expected, response: body.credential as RegistrationResponseJSON,
    }).catch(() => null);
    if (!result?.verified) return [400, { error: 'Không thể xác minh passkey mới.' }];
    const { id, publicKey, counter } = result.registrationInfo.credential;
    const saved = await db.prepare(`INSERT INTO admin_passkeys
      (rp_id, name, credential_id, public_key, counter, created_at) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(credential_id) DO NOTHING`)
      .bind(rpID, name, id, isoBase64URL.fromBuffer(publicKey), counter, new Date().toISOString()).run();
    if (!saved.meta.changes) return [409, { error: 'Passkey này đã được thêm.' }];
    return list(db);
  }

  if (path === '/api/auth/passkeys/login/verify') {
    if (!await consume(db, challenge, origin, '')) return [401, invalidLogin];
    const response = body.credential as AuthenticationResponseJSON;
    if (typeof response?.id !== 'string' || response.response?.userHandle !== isoBase64URL.fromBuffer(userID)) {
      return [401, invalidLogin];
    }
    const key = await db.prepare(`SELECT id, public_key, counter FROM admin_passkeys
      WHERE credential_id = ? AND rp_id = ?`).bind(response.id, rpID)
      .first<{ id: number; public_key: string; counter: number }>();
    if (!key) return [401, invalidLogin];
    const result = await verifyAuthenticationResponse({
      ...expected, response,
      credential: { id: response.id, publicKey: isoBase64URL.toBuffer(key.public_key), counter: key.counter },
    }).catch(() => null);
    if (!result?.verified) return [401, invalidLogin];
    const updated = await db.prepare(`UPDATE admin_passkeys SET counter = ?, last_used_at = ?
      WHERE id = ? AND counter = ?`)
      .bind(result.authenticationInfo.newCounter, new Date().toISOString(), key.id, key.counter).run();
    if (!updated.meta.changes) return [401, invalidLogin];
    return [200, { verified: true }];
  }
  return [404, { error: 'Không tìm thấy chức năng.' }];
}
