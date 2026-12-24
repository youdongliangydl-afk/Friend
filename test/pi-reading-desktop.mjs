// Native Pi sessions with a local deterministic model. Inspect rendered text, receipts and navigation separately.
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { fixture, isolatedApp, repo, lastUser, toolNames, tool, eventually } from './pi-desktop-fixture.mjs';
const exe = process.argv[2],
  out = resolve(process.env.FRIEND_PI_TEST_OUTPUT || 'output/playwright', 'reading');
mkdirSync(out, { recursive: true });
const build = exe ? resolve(dirname(exe), '../Resources/app/dist-pi') : join(repo, 'dist-pi');
const proof = {
  passed: false,
  packaged: !!exe,
  sourceSha256: JSON.parse(readFileSync(join(build, 'build-info.json'))).sourceSha256,
  checks: [],
  screenshots: [],
  errors: [],
};
const prompt = '如何判断读书会的导读和讨论时间是否合理？';
const answer = [
  '# 读书会复盘',
  '建议先保留 **10 分钟导读、20 分钟讨论**，再用一次活动的数据检查时间分配。',
  '## 一、看参与度',
  '- 观察发言人数与到场人数的比例。',
  '- 记录第一次发言的时间，关注观点之间的回应。',
  '## 二、看议程',
  '| 主题 | 负责人 | 时长 |',
  '| :--- | :---: | ---: |',
  '| 导读 | 主持人 | 10 分钟 |',
  '| 讨论 | 全体成员 | 20 分钟 |',
  '### 下次安排',
  '如果背景介绍耗时过长，试着在活动前分享一页导读。',
].join('\n');
const topic = '核对报名表',
  draft = '请保留我的原始草稿。';
