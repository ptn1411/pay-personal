import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import worker from '../src/worker/index';
import type { Env } from '../src/worker/env';

it('sets one host-only HSTS policy on HTTPS and preserves response content and status', async () => {
  const env = { ASSETS: { fetch: async () => new Response('hello', { status: 404 }) } } as unknown as Env;
  const https = await worker.fetch(new Request('https://example.test/page'), env);
  expect(https.headers.get('Strict-Transport-Security')).toBe('max-age=86400');
  expect(https.status).toBe(404);
  expect(await https.text()).toBe('hello');
  const http = await worker.fetch(new Request('http://localhost/page'), env);
  expect(http.headers.has('Strict-Transport-Security')).toBe(false);
  const headers = readFileSync('public/_headers', 'utf8');
  expect(headers.match(/^\s+Strict-Transport-Security: .*$/gmi)?.map(line => line.trim()))
    .toEqual(['Strict-Transport-Security: max-age=86400']);
});

it('does not override an existing HSTS policy', async () => {
  const env = { ASSETS: { fetch: async () => new Response(null, {
    headers: { 'Strict-Transport-Security': 'max-age=31536000' },
  }) } } as unknown as Env;
  const res = await worker.fetch(new Request('https://example.test/page'), env);
  expect(res.headers.get('strict-transport-security')).toBe('max-age=31536000');
});
