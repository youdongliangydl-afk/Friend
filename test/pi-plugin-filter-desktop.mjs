import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { eventually, fixture, isolatedApp, repo } from './pi-desktop-fixture.mjs';

const exe = process.argv[2];
const out = resolve(process.env.FRIEND_PI_TEST_OUTPUT || 'output/playwright', 'plugin-filter');
const build = exe ? resolve(dirname(exe), '../Resources/app/dist-pi') : join(repo, 'dist-pi');
mkdirSync(out, { recursive: true });
const proof = { sourceSha256: null, passed: false, checks: [], errors: [], screenshots: [] };
let endpoint;
let client;
try {
  proof.sourceSha256 = JSON.parse(readFileSync(join(build, 'build-info.json'))).sourceSha256;
  endpoint = await fixture(() => '测试回复。');
  client = await isolatedApp(endpoint, exe, { hidden: true });
  const { app, page } = await client.launch();
  page.on('pageerror', (e) => proof.errors.push(e.message));
  await page.getByRole('textbox', { name: '输入消息', exact: true }).first().waitFor();
  const act = (action) => page.evaluate((value) => window.friendPi.act(value), action);
  const state = () => page.evaluate(() => window.friendPi.snapshot());
  const source = join(client.root, 'fixture-filter');
  mkdirSync(source);
  const skillFile = join(source, 'SKILL.md');
  writeFileSync(
    skillFile,
    '---\nname: fixture-filter\ndescription: Filter test skill\n---\nFixture instructions.\n',
  );
  await app.evaluate(({ dialog }, path) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] });
  }, skillFile);
  await act({ type: 'resource', op: 'installSkill' });
  await act({
    type: 'resource',
    op: 'saveMcp',
    value: JSON.stringify({
      mcpServers: {
        'fixture-filter-mcp': {
          command: process.execPath,
          args: [join(repo, 'test/pi-mcp-fixture-server.mjs')],
          readOnlyTools: ['search_issues'],
        },
      },
    }),
  });
  const button = (name) => page.getByRole('button', { name, exact: true });
  const skill = page.getByRole('switch', { name: '启用插件 fixture-filter', exact: true });
  const mcp = page.getByRole('switch', { name: '启用插件 fixture-filter-mcp', exact: true });
  await button('个人助理').click();
  const owner = (await state()).assistantId;
  await page.keyboard.press('Meta+Comma');
  await button('助理工具').click();
  await button('插件').click();
  const search = page.getByRole('searchbox', { name: '搜索插件' });
  const status = page.getByRole('combobox', { name: '按状态筛选插件' });
  const policy = async () => (await state()).sessions.find((s) => s.id === owner).assistantPluginPolicy;
  await page.locator('.pia-plugin-settings').getByRole('button',{name:'技能',exact:true}).click();
  assert.equal(await skill.count(), 1);
  assert.equal(await mcp.count(), 0);
  await page.locator('.pia-plugin-settings').getByRole('button',{name:'MCP',exact:true}).click();
  assert.equal(await skill.count(), 0);
  assert.equal(await mcp.count(), 1);
  await page.locator('.pia-plugin-settings').getByRole('button',{name:'全部',exact:true}).click();
  await search.fill('filter test skill');
  assert.equal(await skill.count(), 1);
  assert.equal(await mcp.count(), 0);
  await status.selectOption('enabled');
  assert.equal(await skill.count(), 0);
  await page.getByText('没有匹配的插件', { exact: true }).waitFor();
  await status.selectOption('default');
  assert.equal(await skill.count(), 1);
  proof.checks.push('类型、说明搜索与状态筛选组合');
  await status.selectOption('all');
  await skill.click();
  await eventually(
    async () => (await policy())?.skills?.['fixture-filter'] === true && (await skill.isEnabled()),
    '插件启用保存',
  );
  await status.selectOption('enabled');
  assert.equal(await skill.count(), 1);
  await status.selectOption('default');
  assert.equal(await skill.count(), 0);
  await status.selectOption('enabled');
  await button('查看插件 fixture-filter 详情').click();
  await button('恢复默认').click();
  await eventually(
    async () => (await policy())?.skills?.['fixture-filter'] === undefined && (await skill.count()) === 0,
    '恢复默认后离开启用列表',
  );
  await status.selectOption('default');
  assert.equal(await skill.count(), 1);
  if (await button('查看插件 fixture-filter 详情').count())
    await button('查看插件 fixture-filter 详情').click();
  else assert.equal(await button('收起插件 fixture-filter 详情').count(), 1);
  await button('为助理和任务禁用').click();
  await eventually(
    async () => (await policy())?.skills?.['fixture-filter'] === false && (await skill.count()) === 0,
    '禁用后离开默认列表',
  );
  await status.selectOption('disabled');
  assert.equal(await skill.count(), 1);
  proof.checks.push('启用、禁用和恢复默认后列表随策略变化');
  await act({ type: 'settings', patch: { desktop: { theme: 'dark' } } });
  await eventually(async () => (await state()).settings.desktop?.theme === 'dark', '深色主题');
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(670, 560));
  await search.focus();
  await page.keyboard.press('ControlOrMeta+A');
  await page.keyboard.type('fixture-filter');
  assert.equal(await search.inputValue(), 'fixture-filter');
  await status.focus();
  await page.keyboard.press('Home');
  await eventually(async () => (await status.inputValue()) === 'all', '键盘选择全部状态');
  const detail = (await button('查看插件 fixture-filter 详情').count())
    ? button('查看插件 fixture-filter 详情')
    : button('收起插件 fixture-filter 详情');
  await detail.focus();
  await page.keyboard.press('Enter');
  assert.equal(
    await page.locator('.pia-plugin-settings').evaluate((el) => el.scrollWidth <= el.clientWidth + 1),
    true,
    '窄窗内容不应横向溢出',
  );
  const screenshot = join(out, 'narrow-dark.png');
  await page.screenshot({ path: screenshot, animations: 'disabled' });
  proof.screenshots.push(screenshot);
  proof.checks.push('窄窗、深色主题与键盘操作');
  assert.deepEqual(endpoint.errors, []);
  assert.deepEqual(endpoint.blocked, []);
  assert.deepEqual(proof.errors, []);
  proof.passed = true;
} catch (error) {
  proof.errors.push(String(error));
  throw error;
} finally {
  writeFileSync(join(out, 'result.json'), JSON.stringify(proof, null, 2) + '\n');
  if (client) await client.close();
  if (endpoint) await endpoint.close();
}
