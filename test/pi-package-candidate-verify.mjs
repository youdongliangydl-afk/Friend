import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { constants } from 'node:fs';
import { access, mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { X509Certificate } from 'node:crypto';
import { packageIdentity } from '../scripts/pi-package-config.mjs';
import { sha256 } from '../scripts/pi-runtime.mjs';

const [path, tag, mode] = process.argv.slice(2);
if (!path || !tag || !['ad-hoc', 'local-certificate'].includes(mode)) {
  throw Error('Usage: node test/pi-package-candidate-verify.mjs <app> <candidate|--release> <ad-hoc|local-certificate>');
}
const app = resolve(path);
const release = tag === '--release';
if (release) assert.equal(mode, 'local-certificate');
const { productName, bundleId } = packageIdentity(release ? undefined : tag);
const plist = (bundle) =>
  JSON.parse(execFileSync('/usr/bin/plutil', ['-convert', 'json', '-o', '-', join(bundle, 'Contents', 'Info.plist')]));
const verify = (file, id, isApp = false) =>
  execFileSync('/usr/bin/codesign', [
    '--verify', '--strict', ...(isApp ? ['--deep'] : []),
    ...(id ? ['-R', `=identifier "${id}"`] : []), file,
  ]);
const rejectRequirement = (file, requirement) => {
  const result = spawnSync('/usr/bin/codesign', ['--verify', '--strict', '-R', '=' + requirement, file]);
  assert.equal(result.status, 3, 'Signature unexpectedly satisfied requirement: ' + requirement);
};
const inspectSignature = (file) => {
  const result = spawnSync('/usr/bin/codesign', ['--display', '--verbose=4', file], { encoding: 'utf8' });
  assert.equal(result.status, 0);
  return result.stderr;
};

async function verifyApp(bundle, expectedName, expectedId) {
  const info = plist(bundle);
  assert.equal(basename(bundle), expectedName + '.app');
  assert.equal(info.CFBundleName, expectedName);
  assert.equal(info.CFBundleDisplayName, expectedName);
  assert.equal(info.CFBundleIdentifier, expectedId);
  await access(join(bundle, 'Contents', 'MacOS', info.CFBundleExecutable), constants.X_OK);
  verify(bundle, expectedId, true);
  return info;
}

const info = await verifyApp(app, productName, bundleId);
assert.ok(info.NSMicrophoneUsageDescription && info.NSAppleEventsUsageDescription);
if (!release) rejectRequirement(app, 'identifier "dev.friend.desktop.pi"');
const frameworkDir = join(app, 'Contents', 'Frameworks');
const electronHelpers = (await readdir(frameworkDir)).filter((name) => name.endsWith('.app'));
assert.ok(electronHelpers.length >= 3);
for (const name of electronHelpers) {
  const helper = join(frameworkDir, name);
  const fields = plist(helper);
  assert.ok(name.startsWith(productName + ' Helper'));
  assert.ok(fields.CFBundleDisplayName.startsWith(productName + ' Helper'));
  assert.ok(fields.CFBundleName.startsWith(productName));
  assert.equal(fields.CFBundleIdentifier, bundleId + '.helper');
  await access(join(helper, 'Contents', 'MacOS', fields.CFBundleExecutable), constants.X_OK);
  verify(helper, bundleId + '.helper', true);
}
verify(join(frameworkDir, 'Electron Framework.framework'), undefined, true);

const resources = join(app, 'Contents', 'Resources');
const packaged = join(resources, 'app');
const dist = join(packaged, 'dist-pi');
const computerName = productName + ' Computer Use';
const computerId = bundleId + '.computer-use';
const computer = join(dist, computerName + '.app');
const computerInfo = await verifyApp(computer, computerName, computerId);
assert.equal(computerInfo.LSUIElement, true);
if (!release) rejectRequirement(computer, 'identifier "dev.friend.desktop.pi.computer-use"');
const manifestBytes = await readFile(join(dist, 'build-info.json'));
const build = JSON.parse(manifestBytes);
assert.equal(build.productName, productName);
assert.equal(build.bundleId, bundleId);
assert.equal(build.signingMode, mode);
assert.ok(Object.keys(build.runtimePackages).length > 0);
const packageJson = JSON.parse(await readFile(join(packaged, 'package.json')));
assert.equal(packageJson.productName, productName);
assert.equal(packageJson.main, 'dist-pi/main.cjs');
assert.equal(packageJson.version, info.CFBundleShortVersionString);
assert.equal(computerInfo.CFBundleShortVersionString, packageJson.version);
if (release) {
  assert.equal(build.dirty, false);
  assert.match(build.commit, /^[0-9a-f]{40}$/);
  assert.equal(packageJson.version, JSON.parse(await readFile(new URL('../package.json', import.meta.url))).version);
}
assert.equal(sha256(await readFile(join(resources, info.CFBundleIconFile))), build.sources['build/icon.icns']);
await access(join(packaged, 'licenses', 'Chromium.html'), constants.R_OK);
for (const [name, hash] of Object.entries(build.files)) {
  assert.ok(name.split('/').every((segment) => segment && segment !== '..'));
  assert.equal(sha256(await readFile(join(dist, name))), hash, name);
}
assert.ok(Object.hasOwn(build.files, 'launch.node'));
for (const source of ['src/pi/native/launch.mm', 'src/pi/renderer/index.html', 'scripts/pi-launch-build.mjs']) {
  assert.match(build.sources[source], /^[0-9a-f]{64}$/, source);
}
const launch = join(dist, 'launch.node');
assert.equal(execFileSync('/usr/bin/lipo', ['-archs', launch], { encoding: 'utf8' }).trim(),
  process.arch === 'arm64' ? 'arm64' : 'x86_64');
verify(launch, bundleId + '.launch.node');
assert.match(inspectSignature(launch), /^Signature=adhoc$/m);
for (const name of ['doro-voice', 'doro-ocr']) {
  const file = join(dist, name);
  const id = bundleId + '.' + name;
  await access(file, constants.X_OK);
  assert.ok((await readFile(file)).includes(Buffer.from(`<string>${id}</string>`)));
  // Release helpers preserve the compiler's ad-hoc identifier. Their
  // embedded Info.plist carries the stable product-scoped identifier above.
  verify(file, release ? name : id);
}
const pty = join(packaged, 'node_modules', 'node-pty', 'prebuilds', 'darwin-' + process.arch);
await access(join(pty, 'spawn-helper'), constants.X_OK);
verify(join(pty, 'spawn-helper'));
verify(join(pty, 'pty.node'));

if (mode === 'ad-hoc') {
  for (const bundle of [app, computer]) {
    const signature = inspectSignature(bundle);
    assert.match(signature, /^Signature=adhoc$/m);
    assert.doesNotMatch(signature, /^Authority=/m);
    rejectRequirement(bundle, `certificate leaf = H"${'0'.repeat(40)}"`);
  }
} else {
  const scratch = await mkdtemp(join(dirname(app), '.verify-'));
  try {
    const extract = async (bundle, label) => {
      const prefix = join(scratch, label);
      execFileSync('/usr/bin/codesign', ['--display', '--extract-certificates=' + prefix, bundle], { stdio: 'pipe' });
      return new X509Certificate(await readFile(prefix + '0'));
    };
    const appCert = await extract(app, 'app-');
    const helperCert = await extract(computer, 'helper-');
    assert.equal(appCert.fingerprint256, helperCert.fingerprint256);
    assert.equal(appCert.subject, appCert.issuer);
    for (const bundle of [app, computer]) rejectRequirement(bundle, 'anchor apple generic');
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}
console.log(JSON.stringify({
  productName, bundleId, computerId, mode,
  electronHelpers: electronHelpers.length,
  hashedFiles: Object.keys(build.files).length,
  runtimePackages: Object.keys(build.runtimePackages).length,
  sourceSha256: build.sourceSha256,
  buildInfoSha256: sha256(manifestBytes),
}, null, 2));
