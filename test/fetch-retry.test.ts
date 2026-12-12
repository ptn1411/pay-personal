import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { api, staffApi } from '../src/client/api';
import { fetchWithRetry } from '../src/client/fetch-with-retry';

const send = vi.fn<typeof fetch>();

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('fetch', send.mockReset());
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('recovers a GET after network and gateway errors, with bounded backoff', async () => {
  send.mockRejectedValueOnce(new TypeError('Failed to fetch'))
    .mockResolvedValueOnce(new Response('busy', { status: 502 }))
    .mockResolvedValueOnce(Response.json({ data: [] }));
  const result = api.listKnownAccounts();
  await vi.advanceTimersByTimeAsync(299);
  expect(send).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(800);
  expect(send).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(1);
  expect(await result).toEqual({ data: [] });
  expect(send).toHaveBeenCalledTimes(3);
  expect(vi.getTimerCount()).toBe(0);
});

it('keeps staff headers on retries and returns the last HTTP error', async () => {
  send.mockImplementation(async () => Response.json({ error: 'busy' }, { status: 503 }));
  const result = expect(staffApi.getVapidPublicKey('sample')).rejects.toThrow('busy');
  await vi.runAllTimersAsync();
  await result;
  expect(send).toHaveBeenCalledTimes(3);
  for (const [, init] of send.mock.calls) expect(init?.headers).toMatchObject({ 'X-Staff-Token': 'sample' });
});

it('retries HEAD on timeout and 504', async () => {
  send.mockImplementationOnce((_, init) => new Promise((_, reject) => {
    init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
  })).mockResolvedValueOnce(new Response(null, { status: 504 }))
    .mockResolvedValueOnce(new Response(null, { status: 204 }));
  const result = fetchWithRetry('/read', { method: 'HEAD' });
  await vi.advanceTimersByTimeAsync(15_000 + 300 + 800);
  expect((await result).status).toBe(204);
  expect(send).toHaveBeenCalledTimes(3);
});

it.each(['POST', 'PATCH', 'PUT', 'DELETE'])('never replays %s', async method => {
  send.mockRejectedValueOnce(new TypeError('Failed to fetch'));
  await expect(fetchWithRetry('/write', { method })).rejects.toThrow('Failed to fetch');
  expect(send).toHaveBeenCalledTimes(1);
  expect(vi.getTimerCount()).toBe(0);
});

it.each([400, 401, 429, 500])('passes HTTP %i straight through', async status => {
  send.mockResolvedValueOnce(new Response(null, { status }));
  expect((await fetchWithRetry('/read')).status).toBe(status);
  expect(send).toHaveBeenCalledTimes(1);
});

it('stops immediately when the caller aborts during backoff', async () => {
  const controller = new AbortController();
  send.mockResolvedValueOnce(new Response(null, { status: 503 }));
  const result = fetchWithRetry('/read', { signal: controller.signal });
  await vi.advanceTimersByTimeAsync(100);
  controller.abort();
  await expect(result).rejects.toMatchObject({ name: 'AbortError' });
  await expect(fetchWithRetry('/read', { signal: controller.signal })).rejects.toMatchObject({ name: 'AbortError' });
  expect(send).toHaveBeenCalledTimes(1);
  expect(vi.getTimerCount()).toBe(0);
});
