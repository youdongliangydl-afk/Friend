// Legacy percentages must never restore a settings entry or override the fixed threshold.
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fixture, isolatedApp, repo } from './pi-desktop-fixture.mjs';

const output = resolve(process.env.FRIEND_PI_TEST_OUTPUT ?? 'output/playwright', 'early-compaction');
mkdirSync(output, { recursive: true });
const build = process.argv[2]
  ? resolve(dirname(process.argv[2]), '../Resources/app/dist-pi')
  : join(repo, 'dist-pi');
const { sourceSha256 } = JSON.parse(readFileSync(join(build, 'build-info.json'), 'utf8'));
const result = { passed: false, sourceSha256, errors: [], checks: [], screenshots: [] };

let server;
let client;
let page;
const snapshot = () => page.evaluate(() => window.friendPi.snapshot());
const button = (name) => page.getByRole('button', { name, exact: true });
const settings = () => page.getByRole('main', { name: '设置', exact: true });
const search = () => page.getByRole('combobox', { name: '搜索设置', exact: true });
const shot = async (name) => {
  await page.screenshot({ path: join(output, name + '.png'), animations: 'disabled' });
  result.screenshots.push(name + '.png');
};

async function launch() {
  ({ page } = await client.launch());
  page.on('pageerror', (error) => result.errors.push(error.message));
  await page.getByRole('textbox', { name: '输入消息', exact: true }).waitFor();
}
async function openSettings() {
  await button('设置').click();
  await settings().waitFor();
}
try {
  server = await fixture(() => '已连接');
  client = await isolatedApp(server, process.argv[2], {hidden:true});
  for (const step of ['first','restart']) {
    await launch();
    page.setDefaultTimeout(6000);
    if(step==='first')await page.evaluate(()=>window.friendPi.act({type:'settings',patch:{desktop:{earlyAutoCompaction:true,compressionProfileId:'legacy',compactionThreshold:71}}}));
    const prefs=(await snapshot()).settings.desktop??{};
    for (const key of ['compactionThreshold','earlyAutoCompaction','compressionProfileId']) assert.ok(!(key in prefs));
    await page.keyboard.press('Meta+,');
    await settings().waitFor();
    await search().fill('压缩');
    assert.equal(await page.getByRole('option',{name:/压缩模型|自动压缩阈值|手动压缩/}).count(),0);
    await search().fill('');
    await page.getByLabel('设置导航').getByText('模型服务',{exact:true}).click();
    await page.getByLabel('模型请求代理',{exact:true}).waitFor();
    assert.doesNotMatch(await settings().innerText(),/压缩设置|压缩模型|自动压缩阈值|手动压缩/);
    await shot(step);
    result.checks.push(step+': 旧版压缩偏好无效且无设置入口');
    if(step==='first') await client.closeWindow();
  }
  assert.deepEqual(server.errors, []);
  assert.deepEqual(server.blocked, []);
  assert.deepEqual(result.errors, []);
  result.passed = true;
  console.log('PASS', result.checks);
} catch (error) {
  result.errors.push(error.stack ?? String(error));
  await shot('failure').catch(() => {});
} finally {
  try {
    await client?.close();
  } catch (error) {
    result.errors.push(String(error));
    result.passed = false;
  }
  try {
    await server?.close();
  } catch (error) {
    result.errors.push(String(error));
    result.passed = false;
  }
  writeFileSync(join(output, 'result.json'), JSON.stringify(result, null, 2));
}
if (!result.passed) process.exitCode = 1;
