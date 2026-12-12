import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { isoCBOR } from '@simplewebauthn/server/helpers';
import { describe, expect, it } from 'vitest';
import worker from '../src/worker/index';
import { createMemoryD1 } from './helpers/d1-sqlite';

const origin = 'https://pay.example.com';
const hash = (value: string | Buffer) => createHash('sha256').update(value).digest();
const rpHash = hash(new URL(origin).hostname);

// A test authenticator with a fresh P-256 key. Exercise the real WebAuthn verifier.
function authenticator() {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const jwk = publicKey.export({ format: 'jwk' });
  const cose = isoCBOR.encode(new Map<number, number | Uint8Array>([
    [1, 2], [3, -7], [-1, 1], [-2, Buffer.from(jwk.x!, 'base64url')], [-3, Buffer.from(jwk.y!, 'base64url')],
  ]));
  const bytes = randomBytes(32);
  const id = bytes.toString('base64url');
  const common = { type: 'public-key', id, rawId: id, clientExtensionResults: {} };
  let userHandle: string;
  return {
    register(options: { challenge: string; user: { id: string } }) {
      userHandle = options.user.id;
      const { challenge } = options;
      const authData = Buffer.concat([
        rpHash, Buffer.from([0x45, 0, 0, 0, 0]), Buffer.alloc(16), Buffer.from([0, bytes.length]), bytes, cose,
      ]);
      const attestation = isoCBOR.encode(new Map<string, string | Uint8Array | Map<string, string>>([
        ['fmt', 'none'], ['attStmt', new Map()], ['authData', authData],
      ]));
      const response = {
        clientDataJSON: Buffer.from(JSON.stringify({ type: 'webauthn.create', origin, challenge })).toString('base64url'),
        attestationObject: Buffer.from(attestation).toString('base64url'),
      };
      return { name: 'Laptop', challenge, credential: { ...common, response } };
    },
    login(challenge: string, counter = 1, flags = 5, site = origin) {
      const client = Buffer.from(JSON.stringify({ type: 'webauthn.get', origin: site, challenge }));
      const authData = Buffer.concat([rpHash, Buffer.from([flags, 0, 0, 0, counter])]);
      const response = {
        userHandle, clientDataJSON: client.toString('base64url'), authenticatorData: authData.toString('base64url'),
        signature: sign('sha256', Buffer.concat([authData, hash(client)]), privateKey).toString('base64url'),
      };
      return { challenge, credential: { ...common, response } };
    },
  };
}

async function setup() {
  const env = { DB: createMemoryD1(), ADMIN_PASSWORD: 'example-password' };
  const request = (path: string, cookie = '', body?: object, method = body ? 'POST' : 'GET', site = origin) =>
    worker.fetch(new Request(origin + '/api/auth/' + path, {
      method, headers: { cookie, origin: site, 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    }), env);
  const password = async () => {
    const result = await request('login', '', { password: env.ADMIN_PASSWORD });
    expect(result.status).toBe(200);
    return result.headers.get('set-cookie')!.split(';')[0];
  };
  const cookie = await password();
  const options = async () => {
    const result = await request('passkeys/register/options', cookie, {});
    expect(result.status).toBe(200);
    return result.json();
  };
  const challenge = async () => {
    const result = await request('passkeys/login/options', '', {});
    expect(result.status).toBe(200);
    const data = await result.json();
    expect(data.userVerification).toBe('required');
    expect(data.allowCredentials ?? []).toEqual([]);
    return data.challenge;
  };
  const login = (payload: object) => request('passkeys/login/verify', '', payload);
  return { request, password, cookie, options, challenge, login, db: env.DB };
}

describe('Admin passkeys', () => {
  it('restricts management to the authenticated session and rejects expired challenges', async () => {
    const { request, password, cookie, options, db } = await setup();
    expect((await request('passkeys')).status).toBe(401);
    expect((await request('passkeys/register/options', '', {})).status).toBe(401);
    expect((await request('passkeys/1', '', undefined, 'DELETE')).status).toBe(401);
    // The cookie auth gate treats a cross-origin mutation as unauthenticated.
    expect((await request('passkeys/1', cookie, undefined, 'DELETE', 'https://other.example.com')).status).toBe(401);
    expect((await request('passkeys/login/verify', '', {}, 'POST', 'https://other.example.com')).status).toBe(403);
    const payload = authenticator().register(await options());
    expect((await request('passkeys/register/verify', await password(), payload)).status).toBe(400);
    await db.prepare('UPDATE passkey_challenges SET expires_at = 0').run();
    expect((await request('passkeys/register/verify', cookie, payload)).status).toBe(400);
    expect(await (await request('passkeys', cookie)).json()).toEqual({ data: [] });
  });

  it('tracks passkey sessions and allows revoking a single key without affecting others', async () => {
    const { request, cookie, options, challenge, login } = await setup();
    const a = authenticator();
    const b = authenticator();
    const first = await options();
    expect(first.authenticatorSelection).toMatchObject({ residentKey: 'required', userVerification: 'required' });
    const payload = a.register(first);
    const created = await request('passkeys/register/verify', cookie, payload);
    expect(created.status).toBe(200);
    const [key] = (await created.json()).data;
    expect(Object.keys(key).sort()).toEqual(['created_at', 'id', 'last_used_at', 'name', 'rp_id']);
    expect((await request('passkeys/register/verify', cookie, payload)).status).toBe(400);
    const next = await options();
    expect(next.excludeCredentials[0].id).toBe(payload.credential.id);
    expect((await request('passkeys/register/verify', cookie, b.register(next))).status).toBe(200);

    const assertion = a.login(await challenge());
    const result = await login(assertion);
    expect(result.status).toBe(200);
    const session = result.headers.get('set-cookie')!.split(';')[0];
    expect(await (await request('me', session)).json()).toMatchObject({ authenticated: true, auth_method: 'passkey' });
    expect((await (await request('sessions', session)).json()).data).toContainEqual(
      expect.objectContaining({ auth_method: 'passkey', is_current: true }),
    );
    expect((await (await request('passkeys', cookie)).json()).data[1].last_used_at).toBeTruthy();
    expect((await login(assertion)).status).toBe(401);
    expect((await login(a.login(await challenge(), 1))).status).toBe(401);
    const deleted = await request('passkeys/' + key.id, cookie, undefined, 'DELETE');
    expect((await deleted.json()).data).toHaveLength(1);
    expect((await login(a.login(await challenge(), 2))).status).toBe(401);
    expect((await login(b.login(await challenge(), 0))).status).toBe(200);
  });

  it('rejects a different origin, missing user verification and invalid signatures', async () => {
    const { request, cookie, options, challenge, login } = await setup();
    const key = authenticator();
    expect((await request('passkeys/register/verify', cookie, key.register(await options()))).status).toBe(200);
    expect((await login(key.login(await challenge(), 1, 5, 'https://other.example.com'))).status).toBe(401);
    expect((await login(key.login(await challenge(), 1, 1))).status).toBe(401);
    const bad = key.login(await challenge());
    bad.credential.response.signature = 'AAAA';
    expect((await login(bad)).status).toBe(401);
    expect((await login(key.login(bad.challenge))).status).toBe(401);
    expect((await login(key.login(await challenge()))).status).toBe(200);
  });
});
