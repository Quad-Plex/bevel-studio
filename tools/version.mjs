/**
 * Keep the release version in sync across the manifests.
 *
 *   npm run version:set -- 0.9.0
 *   npm run version:check -- 0.9.0
 *
 * The version is duplicated by npm, Cargo and Tauri; the release workflow
 * refuses to build when these disagree.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
// Semver without build metadata: leading zeros and empty prerelease
// identifiers are rejected before any manifest is written.
const VERSION =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?$/;

const paths = {
  package: join(root, 'package.json'),
  lock: join(root, 'package-lock.json'),
  tauri: join(root, 'src-tauri', 'tauri.conf.json'),
  cargo: join(root, 'src-tauri', 'Cargo.toml'),
  cargoLock: join(root, 'src-tauri', 'Cargo.lock'),
};

function fail(message) {
  console.error(message);
  process.exit(1);
}

function readJson(path) {
  return JSON.parse(readFileSync(path, 'utf8'));
}

function writeJson(path, value) {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

function readCargoVersion(path) {
  const text = readFileSync(path, 'utf8');
  const match = text.match(/^version = "([^"]+)"/m);
  if (!match) fail(`Could not find the package version in ${path}`);
  return match[1];
}

function readCargoLockVersion(path) {
  const text = readFileSync(path, 'utf8');
  const match = text.match(/\[\[package\]\]\nname = "app"\nversion = "([^"]+)"/);
  if (!match) fail(`Could not find the app package in ${path}`);
  return match[1];
}

function setCargoVersion(path, version) {
  const text = readFileSync(path, 'utf8');
  const versionLine = /^version = "[^"]+"/m;
  if (!versionLine.test(text)) fail(`Could not find the package version in ${path}`);
  writeFileSync(path, text.replace(versionLine, `version = "${version}"`));
}

function setCargoLockVersion(path, version) {
  const text = readFileSync(path, 'utf8');
  const appPackage = /(\[\[package\]\]\nname = "app"\nversion = ")[^"]+(")/;
  if (!appPackage.test(text)) fail(`Could not find the app package in ${path}`);
  writeFileSync(path, text.replace(appPackage, `$1${version}$2`));
}

/** Fail before any write if one of the Cargo files no longer has the expected shape. */
function assertCargoFiles() {
  if (!/^version = "[^"]+"/m.test(readFileSync(paths.cargo, 'utf8'))) {
    fail(`Could not find the package version in ${paths.cargo}`);
  }
  if (!/(\[\[package\]\]\nname = "app"\nversion = ")[^"]+(")/.test(readFileSync(paths.cargoLock, 'utf8'))) {
    fail(`Could not find the app package in ${paths.cargoLock}`);
  }
}

function versions() {
  const pkg = readJson(paths.package);
  const lock = readJson(paths.lock);
  const tauri = readJson(paths.tauri);
  return {
    'package.json': pkg.version,
    'package-lock.json': lock.version,
    'package-lock.json (root package)': lock.packages?.['']?.version,
    'src-tauri/tauri.conf.json': tauri.version,
    'src-tauri/Cargo.toml': readCargoVersion(paths.cargo),
    'src-tauri/Cargo.lock': readCargoLockVersion(paths.cargoLock),
  };
}

function setVersion(version) {
  assertCargoFiles();
  const pkg = readJson(paths.package);
  pkg.version = version;
  writeJson(paths.package, pkg);

  const lock = readJson(paths.lock);
  lock.version = version;
  if (lock.packages?.['']) lock.packages[''].version = version;
  writeJson(paths.lock, lock);

  const tauri = readJson(paths.tauri);
  tauri.version = version;
  writeJson(paths.tauri, tauri);

  setCargoVersion(paths.cargo, version);
  setCargoLockVersion(paths.cargoLock, version);
  console.log(`Set version ${version} in package.json, package-lock.json, tauri.conf.json, Cargo.toml and Cargo.lock.`);
}

function checkVersion(expected) {
  const found = versions();
  const mismatches = Object.entries(found).filter(([, value]) => value !== expected);
  if (mismatches.length > 0) {
    for (const [file, value] of mismatches) {
      console.error(`${file}: ${value ?? 'missing'} (expected ${expected})`);
    }
    fail(`Version mismatch. Run: npm run version:set -- ${expected}`);
  }
  console.log(`Version ${expected} matches all manifests.`);
}

let [command, version] = process.argv.slice(2);
if (command !== 'set' && command !== 'check') {
  fail('usage: node tools/version.mjs <set|check> [version]');
}
if (command === 'set' && !version) {
  fail('usage: node tools/version.mjs set <version>');
}
if (command === 'check' && !version) {
  version = readJson(paths.package).version;
}
if (!VERSION.test(version)) {
  fail(`Invalid version "${version}". Use x.y.z or x.y.z-prerelease, without a leading v.`);
}

if (command === 'set') setVersion(version);
else checkVersion(version);
