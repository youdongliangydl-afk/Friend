// Verifies the signed application identity and a real read-only LaunchServices round trip.
// Never opens a user's windows, requests an OS permission or captures a screen.
import { isolatedApp, fixture, tool, textOf, eventually, repo, toolNames } from './pi-desktop-fixture.mjs';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve, join, dirname } from 'node:path';
import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
const exe = process.argv[2];
const out = join(process.env.FRIEND_PI_TEST_OUTPUT ?? join(repo, 'output/playwright'), 'computer-use');
mkdirSync(out, { recursive: true });
const dist = exe ? resolve(dirname(exe), '../Resources/app/dist-pi') : join(repo, 'dist-pi');
const result = {
  sourceSha256: JSON.parse(readFileSync(join(dist, 'build-info.json'))).sourceSha256,
  passed: false,
  checks: [],
};
let apps,
  delivery = '';
const server = await fixture((body) => {
  assert.ok(toolNames(body).includes('mac_apps') && toolNames(body).includes('mac_input'));
  const reply = body.messages.findLast((m) => m.role === 'tool' && m.tool_call_id === 'discovery');
  if (!reply) return tool('mac_apps', { query: 'com.apple.calculator' }, 'discovery');
  delivery = textOf(reply);
  try {
    apps = JSON.parse(delivery).result.apps;
  } catch {}
  return '已检查应用列表。';
});
const client = await isolatedApp(server, exe);
try {
  if (exe) {
    const helper = join(dist, 'Friend Computer Use.app');
    execFileSync('/usr/bin/codesign', ['--verify', '--deep', '--strict', helper]);
    const key = (name) =>
      execFileSync('/usr/bin/plutil', ['-extract', name, 'raw', join(helper, 'Contents/Info.plist')], {
        encoding: 'utf8',
      }).trim();
    assert.equal(key('CFBundleIdentifier'), 'dev.friend.desktop.pi.computer-use');
    assert.equal(key('CFBundleDisplayName'), 'Friend Computer Use');
    result.checks.push('独立签名、应用名称和固定授权标识已核实');
  }
  const { page } = await client.launch();
  await page.getByRole('button', { name: 'Doro助理', exact: true }).click();
  await page.locator('.pi-manager-chat').waitFor();
  const ownerId = await eventually(
    async () => page.evaluate(async () => (await window.friendPi.snapshot()).assistantId),
    'Doro',
  );
  const change = (action, patch) =>
    page.evaluate((req) => window.friendPi.doroMac(req), { ownerId, action, patch });
  const state = await change('save', { control: 'read' });
  result.accessibility = state.accessibility;
  result.screenCapture = state.screenCapture;
  assert.equal(state.policy.visual, false);
  const input = page.getByRole('textbox', { name: '输入消息', exact: true });
  await input.fill('只查找已安装的系统计算器，不要打开或操作。');
  await input.press('Enter');
  await eventually(() => delivery, '未收到本机应用清单', 30000);
  assert.ok(
    apps?.some((a) => a.bundleId === 'com.apple.calculator'),
    delivery.slice(0, 140),
  );
  assert.ok(apps.every((a) => !('path' in a)));
  result.checks.push('Doro 查询系统应用，工具回执包含计算器，无路径、无执行');
  await change('halt');
  assert.ok((await change('read')).paused);
  result.checks.push('暂停后保持暂停');
  result.passed = true;
} catch (e) {
  result.error = String(e).slice(0, 220);
  throw e;
} finally {
  writeFileSync(join(out, 'result.json'), JSON.stringify(result, null, 2));
  await client.close();
  await server.close();
}
