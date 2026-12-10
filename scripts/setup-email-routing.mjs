#!/usr/bin/env node
/**
 * Zero-dependency CLI script to automatically bind a fixed domain email address
 * (or Catch-All) to the `pay-personal` Cloudflare Worker via `wrangler email routing`.
 *
 * Uses your existing `wrangler login` session — no manual API token copy required!
 *
 * Examples:
 *   pnpm run email:setup -- --domain example.com
 *   pnpm run email:setup -- --domain notify.example.com --address pay@notify.example.com
 *   pnpm run email:setup -- --domain notify.example.com --catch-all
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);

function hasFlag(name) {
  return args.includes(name);
}

function getArg(name) {
  const idx = args.indexOf(name);
  if (idx !== -1 && args[idx + 1] && !args[idx + 1].startsWith('--')) {
    return args[idx + 1].trim();
  }
  const prefix = `${name}=`;
  const hit = args.find((a) => a.startsWith(prefix));
  return hit ? hit.slice(prefix.length).trim() : '';
}

function readDefaultWorkerName() {
  try {
    const raw = fs.readFileSync(path.join(process.cwd(), 'wrangler.jsonc'), 'utf8');
    const match = raw.match(/"name"\s*:\s*"([^"]+)"/);
    if (match?.[1]) return match[1];
  } catch {
    // ignore
  }
  return 'pay-personal';
}

if (hasFlag('--help') || hasFlag('-h')) {
  console.log(`
Pay Personal — Tự động gắn Mail Domain cố định vào Worker qua Cloudflare Email Routing

Cách dùng:
  pnpm run email:setup -- --domain <tenmien> [tuỳ chọn]

Tuỳ chọn:
  --domain <host>     Tên miền hoặc subdomain trên Cloudflare (VD: example.com hoặc notify.example.com) [Bắt buộc]
  --address <email>   Địa chỉ email nhận biến động (mặc định: pay@<domain>)
  --catch-all         Bật nhận mọi địa chỉ *@<domain> (cập nhật rule catch-all trỏ về Worker)
  --worker <name>     Tên Worker nhận email (mặc định đọc từ wrangler.jsonc: "${readDefaultWorkerName()}")
  --dry-run           Chỉ in ra các lệnh sẽ chạy, không thay đổi Cloudflare thật
  -h, --help          Hiển thị hướng dẫn này
`);
  process.exit(0);
}

const domain = getArg('--domain')
  .toLowerCase()
  .replace(/^https?:\/\//, '')
  .replace(/\/.*$/, '');

if (!domain || !/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?\.[a-z]{2,}$/.test(domain)) {
  console.error('❌ Thiếu hoặc sai --domain (VD: pnpm run email:setup -- --domain shopcuaban.vn)');
  process.exit(1);
}

const catchAll = hasFlag('--catch-all');
const workerName = getArg('--worker') || readDefaultWorkerName();
if (!/^[a-z0-9][a-z0-9_-]{0,62}$/i.test(workerName)) {
  console.error('❌ Tên Worker (--worker) không hợp lệ (chỉ gồm chữ, số, _ hoặc -)');
  process.exit(1);
}
const address = (getArg('--address') || `pay@${domain}`).toLowerCase();
if (!/^[a-z0-9._+-]{1,64}@[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?\.[a-z]{2,}$/.test(address)) {
  console.error('❌ Địa chỉ email (--address) không hợp lệ');
  process.exit(1);
}
const dryRun = hasFlag('--dry-run');

function runWrangler(wranglerArgs, { allowFailure = false } = {}) {
  const cmdDisplay = `pnpm exec wrangler ${wranglerArgs.join(' ')}`;
  if (dryRun) {
    console.log(`[dry-run] ${cmdDisplay}`);
    return { status: 0, stdout: '', stderr: '' };
  }
  console.log(`→ ${cmdDisplay}`);
  const res = spawnSync(process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm', ['exec', 'wrangler', ...wranglerArgs], {
    encoding: 'utf8',
    shell: process.platform === 'win32',
  });
  if (res.stdout) process.stdout.write(res.stdout);
  if (res.stderr) process.stderr.write(res.stderr);
  if (res.status !== 0 && !allowFailure) {
    console.error(`❌ Lệnh thất bại (exit ${res.status}): ${cmdDisplay}`);
    process.exit(res.status || 1);
  }
  return res;
}

console.log(`🚀 Đang cấu hình Email Routing cho domain "${domain}" → Worker "${workerName}"...`);

// 1. Enable Email Routing on the domain (adds required MX/SPF records if unlocked)
runWrangler(['email', 'routing', 'enable', domain], { allowFailure: true });

// 2. Print required DNS status for confirmation
runWrangler(['email', 'routing', 'dns', 'get', domain], { allowFailure: true });

// 3. Create literal address rule OR update Catch-All rule to route to the Worker
if (catchAll) {
  runWrangler([
    'email',
    'routing',
    'rules',
    'update',
    domain,
    'catch-all',
    '--enabled',
    'true',
    '--action-type',
    'worker',
    '--action-value',
    workerName,
  ]);
  console.log(`\n✅ Hoàn tất! Mọi email gửi tới *@${domain} sẽ tự động chạy vào Worker "${workerName}".`);
} else {
  const existing = runWrangler(['email', 'routing', 'rules', 'list', domain], { allowFailure: true });
  if (!dryRun && existing.stdout && existing.stdout.toLowerCase().includes(address)) {
    console.log(`ℹ️ Rule cho ${address} có thể đã tồn tại (xem bảng trên). Nếu cần trỏ lại Worker, cập nhật trong Cloudflare Dashboard hoặc dùng --catch-all.`);
  } else {
    runWrangler([
      'email',
      'routing',
      'rules',
      'create',
      domain,
      '--name',
      `Pay Personal (${address})`,
      '--enabled',
      'true',
      '--match-type',
      'literal',
      '--match-field',
      'to',
      '--match-value',
      address,
      '--action-type',
      'worker',
      '--action-value',
      workerName,
    ]);
  }
  console.log(`\n✅ Hoàn tất! Email gửi tới ${address} sẽ tự động đi vào pay-personal (cả bank trực tiếp lẫn Gmail chuyển tiếp).`);
}
