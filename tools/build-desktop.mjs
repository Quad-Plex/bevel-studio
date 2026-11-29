/**
 * Build the portable desktop artifacts:
 *   linux   -> dist-desktop/Bevel-Studio-<version>-linux-x86_64.AppImage
 *   windows -> dist-desktop/Bevel-Studio-<version>-windows-x86_64.exe
 *
 * On Linux, `windows` cross-compiles with cargo-xwin. On Windows, `windows`
 * builds natively. Linux AppImages must be built on Linux.
 *
 *   npm run desktop:linux
 *   npm run desktop:windows
 *   npm run desktop:all
 */
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
if (Number(process.versions.node.split('.')[0]) < 26) {
  console.error(`Node 26+ required (found ${process.version}). Run: nvm use 26`);
  process.exit(1);
}
const config = JSON.parse(readFileSync(join(root, 'src-tauri', 'tauri.conf.json'), 'utf8'));
const version = config.version;
const product = 'Bevel-Studio';
const outDir = join(root, 'dist-desktop');
const host =
  process.platform === 'win32' ? 'windows' : process.platform === 'linux' ? 'linux' : 'other';
const requested = process.argv[2] ?? (host === 'other' ? 'linux' : host);

if (!['linux', 'windows', 'all'].includes(requested)) {
  console.error('usage: node tools/build-desktop.mjs [linux|windows|all]');
  process.exit(2);
}

const targets = requested === 'all' ? ['linux', 'windows'] : [requested];
const env = {
  ...process.env,
  PATH: [join(homedir(), '.cargo', 'bin'), process.env.PATH].filter(Boolean).join(delimiter),
};

if (process.platform === 'win32') {
  // Native MSVC links the CRT dynamically by default. Force the static CRT so
  // the single portable exe does not need the VC++ redistributable. cargo-xwin
  // already links the static CRT for the Linux cross-build.
  const staticCrt = '-C target-feature=+crt-static';
  env.RUSTFLAGS = process.env.RUSTFLAGS ? `${process.env.RUSTFLAGS} ${staticCrt}` : staticCrt;
}

function run(label, args) {
  console.log(`\n> ${label}`);
  const result = spawnSync(
    process.platform === 'win32' ? 'npm.cmd' : 'npm',
    ['run', 'tauri', '--', ...args],
    // Windows cannot execute a .cmd file without a shell.
    { cwd: root, env, stdio: 'inherit', shell: process.platform === 'win32' },
  );
  if (result.error) {
    console.error(result.error.message);
    process.exit(1);
  }
  if (result.status !== 0) process.exit(result.status ?? 1);
}

function firstFile(dir, predicate) {
  if (!existsSync(dir)) return null;
  const name = readdirSync(dir).find(predicate);
  return name ? join(dir, name) : null;
}

function findExe(dir) {
  for (const name of ['app.exe', 'Bevel Studio.exe', 'bevel-studio.exe']) {
    const candidate = join(dir, name);
    if (existsSync(candidate)) return candidate;
  }
  const candidate = firstFile(dir, (name) => name.endsWith('.exe') && !name.endsWith('-setup.exe'));
  if (!candidate) throw new Error(`No Windows executable found in ${dir}`);
  return candidate;
}

function stage(source, name, mode) {
  mkdirSync(outDir, { recursive: true });
  const dest = join(outDir, `${product}-${version}-${name}`);
  copyFileSync(source, dest);
  if (mode !== undefined) chmodSync(dest, mode);
  console.log(`\nPortable artifact: ${dest}`);
}

function requireLinuxDeps() {
  if (process.platform !== 'linux') return;
  const probe = spawnSync('pkg-config', ['--exists', 'webkit2gtk-4.1']);
  if (probe.status !== 0) {
    console.error(
      'Missing webkit2gtk-4.1. Install the Tauri Linux dependencies first:\n' +
        '  sudo apt-get install libwebkit2gtk-4.1-dev libgtk-3-dev ' +
        'libayatana-appindicator3-dev librsvg2-dev patchelf',
    );
    process.exit(1);
  }
}

function buildLinux() {
  if (process.platform !== 'linux') {
    throw new Error('Linux AppImages can only be built on Linux.');
  }
  requireLinuxDeps();
  run('Build Linux AppImage', ['build', '--bundles', 'appimage']);
  const dir = join(root, 'src-tauri', 'target', 'release', 'bundle', 'appimage');
  const appImage = firstFile(dir, (name) => name.endsWith('.AppImage') && name.includes(version));
  if (!appImage) throw new Error(`No AppImage found in ${dir}`);
  stage(appImage, 'linux-x86_64.AppImage', 0o755);
}

function buildWindows() {
  if (process.platform === 'win32') {
    run('Build Windows portable exe', ['build', '--no-bundle']);
    stage(findExe(join(root, 'src-tauri', 'target', 'release')), 'windows-x86_64.exe');
    return;
  }

  if (process.platform !== 'linux') {
    throw new Error('Windows cross-builds are only wired up on Linux.');
  }

  const probe = spawnSync('cargo', ['xwin', '--version'], { env, stdio: 'ignore' });
  if (probe.status !== 0) {
    console.error(
      'cargo-xwin is missing. Install the Windows cross-build tools with:\n' +
        '  rustup target add x86_64-pc-windows-msvc\n' +
        '  sudo apt-get install clang lld llvm\n' +
        '  cargo install --locked cargo-xwin',
    );
    process.exit(1);
  }
  for (const tool of ['clang', 'lld-link']) {
    const check = spawnSync(tool, ['--version'], { env, stdio: 'ignore' });
    if (check.error || check.status !== 0) {
      console.error(
        `Missing ${tool}. Install the Windows cross-build tools with:\n` +
          '  sudo apt-get install clang lld llvm',
      );
      process.exit(1);
    }
  }

  run('Cross-build Windows portable exe', [
    'build',
    '--runner',
    'cargo-xwin',
    '--target',
    'x86_64-pc-windows-msvc',
    '--no-bundle',
  ]);
  const dir = join(root, 'src-tauri', 'target', 'x86_64-pc-windows-msvc', 'release');
  stage(findExe(dir), 'windows-x86_64.exe');
}

for (const target of targets) {
  if (target === 'linux') buildLinux();
  if (target === 'windows') buildWindows();
}
