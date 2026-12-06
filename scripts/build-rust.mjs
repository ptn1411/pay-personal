import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, '..');
const CRATE_DIR = path.join(REPO_ROOT, 'crates', 'pay-worker');
const WORKER_BUILD_VERSION = '0.9.0';

const args = new Set(process.argv.slice(2));
const forceRebuild = args.has('--force');
const ensureClient = args.has('--ensure-client');

function buildAugmentedEnv() {
  const env = { ...process.env };
  const pathKey =
    Object.keys(env).find((k) => k.toLowerCase() === 'path') ||
    (process.platform === 'win32' ? 'Path' : 'PATH');

  const candidateBins = [];
  if (env.CARGO_HOME) {
    candidateBins.push(path.join(env.CARGO_HOME, 'bin'));
  }
  const homeDir = os.homedir() || env.HOME || env.USERPROFILE || '';
  if (homeDir) {
    candidateBins.push(path.join(homeDir, '.cargo', 'bin'));
  }
  if (process.platform === 'linux') {
    candidateBins.push('/opt/buildhome/.cargo/bin');
  }

  const currentParts = (env[pathKey] || '')
    .split(path.delimiter)
    .map((p) => p.trim())
    .filter(Boolean);
  const existingSet = new Set(currentParts);
  const merged = [
    ...candidateBins.filter((dir) => dir && fs.existsSync(dir) && !existingSet.has(dir)),
    ...currentParts,
  ];
  env[pathKey] = merged.join(path.delimiter);

  // If Ubuntu build image lacks pkg-config but has libssl-dev headers/libs, help openssl-sys locate them
  if (process.platform === 'linux' && !hasCommand('pkg-config', env)) {
    const multiarchDirs = ['/usr/lib/x86_64-linux-gnu', '/usr/lib/aarch64-linux-gnu'];
    for (const libDir of multiarchDirs) {
      if (fs.existsSync(path.join(libDir, 'libssl.so'))) {
        env.OPENSSL_DIR = env.OPENSSL_DIR || '/usr';
        env.OPENSSL_LIB_DIR = env.OPENSSL_LIB_DIR || libDir;
        env.OPENSSL_INCLUDE_DIR = env.OPENSSL_INCLUDE_DIR || '/usr/include';
        break;
      }
    }
  }

  return env;
}

function hasCommand(cmd, env) {
  const bin = process.platform === 'win32' && !cmd.endsWith('.exe') ? `${cmd}.exe` : cmd;
  const probe = spawnSync(bin, ['--version'], {
    env,
    stdio: 'ignore',
    shell: false,
  });
  return probe.status === 0;
}

function runStep(cmd, cmdArgs, options = {}) {
  const res = spawnSync(cmd, cmdArgs, {
    cwd: options.cwd || REPO_ROOT,
    env: options.env,
    stdio: options.stdio || 'inherit',
    shell: Boolean(options.shell),
  });
  if (res.error) {
    console.error(`[build-rust] Failed to launch ${cmd}: ${res.error.message}`);
    process.exit(1);
  }
  if (res.status !== 0) {
    process.exit(res.status || 1);
  }
}

function getLatestMtimeMs(targetPath) {
  if (!fs.existsSync(targetPath)) return 0;
  const st = fs.statSync(targetPath);
  if (!st.isDirectory()) return st.mtimeMs;
  let maxMs = st.mtimeMs;
  for (const entry of fs.readdirSync(targetPath, { withFileTypes: true })) {
    const childPath = path.join(targetPath, entry.name);
    const childMs = entry.isDirectory()
      ? getLatestMtimeMs(childPath)
      : fs.statSync(childPath).mtimeMs;
    if (childMs > maxMs) maxMs = childMs;
  }
  return maxMs;
}

function isWasmOutputUpToDate() {
  const shimPath = path.join(CRATE_DIR, 'build', 'worker', 'shim.mjs');
  const wasmPath = path.join(CRATE_DIR, 'build', 'index_bg.wasm');
  if (!fs.existsSync(shimPath) || !fs.existsSync(wasmPath)) {
    return false;
  }
  const outputMtime = Math.min(fs.statSync(shimPath).mtimeMs, fs.statSync(wasmPath).mtimeMs);
  const inputPaths = [
    path.join(REPO_ROOT, 'Cargo.toml'),
    path.join(REPO_ROOT, 'Cargo.lock'),
    path.join(REPO_ROOT, 'crates', 'pay-core', 'Cargo.toml'),
    path.join(REPO_ROOT, 'crates', 'pay-core', 'src'),
    path.join(CRATE_DIR, 'Cargo.toml'),
    path.join(CRATE_DIR, 'src'),
  ];
  const latestSourceMtime = Math.max(...inputPaths.map(getLatestMtimeMs));
  return outputMtime >= latestSourceMtime;
}

