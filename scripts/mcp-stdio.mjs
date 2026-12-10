#!/usr/bin/env node
/**
 * Zero-dependency MCP stdio-to-Streamable-HTTP bridge for Pay Personal.
 * Usage:
 *   PAY_PERSONAL_URL=http://127.0.0.1:8787/mcp PAY_PERSONAL_MCP_KEY=mcp_live_... node scripts/mcp-stdio.mjs
 * Or:
 *   node scripts/mcp-stdio.mjs --url https://pay.example.com/mcp --key mcp_live_...
 */

import readline from 'node:readline';

function readArg(flag) {
  const idx = process.argv.indexOf(flag);
  return idx !== -1 && process.argv[idx + 1] ? process.argv[idx + 1] : '';
}

const endpoint = (
  readArg('--url') ||
  process.env.PAY_PERSONAL_URL ||
  'http://127.0.0.1:8787/mcp'
).trim();

const apiKey = (
  readArg('--key') ||
  process.env.PAY_PERSONAL_MCP_KEY ||
  process.env.MCP_API_KEY ||
  ''
).trim();

let sessionId = '';
let protocolVersion = '2025-03-26';

const rl = readline.createInterface({
  input: process.stdin,
  crlfDelay: Infinity,
});

async function forwardLine(rawLine) {
  const trimmed = rawLine.trim();
  if (!trimmed) return;

  let parsed = null;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    process.stdout.write(
      JSON.stringify({
        jsonrpc: '2.0',
        id: null,
        error: { code: -32700, message: 'Parse error: invalid JSON on stdin' },
      }) + '\n',
    );
    return;
  }

  const headers = {
    'Content-Type': 'application/json',
    Accept: 'application/json',
    'MCP-Protocol-Version': protocolVersion,
  };
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
  if (sessionId) headers['Mcp-Session-Id'] = sessionId;

  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify(parsed),
    });

    const nextSession = res.headers.get('mcp-session-id');
    if (nextSession) sessionId = nextSession;
    const nextProto = res.headers.get('mcp-protocol-version');
    if (nextProto) protocolVersion = nextProto;

    if (res.status === 202 || res.status === 204) {
      return;
    }

    const text = await res.text();
    if (!text.trim()) return;

    try {
      const json = JSON.parse(text);
      process.stdout.write(JSON.stringify(json) + '\n');
    } catch {
      if (parsed && !Array.isArray(parsed) && parsed.id !== undefined) {
        process.stdout.write(
          JSON.stringify({
            jsonrpc: '2.0',
            id: parsed.id,
            error: { code: -32000, message: `HTTP ${res.status}: ${text.slice(0, 200)}` },
          }) + '\n',
        );
      } else {
        process.stderr.write(`[pay-personal-mcp] Non-JSON response (${res.status}): ${text.slice(0, 200)}\n`);
      }
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (parsed && !Array.isArray(parsed) && parsed.id !== undefined) {
      process.stdout.write(
        JSON.stringify({
          jsonrpc: '2.0',
          id: parsed.id,
          error: { code: -32000, message: `MCP bridge connection failed: ${msg}` },
        }) + '\n',
      );
    } else {
      process.stderr.write(`[pay-personal-mcp] Connection error: ${msg}\n`);
    }
  }
}

const pending = new Set();
rl.on('line', (line) => {
  const p = forwardLine(line).finally(() => pending.delete(p));
  pending.add(p);
});

rl.on('close', () => {
  Promise.allSettled([...pending]).finally(() => process.exit(0));
});
