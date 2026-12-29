import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { deferred, eventually, fixture, isolatedApp, repo, model, lastUser } from './pi-desktop-fixture.mjs';
const exe = process.argv[2],
  out = resolve(process.env.FRIEND_PI_TEST_OUTPUT ?? 'output/playwright', 'suggestions');
mkdirSync(out, { recursive: true });
const { sourceSha256 } = JSON.parse(
  readFileSync(
    join(exe ? resolve(dirname(exe), '../Resources/app/dist-pi') : join(repo, 'dist-pi'), 'build-info.json'),
  ),
);
const result = { passed: false, sourceSha256, steps: [], errors: [], requests: [] };
const sentence = '请按优先级列出三项行动，并标明各自的负责人。';
const card = { question: '下一版清单采用哪种形式？', options: ['表格，按负责人分组', '纯文字，按进度排序'] };
const delayed = deferred();
const server = await fixture(
  (body) =>
    lastUser(body).includes('助手')
      ? '我已核对会议资料。你希望按项目还是按时间查看？'
      : '我已整理好三项待办。下一版清单希望采用表格还是纯文字？',
  model,
  async (body) => {
    assert.ok(!body.tools?.length);
    assert.equal(body.messages.length, 2);
    const input = JSON.parse(lastUser(body));
    assert.ok(input.question && !input.question.includes('SENSITIVE_DRAFT'));
    result.requests.push(input);
    if (input.question.includes('延迟'))
      return { hold: delayed.promise, content: JSON.stringify({ sentence: '过期建议' }) };
    if (input.question.includes('格式错误')) return 'not valid';
    if (!input.question.includes('助手') && !input.question.includes('我来决定格式'))
      return JSON.stringify({ sentence, card: null });
    return JSON.stringify({
      sentence,
      card: input.question.includes('助手')
        ? { question: '如何查看会议资料？', options: ['按项目查看', '按时间查看'] }
        : card,
    });
  },
);
const client = await isolatedApp(server, exe);
let page, app;
const input = () => page.getByRole('textbox', { name: '输入消息', exact: true });
const b = (name) => page.getByRole('button', { name, exact: true });
const prefs = () => page.getByRole('navigation', { name: '设置导航' });
const shot = async (key) =>
  page.screenshot({ path: join(out, key + '.png'), scale: 'css', animations: 'disabled' });