let env = buildAugmentedEnv();

if (ensureClient) {
  const clientIndex = path.join(REPO_ROOT, 'dist', 'client', 'index.html');
  if (!fs.existsSync(clientIndex)) {
    console.log('[build-rust] Building client assets first (`pnpm run build:client`)...');
    runStep('pnpm', ['run', 'build:client'], { cwd: REPO_ROOT, env, shell: process.platform === 'win32' });
  }
}

if (!forceRebuild && isWasmOutputUpToDate()) {
  console.log('[build-rust] Up-to-date Wasm bundle found — skipping redundant rebuild.');
  process.exit(0);
}

// 1. Ensure Rust / Cargo toolchain is available (e.g., on Cloudflare Workers Builds CI)
if (!hasCommand('cargo', env)) {
  if (process.platform === 'win32') {
    console.error('[build-rust] `cargo` is not installed or missing from PATH. Install Rust via https://rustup.rs/.');
    process.exit(1);
  }
  console.log('[build-rust] `cargo` not found. Bootstrapping minimal Rust toolchain via rustup...');
  runStep(
    'sh',
    [
      '-lc',
      'curl --proto "=https" --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y --profile minimal --default-toolchain stable --target wasm32-unknown-unknown',
    ],
    { cwd: REPO_ROOT, env },
  );
  env = buildAugmentedEnv();
  if (!hasCommand('cargo', env)) {
    console.error('[build-rust] `cargo` still unavailable after rustup bootstrap.');
    process.exit(1);
  }
}

// 2. Ensure wasm32-unknown-unknown target is installed
if (hasCommand('rustup', env)) {
  const rustupBin = process.platform === 'win32' ? 'rustup.exe' : 'rustup';
  const targetsRes = spawnSync(rustupBin, ['target', 'list', '--installed'], {
    env,
    encoding: 'utf8',
  });
  const installedTargets = (targetsRes.stdout || '').split(/\r?\n/).map((s) => s.trim());
  if (!installedTargets.includes('wasm32-unknown-unknown')) {
    console.log('[build-rust] Adding Rust target wasm32-unknown-unknown...');
    runStep(rustupBin, ['target', 'add', 'wasm32-unknown-unknown'], { cwd: REPO_ROOT, env });
  }
}

// 3. Ensure worker-build is installed (try fast prebuilt binary via cargo-binstall first on Unix)
const workerBuildBin = process.platform === 'win32' ? 'worker-build.exe' : 'worker-build';
if (!hasCommand('worker-build', env)) {
  if (process.platform !== 'win32') {
    console.log(`[build-rust] worker-build not found. Attempting fast install of v${WORKER_BUILD_VERSION}...`);
    const binstallCmd = [
      'if ! command -v cargo-binstall >/dev/null 2>&1; then',
      '  curl -L --proto "=https" --tlsv1.2 -sSf https://raw.githubusercontent.com/cargo-bins/cargo-binstall/main/install-from-binstall-release.sh | bash;',
      'fi;',
      `cargo-binstall --no-confirm --locked worker-build@${WORKER_BUILD_VERSION}`,
    ].join(' ');
    spawnSync('sh', ['-lc', binstallCmd], { cwd: REPO_ROOT, env, stdio: 'inherit' });
    env = buildAugmentedEnv();
  }

  if (!hasCommand('worker-build', env)) {
    console.log(`[build-rust] Installing worker-build v${WORKER_BUILD_VERSION} from source via cargo install...`);
    const cargoBin = process.platform === 'win32' ? 'cargo.exe' : 'cargo';
    runStep(
      cargoBin,
      ['install', '--locked', 'worker-build', '--version', WORKER_BUILD_VERSION],
      { cwd: REPO_ROOT, env },
    );
    env = buildAugmentedEnv();
  }
}

// 4. Compile & bundle Rust Worker WASM
console.log('[build-rust] Running `worker-build --release`...');
runStep(workerBuildBin, ['--release'], { cwd: CRATE_DIR, env });
