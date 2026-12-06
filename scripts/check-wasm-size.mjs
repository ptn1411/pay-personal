import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

const HARD_LIMIT_BYTES = 3 * 1024 * 1024; // 3,145,728 bytes (Cloudflare Workers Free tier 3 MiB gzip)
const ADVISORY_LIMIT_BYTES = Math.round(1.8 * 1024 * 1024); // 1,887,436 bytes (M1 early advisory)

const candidateDirs = [
  path.resolve('crates/pay-worker/build'),
  path.resolve('crates/pay-worker/build/worker'),
  path.resolve('build'),
  path.resolve('build/worker'),
];

let wasmPath = null;
for (const dir of candidateDirs) {
  if (!fs.existsSync(dir)) continue;
  const entries = fs.readdirSync(dir);
  const found = entries.find((name) => name.endsWith('.wasm'));
  if (found) {
    wasmPath = path.join(dir, found);
    break;
  }
}

if (!wasmPath) {
  console.error(
    `[check-wasm-size] Error: No .wasm artifact found in: ${candidateDirs.join(', ')}`,
  );
  process.exit(1);
}

const rawBuf = fs.readFileSync(wasmPath);
const gzipBuf = zlib.gzipSync(rawBuf, { level: 9 });

const rawBytes = rawBuf.byteLength;
const gzipBytes = gzipBuf.byteLength;
const toMiB = (b) => (b / (1024 * 1024)).toFixed(3);

console.log(`[check-wasm-size] Artifact: ${path.relative(process.cwd(), wasmPath)}`);
console.log(`[check-wasm-size] Raw size : ${rawBytes} bytes (${toMiB(rawBytes)} MiB)`);
console.log(`[check-wasm-size] Gzip size: ${gzipBytes} bytes (${toMiB(gzipBytes)} MiB)`);
console.log(`[check-wasm-size] Hard cap : ${HARD_LIMIT_BYTES} bytes (3.000 MiB)`);

if (gzipBytes > HARD_LIMIT_BYTES) {
  console.error(
    `[check-wasm-size] FAIL: gzip size ${gzipBytes} bytes exceeds 3 MiB limit (${HARD_LIMIT_BYTES} bytes).`,
  );
  process.exit(1);
}

if (gzipBytes > ADVISORY_LIMIT_BYTES) {
  console.warn(
    `[check-wasm-size] ADVISORY: gzip size ${gzipBytes} bytes exceeds M1 advisory budget of ${ADVISORY_LIMIT_BYTES} bytes (1.8 MiB).`,
  );
} else {
  console.log(
    `[check-wasm-size] PASS: gzip size is within both hard (3.0 MiB) and advisory (1.8 MiB) budgets.`,
  );
}