const endpoint = await fixture((body, i) => {
  const user = lastUser(body),
    last = body.messages.at(-1),
    call = last.role === 'tool' ? last.tool_call_id : '';
  if (user === prompt) return answer;
  if (!toolNames(body).includes('task_create')) return '核对完成，报名人数为 8 人。';
  if (user.includes('[Friend 任务事件]')) {
    const taskId = JSON.parse(user.split('[Friend 任务事件] ').at(-1))[0].taskId;
    if (!call) return tool('task_inspect', { taskId }, 'inspect' + i);
    if (call.startsWith('inspect'))
      return tool(
        'task_review',
        { taskId, runId: JSON.parse(last.content).runId, verdict: 'done', summary: '共 8 人' },
        'review' + i,
      );
    return '已核验，任务名称是 `核对报名表`。';
  }
  if (call) return '已安排 **核对报名表**。';
  return tool('task_create', { title: topic, topic: '读书会', goal: '核对活动报名人数。' }, 'create' + i);
});
const client = await isolatedApp(endpoint, exe);
let page, app;
const button = (name, root = page) => root.getByRole('button', { name, exact: true });
const input = () => page.getByRole('textbox', { name: '输入消息', exact: true });
const state = () => page.evaluate(() => window.friendPi.snapshot());
const send = async (text) => {
  await input().fill(text);
  await input().press('Enter');
};
const shot = async (name) => {
  await page.screenshot({ path: join(out, name + '.png'), scale: 'css', animations: 'disabled' });
  proof.screenshots.push(name);
};
try {
  ({ page, app } = await client.launch());
  page.on('pageerror', (e) => proof.errors.push(e.message));
  await input().waitFor();
  await send(prompt);
  const body = page.locator('.pi-ordinary-chat .pi-message-assistant .markdown').first();
  await body.getByRole('heading', { level: 3, name: '下次安排' }).waitFor();
  await eventually(
    async () => (await state()).sessions.some((s) => s.kind === 'chat' && s.status === 'idle'),
    '普通对话未结束',
  );
  const text = await body.evaluate((el) => {
    const size = (selector) => Number.parseFloat(getComputedStyle(el.querySelector(selector)).fontSize);
    const align = (selector) =>
      Array.from(el.querySelectorAll(selector)).map((c) => getComputedStyle(c).textAlign);
    return {
      sizes: ['h1', 'h2', 'h3', 'p', 'td'].map(size),
      header: align('th'),
      row: align('tbody tr:first-child td'),
    };
  });
  assert.deepEqual(text.header, ['left', 'center', 'right']);
  assert.deepEqual(text.row, text.header);
  assert.ok(text.sizes.slice(0, 3).every((v, i) => v > text.sizes[i + 1]) && text.sizes[4] >= 13);
  proof.typography = text;
  await input().fill(draft);
  await shot('01-reading');
  const usage = page.locator('.pi-metrics-inline').first();
  await usage.waitFor();
  const usageText = await usage.innerText();
  assert.match(usageText, /轮/);
  assert.match(usageText, /tok\/s/);
  assert.match(usageText, /135 tok/);
  assert.match(usageText, /缓存命中 0%/);
  assert.equal(
    await usage.locator('button, [aria-haspopup], [role="dialog"], .pi-popover, [title]').count(),
    0,
  );
  const bounds = await usage.evaluate((el) => {
    const r = el.getBoundingClientRect();
    return {
      left: r.left,
      top: r.top,
      right: r.right,
      bottom: r.bottom,
      width: innerWidth,
      height: innerHeight,
    };
  });
  assert.ok(
    bounds.left >= -1 &&
      bounds.top >= -1 &&
      bounds.right <= bounds.width + 1 &&
      bounds.bottom <= bounds.height + 1,
    JSON.stringify(bounds),
  );
  await usage.click({ force: true });
  assert.equal(
    await page
      .locator('.pi-metrics-popover, .pi-context-popover, .pi-popover:visible, [role="dialog"]:visible')
      .count(),
    0,
  );
  await shot('02-usage');
  assert.equal(await input().inputValue(), draft);
  proof.checks.push('标题分级，表格按原始列对齐，静态用量指标不打开弹窗且不会发送或清空草稿');
  await page.evaluate(() =>
    window.friendPi.act({ type: 'settings', patch: { desktop: { theme: 'dark', fontSize: 16 } } }),
  );
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(730, 720));
  await eventually(
    async () => await page.evaluate(() => document.documentElement.dataset.theme === 'dark'),
    '暗色外观未更新',
  );
  await body.locator('table').scrollIntoViewIfNeeded();
  const layout = await body.evaluate((el) => {
    const node = el.closest('.pi-chat-scroll');
    return {
      outerOverflow: node.scrollWidth - node.clientWidth,
      bodyOverflow: el.scrollWidth - el.clientWidth,
    };
  });
  assert.ok(layout.outerOverflow < 2 && layout.bodyOverflow < 2);
  proof.narrow = layout;
  await shot('03-narrow');
  proof.checks.push('深色窄窗大字号下，表格不挤出会话边界');
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(1320, 870));
  await page.evaluate(() =>
    window.friendPi.act({ type: 'settings', patch: { desktop: { theme: 'light', fontSize: 14 } } }),
  );
  await button('Doro助理').click();
  await page.locator('.pi-manager-chat').waitFor();
  await send('安排一项活动报名核对。');
  const chat = page.locator('.pi-manager-chat');
  await chat.getByText(topic, { exact: true }).and(page.locator('code')).waitFor();
  await eventually(async () => {
    const s = await state();
    return s.tasks[0]?.status === 'done' && s.sessions.find((t) => t.id === s.assistantId)?.status === 'idle';
  }, '任务未完成');
  assert.equal(await chat.locator('.pia-single-related:visible').count(), 1);
  assert.equal(await chat.locator('.pia-inline-task:visible').count(), 1);
  assert.equal(
    await chat.locator('.pia-single-related:visible + .pi-message').filter({ hasText: '已核验' }).count(),
    1,
  );
  await input().fill(draft);
  await shot('04-assistant');
  const count = endpoint.requests.length;
  await chat.locator('.pia-quote-mention').click();
  const quoteBar = page.locator('.pi-task-reference:visible');
  await quoteBar.waitFor();
  assert.equal(await quoteBar.count(), 1, '任务引用应只有一个引用条');
  assert.ok((await quoteBar.innerText()).includes('引用任务 · ' + topic), '任务引用应保留原文');
  assert.equal(await quoteBar.locator('.pi-reference-locate').getAttribute('title'), topic);
  assert.equal(await button('移除任务引用', quoteBar).count(), 1);
  assert.equal(await button('移除事项引用', quoteBar).count(), 0);
  await shot('05-quote');
  assert.equal(await input().inputValue(), draft);
  await button('移除任务引用', quoteBar).click();
  await eventually(async () => (await quoteBar.count()) === 0, '移除任务引用后引用条应消失');
  assert.equal(await input().inputValue(), draft);
  await eventually(
    () => input().evaluate((el) => document.activeElement === el),
    '移除任务引用后输入框应恢复焦点',
  );
  for (const el of [
    chat.locator('.pia-inline-task'),
    chat.locator('.pia-single-related:visible .pia-related-item button').first(),
  ]) {
    await el.click();
    await page.getByRole('textbox', { name: '侧栏输入消息 · ' + topic }).waitFor();
    await button('我的事项').click();
  }
  assert.equal(await input().inputValue(), draft);
  assert.equal(endpoint.requests.length, count);
  proof.checks.push('唯一任务名提供行内打开和引用，代码中的同名文本保留独立入口，两条路径不触发模型');
  assert.deepEqual(endpoint.errors, []);
  assert.deepEqual(endpoint.blocked, []);
  assert.deepEqual(proof.errors, []);
  proof.passed = true;
  console.log('PASS', proof.checks);
} catch (error) {
  proof.errors.push(String(error));
  await shot('failure').catch(() => {});
  throw error;
} finally {
  writeFileSync(join(out, 'result.json'), JSON.stringify(proof, null, 2));
  await client.close();
  await endpoint.close();
}