const state = () => page.evaluate(() => window.friendPi.snapshot());
const send = async (text) => {
  await input().fill(text);
  await input().press('Enter');
};
const fill = () => b('填入下一句建议');
const launches = async () => {
  ({ page, app } = await client.launch());
  page.on('pageerror', (error) => result.errors.push(error.message));
  await input().waitFor();
};
const step = (text) => {
  result.steps.push(text);
  console.log('PASS', text);
};
const turn = async (i, question) => {
  await send(question);
  await eventually(() => server.requests.length === i, '要发送的用户轮次不匹配');
  if (i === 4) {
    await b(card.options[0]).waitFor({ timeout: 20000 });
    assert.equal(await fill().count(), 0);
  } else {
    await fill().waitFor({ timeout: 20000 });
    assert.equal(await page.locator('.pi-next-step').count(), 0);
  }
};
try {
  await launches();
  const id = (await state()).sessions.find((s) => s.kind === 'chat').id;
  await turn(1, '把三条会议记录整理为待办，分别注明进度。');
  const reply = await page.evaluate(async (id) => (await window.friendPi.view(id)).session.lastReplyId, id);
  assert.equal(
    (await page.evaluate(([id, r]) => window.friendPi.suggestions(id, r), [id, reply])).sentence,
    sentence,
  );
  assert.equal(server.suggestions.length, 1);
  assert.equal(
    await page.evaluate(([id, r]) => window.friendPi.suggestions(id, r), [id, 'old-turn']),
    undefined,
  );
  assert.equal(await input().inputValue(), '');
  await shot('01-completed');
  await input().press('Tab');
  assert.equal(await input().inputValue(), sentence);
  await shot('02-tab');
  await input().fill('');
  await page.waitForTimeout(470);
  assert.equal(await fill().count(), 0);
  assert.equal(server.requests.length, 1);
  step('Tab 只填草稿，清空后不重复展示。当前回复重复读取只生成一次');
  await turn(2, '帮我列出行动的分类方式。');
  await input().press('ArrowRight');
  assert.equal(await input().inputValue(), sentence);
  assert.equal(server.requests.length, 2);
  await turn(3, '请明确有哪些方案。');
  await input().press('Enter');
  assert.equal(await input().inputValue(), sentence);
  assert.equal(server.requests.length, 3);
  await turn(4, '我来决定格式。');
  await b(card.options[0]).click();
  assert.equal(await input().inputValue(), card.options[0]);
  assert.equal(server.requests.length, 4);
  await input().press('Enter');
  await fill().waitFor();
  await eventually(() => server.requests.length === 5, '确认后应只发送选中的一句');
  assert.equal(lastUser(server.requests.at(-1).body), card.options[0]);
  await input().press('Escape');
  assert.equal(await fill().count(), 0);
  step('方向键、Enter 和卡片只填入，主动发出后模型收到所选原文，Esc 可关闭建议');
  await send('延迟一秒的建议');
  await eventually(() => server.suggestions.length === 6, '未收到延迟建议');
  await input().fill('SENSITIVE_DRAFT 这条草稿不要覆盖');
  delayed.resolve();
  await page.waitForTimeout(580);
  assert.match(await input().inputValue(), /^SENSITIVE_DRAFT/);
  assert.equal(await fill().count(), 0);
  await send('这是新一轮');
  await fill().waitFor();
  assert.equal(await page.getByText('过期建议', { exact: true }).count(), 0);
  assert.equal(await page.locator('.pi-next-step').count(), 0);
  await send('格式错误时保持安静');
  await eventually(() => server.suggestions.length === 8, '无效输出测试未收到请求');
  await page.waitForTimeout(250);
  assert.equal(await fill().count(), 0);
  assert.equal(await page.locator('.pi-compose-error').count(), 0);
  step('延迟回复不覆盖新草稿，过期和格式错误的结果不占用正常输入');
  await b('Personal Agent').click();
  await page.locator('.pi-manager-chat').waitFor();
  if (await b('跳过问卷').isVisible()) await b('跳过问卷').click();
  if (await b('暂不开启').isVisible()) await b('暂不开启').click();
  // The fixture owns an isolated profile and a loopback-only model server.
  // Personal replies (and the optional suggestion) need that service's chat grant.
  await page.evaluate(async origin => {
    const api = window.friendPi;
    const owner = (await api.snapshot()).sessions.find(s => s.kind === 'assistant').id;
    const view = await api.companion({ owner, command: { op: 'view' } });
    const profile = view.profiles.find(p => p.id === view.mainProfileId);
    const active = (await api.snapshot()).settings.profiles.find(p => p.id === profile.id);
    if (new URL(active.baseUrl).origin !== origin) throw Error('需要独立的回环模型。');
    await api.companion({ owner, revision: view.revision, command: { op: 'model', identity: profile.identity, allow: ['chat'] } });
  }, server.origin);
  await send('助手，请整理会议资料的分类。');
  await b('按项目查看').waitFor();
  assert.equal(await fill().count(), 0);
  await shot('03-manager');
  await b('按项目查看').click();
  assert.equal(await input().inputValue(), '按项目查看');
  await input().fill('');
  if (await b('展开侧栏').isVisible()) await b('展开侧栏').click();
  await b('设置').click();
  await prefs().getByRole('button', { name: '对话与输入', exact: true }).click();
  await shot('04-lab');
  const toggle = (label) => page.getByRole('switch', { name: label, exact: true });
  await toggle('下一步建议卡片').click();
  await eventually(async () => (await state()).settings.desktop.nextStepCard === false, '没有保存卡片开关');
  await b('关闭设置').click();
  await send('助手，请先列出议程。');
  await fill().waitFor();
  assert.equal(await page.locator('.pi-next-step').count(), 0);
  await fill().click();
  assert.equal(await input().inputValue(), sentence);
  await input().fill('');
  if (await b('展开侧栏').isVisible()) await b('展开侧栏').click();
  await b('设置').click();
  await prefs().getByRole('button', { name: '对话与输入', exact: true }).click();
  await toggle('下一句建议').click();
  await eventually(async () => (await state()).settings.desktop.nextSentence === false, '没有保存下一句开关');
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(670, 540));
  await page.emulateMedia({ colorScheme: 'dark' });
  await shot('05-narrow');
  await client.closeWindow();
  await launches();
  const pref = (await state()).settings.desktop;
  assert.equal(pref.nextStepCard, false);
  assert.equal(pref.nextSentence, false);
  const count = server.suggestions.length;
  await send('关闭建议后的普通问题');
  await eventually(() => server.requests.length === 11, '关闭建议仍需主模型回复');
  await page.waitForTimeout(1300);
  assert.equal(server.suggestions.length, count);
  step('助理和普通对话共享建议，两个开关独立生效，关闭后重启不再调用建议模型');
  assert.deepEqual(server.errors, []);
  assert.deepEqual(result.errors, []);
  result.passed = true;
} finally {
  delayed.resolve();
  if (!result.passed && page) await shot('failure').catch(() => {});
  writeFileSync(join(out, 'result.json'), JSON.stringify(result, null, 2));
  await client.close();
  await server.close();
}
