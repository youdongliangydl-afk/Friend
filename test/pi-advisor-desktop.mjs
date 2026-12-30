// Two separate SSE providers, real Pi workers, and a restart of the same isolated desktop.
import assert from 'node:assert/strict';
import { enterPersonal, openAdvisorList } from './pi-model-picker-fixture.mjs';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import {
  fixture,
  isolatedApp,
  repo,
  lastUser,
  toolNames,
  tool,
  eventually,
  deferred,
} from './pi-desktop-fixture.mjs';
const exe = process.argv[2];
const out = resolve(process.env.FRIEND_PI_TEST_OUTPUT ?? 'output/playwright', 'advisor');
mkdirSync(out, { recursive: true });
const base = exe ? resolve(dirname(exe), '../Resources/app/dist-pi') : join(repo, 'dist-pi');
const { sourceSha256 } = JSON.parse(readFileSync(join(base, 'build-info.json')));
const proof = { sourceSha256, packaged: !!exe, passed: false, errors: [], screenshots: [], checks: [] };
const correction = 'A2 联调尚未完成，请注明待办人是小周。';
const original = '复核发布清单。A1 设计已完成，A2 联调交给小周，尚未完成。';
const hold = deferred();
const primary = await fixture((body, i) => {
  const ask = lastUser(body);
  if (ask.includes('启动基线')) return '已记录核对要求。';
  if (body.messages.at(-1).role === 'tool') {
    assert.ok(body.messages.at(-1).content.includes(correction), '主模型未收到顾问建议');
    return '已完成 1 项。A2 联调仍待小周处理。';
  }
  if (ask.includes('请咨询顾问'))
    return tool('consult_advisor', { question: '如何准确描述 A2 的进度？' }, 'review-' + i);
  if (ask.includes('用一句话')) return '清单持续更新中。';
  if (ask.includes('汇总剩余')) return '初稿还缺负责人。';
  if (JSON.stringify(body.messages).includes('发布负责人是小陈')) return '发布负责人是小陈，待确认。';
  return '已收到。';
});
const reviewer = await fixture((body) => {
  if (lastUser(body) === 'Reply with OK.') return 'OK';
  if (JSON.stringify(body.messages).includes('保留测试'))
    return { content: '{"status":"clear"}', hold: hold.promise };
  if (JSON.stringify(body.messages).includes('用一句话')) return '{"status":"clear"}';
  return JSON.stringify({ status: 'advice', advice: correction });
}, 'Friend-Review');
const client = await isolatedApp(primary, exe, { hidden: true });
let app, page;
const input = () => page.getByRole('textbox', { name: '输入消息', exact: true });
const b = (name) => page.getByRole('button', { name, exact: true });
const snap = () => page.evaluate(() => window.friendPi.snapshot());
const act = (a) => page.evaluate((a) => window.friendPi.act(a), a);
const view = (id) => page.evaluate((id) => window.friendPi.view(id), id);
const shot = async (name) => {
  await page.screenshot({ path: join(out, name + '.png'), animations: 'disabled', scale: 'css' });
  proof.screenshots.push(name + '.png');
};
const launch = async () => {
  ({ app, page } = await client.launch());
  page.on('pageerror', (e) => proof.errors.push(e.message));
  page.setDefaultTimeout(20000);
  await input().waitFor();
};
async function send(text) {
  await input().fill(text);
  await input().press('Enter');
}
async function waitTurn(id, n) {
  return eventually(
    async () => {
      const v = await view(id);
      assert.notEqual(v.session.status, 'failed', v.session.error);
      return v.session.status === 'idle' && v.messages.filter((m) => m.role === 'user').length === n && v;
    },
    '未完成目标轮次 ' + n,
    45000,
  );
}
async function prefs(key, value) {
  await eventually(async () => (await snap()).settings.desktop?.[key] === value, key + ' 未保存');
}
const select = async (label, key, value) => {
  await page.getByRole('combobox', { name: label, exact: true }).selectOption(value);
  await prefs(key, value);
};
async function settings() {
  await page.keyboard.press('Meta+Comma');
  await b('顾问').click();
  await page.locator('select[aria-label="默认顾问模型"]').waitFor();
}
const back = async () => {
  await b('关闭设置').click();
  await input().waitFor();
};
const pick = () => openAdvisorList(page);
const opt = (label) => page.locator('.pi-advisor-options button').filter({ hasText: label });
const reviewCalls = () => reviewer.requests.filter((r) => lastUser(r.body) !== 'Reply with OK.');
try {
  await launch();
  const first = (await snap()).sessions.find((s) => s.kind === 'chat').id;
  await send('启动基线，记录这场活动。');
  await waitTurn(first, 1);
  assert.ok(!toolNames(primary.requests[0].body).includes('consult_advisor'));
  await act({
    type: 'model',
    op: 'testAndSave',
    model: 'Friend-Review',
    thinkingMode: 'reasoning-effort',
    reasoningEffort: 'medium',
    baseUrl: reviewer.origin + '/v1',
    apiKey: 'friend-pi-desktop-fixture-key',
    provider: 'openai-compatible',
    api: 'openai-completions',
  });
  const profile = (await snap()).settings.profiles.find((p) => p.model === 'Friend-Review');
  assert.equal(profile.status, 'passed');
  await settings();
  const mode = page.locator('select[aria-label="顾问介入方式"]');
  assert.equal(await mode.inputValue(), 'demand');
  assert.equal(await page.locator('select[aria-label="默认顾问模型"]').inputValue(), '');
  assert.equal(await page.locator('input[aria-label="单次咨询超时"]').inputValue(), '300');
  await shot('01-default');
  await select('默认顾问模型', 'advisorProfileId', profile.id);
  assert.equal(await b('顾问介入方式帮助').count(), 0);
  await select('顾问介入方式', 'advisorMode', 'timer');
  await b('增加审阅间隔秒数').click();
  await prefs('advisorSeconds', 121);
  await shot('02-timer');
  await select('顾问介入方式', 'advisorMode', 'demand');
  await back();
  assert.ok(!(await view(first)).session.advisorProfileId);
  await input().fill('原来的草稿');
  await pick();
  await shot('03-choose');
  await opt('Friend-Review').click();
  assert.ok(!(await view(first)).session.advisorProfileId);
  const advisorLevel = page.getByRole('slider', { name: '顾问思考强度', exact: true });
  await advisorLevel.press('ArrowRight');
  assert.equal(await advisorLevel.getAttribute('aria-valuetext'), 'High');
  await b('启用顾问').click();
  const confirm = page.getByRole('dialog', { name: '允许 Friend-Review 只读审阅当前会话？', exact: true });
  await confirm.waitFor();
  assert.equal(reviewCalls().length, 0, '独立授权前不应调用顾问');
  assert.ok(!(await view(first)).session.advisorProfileId);
  await confirm.getByRole('button', { name: '确认切换', exact: true }).click();
  await page.locator('.pi-advisor-entry').filter({ hasText: 'Friend-Review' }).waitFor();
  await shot('04-selected');
  await page.keyboard.press('Escape');
  assert.equal(await input().inputValue(), '原来的草稿');
  await send(original + '请咨询顾问核对，给出完成数。');
  const v = await waitTurn(first, 2);
  assert.ok(toolNames(primary.requests[1].body).includes('consult_advisor'));
  assert.equal(reviewCalls().length, 1);
  const check = reviewCalls()[0].body;
  assert.equal(check.model, 'Friend-Review');
  assert.equal(check.reasoning_effort, 'high');
  assert.equal(primary.requests[1].body.reasoning_effort, undefined);
  assert.equal(toolNames(check).length, 0);
  assert.ok(JSON.stringify(check.messages).includes('A1 设计已完成'));
  assert.ok(JSON.stringify(check.messages).includes('启动基线'));
  assert.ok(!JSON.stringify(check.messages).includes('friend-pi-desktop-fixture-key'));
  const user = v.messages.findLast((m) => m.role === 'user');
  assert.equal(v.reviews[user.id].at(-1).status, 'advice');
  assert.match(v.messages.at(-1).text, /待小周处理/);
  await page.locator('.pi-advisor-notes summary').click();
  await page.locator('.pi-advisor-notes p').filter({ hasText: correction }).waitFor();
  await shot('05-advice');
  proof.checks.push('两个模型独立请求，顾问读取多轮材料，不持有工具，建议交回原对话');
  await pick();
  await opt('关闭顾问').click();
  await page.locator('.pi-advisor-entry').waitFor();
  await page.keyboard.press('Escape');
  await send('请确认这轮的常规状态。');
  await waitTurn(first, 3);
  assert.ok(!toolNames(primary.requests.at(-1).body).includes('consult_advisor'));
  assert.equal(reviewCalls().length, 1);
  await page.keyboard.press('Meta+n');
  const second = await eventually(
    async () => (await snap()).sessions.find((s) => s.kind === 'chat' && s.id !== first),
    '未创建下一会话',
  );
  assert.equal(second.advisorProfileId, profile.id);
  await page.locator('[data-session-id="' + second.id + '"] [aria-current=true]').waitFor();
  await settings();
  await select('顾问介入方式', 'advisorMode', 'steps');
  const steps = page.getByRole('spinbutton', { name: '审阅间隔步数' });
  await steps.fill('1');
  await steps.press('Enter');
  await prefs('advisorSteps', 1);
  await shot('06-steps');
  await back();
  await send('用一句话说明清单情况。');
  const checked = await waitTurn(second.id, 1);
  assert.equal(reviewCalls().length, 2);
  assert.equal(checked.reviews[checked.messages[0].id].at(-1).status, 'clear');
  assert.ok(!toolNames(primary.requests.at(-1).body).includes('consult_advisor'));
  await shot('07-quiet');
  proof.checks.push('默认顾问仅影响新建会话，单独清空立即生效，按步审阅通过时保持一次主回复');
  await send('保留测试，用一句话给出简短的进度。');
  await eventually(() => reviewCalls().length === 3, '未收到周期审阅');
  await page.locator('.pi-advisor-notes summary').filter({ hasText: '正在审阅' }).waitFor();
  await shot('08-busy');
  await settings();
  const enable = page.locator('input[aria-label="顾问"]');
  await enable.uncheck();
  await prefs('advisorEnabled', false);
  await waitTurn(second.id, 2);
  await eventually(() => reviewCalls().at(-1).abortedAt, '关闭顾问时请求未撤销');
  hold.resolve();
  await back();
  await page.locator('.pi-model-button').click();
  await page.locator('.pi-model-popover').waitFor();
  assert.equal(await page.locator('.pi-advisor-entry').count(), 0);
  await page.keyboard.press('Escape');
  await send('再核对一次');
  await waitTurn(second.id, 3);
  assert.equal(reviewCalls().length, 3);
  proof.checks.push('关闭顾问取消正在等待的审阅，原模型继续，已选模型保留');
  await client.closeWindow();
  await launch();
  await eventually(
    async () =>
      Object.values((await view(first)).reviews ?? {}).some((rows) =>
        rows.some((r) => r.text.includes(correction)),
      ),
    '重启丢失顾问记录',
  );
  assert.equal((await snap()).settings.desktop.advisorEnabled, false);
  assert.equal((await view(second.id)).session.advisorProfileId, profile.id);
  await act({ type: 'settings', patch: { desktop: { theme: 'dark' } } });
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(670, 560));
  await settings();
  await page.locator('input[aria-label="顾问"]').check();
  await prefs('advisorEnabled', true);
  await page.locator('select[aria-label="顾问介入方式"]').scrollIntoViewIfNeeded();
  assert.ok(await page.locator('.pi-settings-panel').evaluate((x) => x.scrollWidth <= x.clientWidth + 1));
  await shot('09-narrow');
  await back();
  const personal = await enterPersonal(page);
  const a = await eventually(async () => (await snap()).assistantId, '助理未启动');
  await assert.rejects(act({ type: 'advisor', id: a, profileId: profile.id }), /未启用顾问/);
  assert.ok(!(await view(a)).session.advisorProfileId);
  await page.locator('.pi-manager-chat').waitFor();
  assert.equal(await b('收起工作台抽屉').isVisible(), false);
  await input().fill('窄窗里先写一段，不发送');
  await shot('10-narrow-chat');
  await personal.getByRole('button', { name: '我的事项', exact: true }).click();
  const matters = page.getByRole('complementary', { name: '我的事项', exact: true });
  await matters.waitFor();
  await shot('11-matters');
  await personal.getByRole('button', { name: '主对话', exact: true }).click();
  await matters.waitFor({ state: 'hidden' });
  assert.equal(await input().inputValue(), '窄窗里先写一段，不发送');
  await page.locator('.pi-model-button').first().click();
  await page.locator('.pi-model-popover').waitFor();
  assert.equal(await page.locator('.pi-advisor-entry').count(), 0);
  assert.deepEqual(primary.errors, []);
  assert.deepEqual(reviewer.errors, []);
  assert.deepEqual([...primary.blocked, ...reviewer.blocked], []);
  assert.deepEqual(proof.errors, []);
  proof.checks.push('重启后按消息保留顾问记录，顾问仅用于普通对话，窄窗无横向滚动');
  proof.passed = true;
  console.log('PASS', proof.checks);
} catch (e) {
  proof.errors.push(String(e.stack));
  if (page && !page.isClosed()) await shot('failure').catch(() => {});
  throw e;
} finally {
  hold.resolve();
  proof.primaryCalls = primary.requests.length;
  proof.advisorCalls = reviewCalls().map((r) => ({
    model: r.body.model,
    tools: toolNames(r.body),
    aborted: !!r.abortedAt,
  }));
  writeFileSync(join(out, 'result.json'), JSON.stringify(proof, null, 2));
  await client.close();
  await primary.close();
  await reviewer.close();
}
