import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync, realpathSync } from 'node:fs';
import { basename, isAbsolute, join } from 'node:path';
import { isolatedApp } from './pi-desktop-fixture.mjs';

// Usage: node test/pi-mac-bridge-package.mjs /absolute/path/to/Friend-Pi-<candidate>.app
// Only the signed candidate's status request runs. No model, input, target windows or permission prompts.
assert.equal(process.platform, 'darwin');
assert.ok(process.argv.length === 3 && isAbsolute(process.argv[2]) && process.argv[2].endsWith('.app'),
  '请指定签名候选 .app 的绝对路径。');
const bundle = realpathSync(process.argv[2]);
const product = basename(bundle, '.app');
const candidate = /^Friend-Pi-([a-z0-9]+(?:-[a-z0-9]+)*)$/.exec(product);
assert.ok(candidate, '仅使用名称和标识独立的验收候选包。');
const expectedId = 'dev.friend.desktop.pi.candidate.' + candidate[1];

function plist(path) {
  return JSON.parse(execFileSync('/usr/bin/plutil', ['-convert', 'json', '-o', '-', join(path, 'Contents', 'Info.plist')],
    { encoding: 'utf8' }));
}
function rejectQuarantine(path) {
  const attrs = execFileSync('/usr/bin/xattr', [path], { encoding: 'utf8' }).trim().split('\n');
  assert.ok(!attrs.includes('com.apple.quarantine'), '候选包带有隔离标记，停止启动验收。');
}
function verify(path, identifier) {
  rejectQuarantine(path);
  execFileSync('/usr/bin/codesign', ['--verify', '--deep', '--strict', '-R', `=identifier "${identifier}"`, path],
    { stdio: 'pipe' });
  const signature = spawnSync('/usr/bin/codesign', ['-d', '--verbose=4', path], { encoding: 'utf8' });
  assert.equal(signature.status, 0);
  assert.match(signature.stderr, /^Authority=.+$/m, '只读桥接验证需要有签名证书的候选，不接受 ad-hoc 签名。');
  const info = plist(path);
  assert.equal(info.CFBundleIdentifier, identifier);
  assert.equal(typeof info.CFBundleExecutable, 'string');
  assert.equal(basename(info.CFBundleExecutable), info.CFBundleExecutable);
  rejectQuarantine(join(path, 'Contents', 'MacOS', info.CFBundleExecutable));
  return info;
}

const outer = verify(bundle, expectedId);
const resources = join(bundle, 'Contents', 'Resources', 'app', 'dist-pi');
const build = JSON.parse(readFileSync(join(resources, 'build-info.json'), 'utf8'));
assert.equal(build.productName, product);
assert.equal(build.bundleId, expectedId);
assert.match(build.sourceSha256, /^[a-f0-9]{64}$/);
const helperId = expectedId + '.computer-use';
const helper = verify(join(resources, `${product} Computer Use.app`), helperId);
assert.equal(helper.LSUIElement, true);

// No listening HTTP service and no configured model. Playwright uses the local Electron process.
const client = await isolatedApp({ origin: 'http://127.0.0.1:9' },
  join(bundle, 'Contents', 'MacOS', outer.CFBundleExecutable),
  { hidden: true, environmentModel: false, profileName: product });
try {
  const { app, page } = await client.launch();
  const hidden = () => app.evaluate(({ app, BrowserWindow }) => ({
    packaged: app.isPackaged,
    profile: app.getPath('userData'),
    executable: app.getPath('exe'),
    windowsHidden: BrowserWindow.getAllWindows().every(window => !window.isVisible() && !window.isFocused()),
  }));
  const before = await hidden();
  assert.equal(before.packaged, true);
  assert.equal(before.windowsHidden, true);
  assert.equal(before.profile, client.data);
  assert.equal(realpathSync(before.executable), realpathSync(join(bundle, 'Contents', 'MacOS', outer.CFBundleExecutable)));
  const state = await page.evaluate(async () => {
    const { id } = await window.friendPi.act({ type: 'assistant' });
    return window.friendPi.doroMac({ ownerId: id, action: 'read' });
  });
  assert.deepEqual(state.authenticatedBridge, { helperId }, '须由通过原生签名校验的子应用返回状态。');
  assert.deepEqual(state.policy, { control: 'off', mail: 'off', visual: false });
  const preflight = {};
  for (const key of ['accessibility', 'inputMonitoring', 'inputPosting', 'screenCapture', 'virtualPointer']) {
    assert.equal(typeof state[key], 'boolean', `缺少 ${key} 状态`);
    preflight[key] = state[key];
  }
  assert.equal((await hidden()).windowsHidden, true);
  console.log(JSON.stringify({
    passed: true, sourceSha256: build.sourceSha256, hostId: expectedId, helperId,
    signedBridgeRoundTrip: true, candidateWindowsHidden: true, preflight,
  }, null, 2));
} finally {
  await client.close();
}
