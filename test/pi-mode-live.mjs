import { isolatedApp, eventually } from './pi-desktop-fixture.mjs';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { randomInt } from 'node:crypto';
const exe = process.argv[2] === 'dev' ? undefined : resolve(process.argv[2]);
const out = resolve(process.env.FRIEND_PI_TEST_OUTPUT || 'output/playwright', 'real-mode');
assert.ok(process.argv.includes('--live'));
mkdirSync(out, { recursive: true });
const { sourceSha256 } = JSON.parse(
  readFileSync(
    exe ? resolve(dirname(exe), '../Resources/app/dist-pi/build-info.json') : 'dist-pi/build-info.json',
  ),
);
const cl = await isolatedApp(undefined, exe, { live: true }),
  result = { sourceSha256, passed: false, checks: [] };
const check = (t) => result.checks.push(t);
let page;
try {
  ({ page } = await cl.launch());
  const state = () => page.evaluate(() => window.friendPi.snapshot());
  const view = (id) => page.evaluate((id) => window.friendPi.view(id), id);
  const box = () => page.getByRole('textbox', { name: '输入消息', exact: true });
  const newChat = async () => {
    const seen = new Set((await state()).sessions.map((s) => s.id));
    await page.keyboard.press('Meta+n');
    const id = await eventually(
      async () => (await state()).sessions.find((s) => !seen.has(s.id))?.id,
      'fresh',
    );
    await page.locator('[data-visible-session="' + id + '"]').waitFor();
    await box().waitFor();
    return id;
  };
  const send = async (id, text) => {
    const offset = (await view(id)).messages.length;
    await box().fill(text);
    await box().press('Enter');
    return eventually(
      async () => {
        const v = await view(id);
        if (v.session.status === 'failed') throw Error('send failed');
        return (
          v.session.status === 'idle' &&
          v.messages.slice(offset).findLast((m) => m.role === 'assistant' && m.text)?.text
        );
      },
      'answer',
      75000,
    );
  };
  await box().waitFor();

  const initial = await state();
  assert.deepEqual(
    initial.modes.map((m) => m.id).sort(),
    ['create', 'ptc', 'standard'],
    '首次启动只展示3个内置模式',
  );
  const id = await newChat();
  const code = '杉林' + randomInt(10000, 99999);
  const current = async () => (await state()).modes.find((m) => m.id === 'daily-note');
  assert.equal((await view(id)).session.agentMode, 'ptc');
  const picker = () => page.getByRole('button', { name: '切换会话模式', exact: true });
  await picker().click();
  const builtinOptions = await page
    .locator('[role="option"]:visible')
    .evaluateAll((els) => els.map((el) => el.getAttribute('data-mode')));
  assert.deepEqual([...builtinOptions].sort(), ['create', 'ptc', 'standard'], '模式选择器只展示3个内置模式');
  await page.getByRole('option', { name: /创造模式/ }).click();
  await eventually(async () => (await view(id)).session.agentMode === 'create', '切换创造模式');
  await send(
    id,
    '请直接在 Friend 中创建可复用的“札记助手”模式，ID 用 daily-note，基于标准模式，没有工具。添加一个名为“写札记”的动作，草稿为“请写一条今日札记”。模式指令要求只回复一行简短札记。不要写本地文件、执行命令或联网。',
  );
  const v1 = await current();
  assert.ok(v1 && v1.version === 1 && v1.actions[0].label === '写札记');
  assert.equal(v1.base, 'standard');
  check('从新建会话默认 PTC 切换到创造模式，真实模型创建可复用的札记助手');
  await send(
    id,
    '请直接修订刚才的同一个 daily-note 模式，保持标准基础和工具权限不变，保留写札记按钮，新增一条指令：每一篇札记开头必须加上「' +
      code +
      '」。',
  );
  const v2 = await current();
  assert.ok(v2 && v2.version === 2 && v2.prompt.includes(code));
  const calls = (await view(id)).messages.filter((m) => m.tool === 'define_mode' && !m.error);
  assert.equal(calls.length, 2);
  check('在同一会话中按新要求修订已有定义，版本从1变为2');
  await page.getByRole('tab', { name: '轨迹', exact: true }).click();
  await page.locator('.pi-trace-row').filter({ hasText: 'define_mode' }).first().waitFor();
  const rows = await page.evaluate((id) => window.friendPi.trajectory(id), id);
  assert.equal(rows.filter((row) => row.label === 'define_mode' && !row.error).length, 2);
  await page.screenshot({ path: join(out, '01-trace.png'), scale: 'css' });
  await page.getByRole('tab', { name: '对话', exact: true }).click();
  const next = await newChat();
  await picker().click();
  await page.getByRole('option', { name: /札记助手/ }).click();
  await page.locator('.mp-action').filter({ hasText: '写札记' }).first().click();
  const drafted = await box().inputValue();
  assert.ok(drafted && !drafted.includes(code));
  const response = await send(next, drafted);
  assert.ok(response.includes(code));
  check('另一个会话通过新版快捷动作生成带正确随机前缀的结果，轨迹记录两次真实定义');
  await page.screenshot({ path: join(out, '02-reuse.png'), scale: 'css' });
  result.passed = true;
} catch (e) {
  result.error = e.name;
  result.at = String(e.stack)
    .split('\n')
    .find((s) => s.includes('pi-mode-live.mjs:'))
    ?.split('mjs:')
    .pop();
  process.exitCode = 1;
} finally {
  writeFileSync(join(out, 'result.json'), JSON.stringify(result, null, 2));
  console.log(result);
  await cl.close();
}
