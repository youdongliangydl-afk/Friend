// Isolated real Electron acceptance for the ordinary-session execution and reading controls.
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { deferred, eventually, fixture, isolatedApp, lastUser, repo, tool } from './pi-desktop-fixture.mjs';

const output = resolve(process.env.FRIEND_PI_TEST_OUTPUT ?? 'output/playwright', 'execution-trace');
mkdirSync(output, { recursive: true });
const executable = process.argv[2];
const build = executable ? resolve(dirname(executable), '../Resources/app/dist-pi') : join(repo, 'dist-pi');
const { sourceSha256 } = JSON.parse(readFileSync(join(build, 'build-info.json')));
const proof = { passed: false, sourceSha256, screenshots: [], errors: [], copies: {} };
const first = 'TRACE-FIRST 创建交付，读取一次，再验证缺少文件。';
const second = 'TRACE-SECOND 复查文件并输出长回答。';
const file = 'trace-receipt.txt';
const value = 'TRACE_RECEIPT_6281';
const firstGate = deferred();
const secondGate = deferred();
const longText = (label) =>
  Array.from(
    { length: 45 },
    (_, i) => `${label} ${i + 1}：逐项核查可追溯的原始材料，并记录本项检查结果。`,
  ).join('\n\n');
let fixtureCalls = 0;
const server = await fixture((body) => {
  fixtureCalls += 1;
  const last = body.messages.at(-1);
  const receipt = last.role === 'tool' ? last.tool_call_id : undefined;
  if (lastUser(body) === first) {
    if (!receipt) return tool('write', { path: file, content: value }, 'trace_write');
    if (receipt === 'trace_write') return tool('read', { path: file }, 'trace_read');
    if (receipt === 'trace_read') return tool('read', { path: 'missing-trace.txt' }, 'trace_missing');
    assert.equal(receipt, 'trace_missing');
    return { hold: firstGate.promise, content: longText('首次报告') + '\n\n首次报告结束。' };
  }
  assert.equal(lastUser(body), second);
  if (!receipt) return tool('read', { path: file }, 'trace_second_read');
  assert.equal(receipt, 'trace_second_read');
  return { prefix: longText('再次报告'), hold: secondGate.promise, content: '\n\n再次报告结束。' };
});
const client = await isolatedApp(server, executable, { hidden: true });
let app, page;
const chat = () => page.locator('.pi-ordinary-chat').first();
const traces = () => chat().locator('.pi-execution-trace');
const scroll = () => chat().locator('.pi-chat-scroll');
const button = (name) => page.getByRole('button', { name, exact: true });
const input = () => page.getByRole('textbox', { name: '输入消息', exact: true });
const send = async (prompt) => {
  await input().fill(prompt);
  await input().press('Enter');
};
const details = (trace) => trace.locator('.pi-tool-trace-collapse');
const steps = (trace) => trace.locator('.pi-trace-steps');
const isOpen = (locator) => locator.evaluate((element) => element.open);
const shot = async (label) => {
  const name = label + '.png';
  await page.screenshot({ path: join(output, name), animations: 'disabled' });
  proof.screenshots.push(name);
};
const snapshot = () => page.evaluate(() => window.friendPi.snapshot());
const atBottom = () => scroll().evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight < 3);
const top = () => scroll().evaluate((el) => el.scrollTop);
const copyControl = async (scope, labels) => {
  for (const label of labels) {
    const control = scope.locator(`button[title="${label}"], button[aria-label="${label}"]`).first();
    if (await control.count()) return control;
  }
  return null;
};
try {
  ({ app, page } = await client.launch());
  page.on('pageerror', (err) => proof.errors.push(err.message));
  await input().waitFor();
  const initial = (await snapshot()).sessions.find((session) => session.kind === 'chat');
  const idle = () =>
    eventually(
      async () => (await snapshot()).sessions.find((session) => session.id === initial.id)?.status === 'idle',
      '会话未完成',
    );
  await send(first);
  const approval = page.locator('.pi-pending-card').filter({ hasText: file });
  await approval.waitFor();
  const trace = traces().first();
  const heading = details(trace).locator(':scope > summary');
  await heading.getByText('等待批准').waitFor();
  assert.equal(await isOpen(details(trace)), false, '审批中折叠状态保持');
  await shot('01-approval-collapsed');
  await heading.focus();
  await page.keyboard.press('Enter');
  await eventually(() => isOpen(details(trace)), '键盘未展开执行过程');
  const aggregate = steps(trace).locator(':scope > summary');
  assert.equal(await aggregate.isVisible(), false, '单一操作不保留重复的聚合展开层');
  assert.equal(await isOpen(steps(trace)), true);
  assert.equal(
    await trace.getByRole('group', { name: '执行记录筛选', exact: true }).count(),
    0,
    '单一操作不显示执行记录筛选',
  );
  await trace.locator('.pi-tool-target').filter({ hasText: file }).waitFor();
  await shot('02-approval-steps');
  await heading.click();
  await approval.getByRole('button', { name: '批准本次', exact: true }).click();
  await server.waitFor((body) => body.messages.at(-1).tool_call_id === 'trace_missing', '模型未收到失败回执');
  await heading.getByText(/1 项失败/).waitFor();
  assert.equal(await isOpen(details(trace)), false, '新增工具和失败不能覆盖手动折叠');
  await heading.click();
  await eventually(() => isOpen(steps(trace)), '手动展开的子层丢失');
  assert.equal(
    await aggregate.getAttribute('title'),
    (await aggregate.innerText()).trim() + '\n调用次数 · 写入文件 1 次，读取文件 2 次',
  );
  assert.match(await aggregate.innerText(), /已编辑 1 个文件.*查看 1 个文件.*读取文件失败 1 次/);
  await aggregate.focus();
  await page.keyboard.press('Space');
  await eventually(async () => !(await isOpen(steps(trace))), '键盘未折叠批量步骤');
  assert.equal(
    await trace.getByRole('group', { name: '执行记录筛选', exact: true }).count(),
    0,
    '步骤折叠时不显示执行记录筛选',
  );
  await page.keyboard.press('Space');
  await eventually(() => isOpen(steps(trace)), '键盘未展开批量步骤');
  const rows = trace.locator('.pi-trace-chronology > .pi-tool-card');
  assert.equal(await rows.count(), 3);
  assert.match(await rows.nth(0).innerText(), /写入文件/);
  assert.match(await rows.nth(1).innerText(), /读取文件.*trace-receipt\.txt/s);
  assert.match(await rows.nth(2).innerText(), /失败/);
  const receipt = rows.nth(1).locator(':scope > details');
  await receipt.locator(':scope > summary').click();
  await receipt.getByText(value, { exact: true }).waitFor();
  await shot('03-real-receipt');
  await page.evaluate(() => {
    const probe = { writes: [], reject: false };
    window.__friendCopyProbe = probe;
    const clipboard = {
      writeText: async (text) => {
        if (probe.reject) {
          probe.reject = false;
          throw new DOMException('模拟剪贴板写入被拒绝', 'NotAllowedError');
        }
        probe.writes.push(String(text));
      },
    };
    Object.defineProperty(navigator, 'clipboard', { configurable: true, get: () => clipboard });
  });
  const takeWrites = () => page.evaluate(() => window.__friendCopyProbe.writes.splice(0));
  const waitWrite = async (description) => {
    let copiedText;
    await eventually(async () => {
      const writes = await takeWrites();
      if (!writes.length) return false;
      assert.equal(writes.length, 1, description + '产生多余写入');
      copiedText = writes[0];
      return true;
    }, description + '未写入剪贴板');
    return copiedText;
  };
  const readOutput = (await receipt.locator('.pi-tool-output').allInnerTexts()).find(
    (text) => text.trim() === value,
  );
  assert.ok(readOutput, '成功读取详情显示完整输出');
  const targetControl = await copyControl(receipt, ['复制操作目标']);
  assert.ok(targetControl, '成功读取详情缺少复制操作目标按钮');
  await targetControl.click();
  const copiedTarget = await waitWrite('复制操作目标');
  assert.equal(copiedTarget, file, '复制操作目标等于文件名');
  const outputControl = await copyControl(receipt, ['复制文件内容']);
  assert.ok(outputControl, '成功读取详情缺少复制输出按钮');
  await outputControl.click();
  const copiedOutput = await waitWrite('复制输出');
  assert.equal(copiedOutput, readOutput, '复制输出等于完整输出');
  proof.copies = { target: copiedTarget, output: copiedOutput };
  await receipt.getByRole('button', { name: '复制原始工具回执' }).click();
  const raw = await waitWrite('复制原始工具回执');
  const original = await page.evaluate(
    async (id) => (await window.friendPi.view(id)).messages.find((m) => m.callId === 'trace_read').text,
    initial.id,
  );
  assert.equal(raw, original);
  proof.copies.rawMatches = true;
  await shot('03b-copy-output');

  const failed = rows.nth(2);
  const failedDetails = failed.locator(':scope > details');
  assert.equal(await isOpen(failedDetails), false, '失败工具默认折叠');
  const failedTargetToggle = failed.locator('.pi-trace-failed-target');
  await failedTargetToggle.waitFor();
  assert.equal(await failedTargetToggle.count(), 1, '失败读取缺少文件名切换按钮');
  assert.equal(
    await failedTargetToggle.getAttribute('aria-label'),
    '查看读取失败详情 missing-trace.txt',
    '失败文件名按钮缺少可访问名称',
  );
  assert.equal(await failedTargetToggle.getAttribute('aria-expanded'), 'false', '失败详情初始不应展开');
  assert.equal(await failed.locator('.pi-trace-file').count(), 0, '失败读取不应提供打开文件入口');
  const visibleFileCards = await chat().locator('.pi-file-card:visible').count();
  const pageUrl = page.url();
  await failedTargetToggle.click();
  await eventually(() => isOpen(failedDetails), '点击失败文件名未展开详情');
  assert.equal(
    await failedTargetToggle.getAttribute('aria-expanded'),
    'true',
    '点击展开后 aria-expanded 未更新',
  );
  await failedDetails.getByText('输入 · 文件路径', { exact: true }).first().waitFor();
  assert.match(await failedDetails.innerText(), /missing-trace\.txt/, '失败详情未显示输入路径');
  await shot('31-failed-input');
  assert.equal(
    await chat().locator('.pi-file-card:visible').count(),
    visibleFileCards,
    '点击失败文件名不应打开文件',
  );
  assert.equal(page.url(), pageUrl, '点击失败文件名不应打开文件');
  await failedTargetToggle.click();
  await eventually(
    async () =>
      !(await isOpen(failedDetails)) && (await failedTargetToggle.getAttribute('aria-expanded')) === 'false',
    '再次点击失败文件名未收起详情',
  );
  await failedTargetToggle.focus();
  assert.equal(
    await failedTargetToggle.evaluate((element) => element === document.activeElement),
    true,
    '失败文件名按钮未获得焦点',
  );
  await page.keyboard.press('Enter');
  await eventually(
    async () =>
      (await isOpen(failedDetails)) && (await failedTargetToggle.getAttribute('aria-expanded')) === 'true',
    '键盘未展开失败详情',
  );
  await page.keyboard.press('Space');
  await eventually(
    async () =>
      !(await isOpen(failedDetails)) && (await failedTargetToggle.getAttribute('aria-expanded')) === 'false',
    '键盘未收起失败详情',
  );
  await failedDetails.locator(':scope > summary').click();
  await eventually(() => isOpen(failedDetails), '失败工具未展开');
  const failedTarget = failedDetails.getByRole('button', { name: '复制操作目标', exact: true });
  await failedTarget.click();
  proof.copies.failedTarget = await waitWrite('复制失败的读取目标');
  assert.equal(proof.copies.failedTarget, 'missing-trace.txt');
  const errorField = failedDetails
    .locator('.pi-tool-result > div')
    .filter({ has: page.locator('small', { hasText: /^错误详情$/ }) });
  const errorOutputLocator = (await errorField.count())
    ? errorField.first().locator('.pi-tool-output').first()
    : failedDetails.locator('.pi-tool-output').first();
  await errorOutputLocator.waitFor();
  const errorOutput = await errorOutputLocator.innerText();
  assert.ok(errorOutput.trim(), '失败详情输出为空');
  const errorControl = await copyControl(failedDetails, ['复制错误', '复制错误输出', '复制输出']);
  assert.ok(errorControl, '失败详情缺少复制错误按钮');
  const errorButton = await errorControl.elementHandle();
  assert.ok(errorButton, '失败详情复制错误按钮未渲染');
  await errorButton.click();
  const copiedError = await waitWrite('复制错误');
  assert.equal(copiedError, errorOutput, '复制错误值等于失败输出');
  proof.copies.error = copiedError;
  await shot('03c-copy-error');

  await page.evaluate(() => {
    window.__friendCopyProbe.reject = true;
  });
  await errorButton.click();
  const feedback = await eventually(async () => {
    for (const scope of [failedDetails]) {
      const live = scope.locator('[aria-live], [role="status"]').filter({ hasText: /失败/ });
      if (await live.count()) return (await live.first().innerText()).trim();
      const titled = scope.locator('[title*="失败"]');
      if (await titled.count()) return await titled.first().getAttribute('title');
    }
    return false;
  }, '模拟写入拒绝后未提示失败');
  assert.match(feedback, /复制失败/);
  assert.deepEqual(await takeWrites(), [], '拒绝写入不应记录剪贴板文本');
  proof.copies.rejected = feedback;

  const filterGroup = trace.getByRole('group', { name: '执行记录筛选', exact: true });
  await filterGroup.waitFor();
  const onlyFailures = filterGroup.getByRole('button', { name: '仅看失败', exact: true });
  assert.equal(await onlyFailures.count(), 1, '失败场景缺少仅看失败按钮');
  assert.equal(await onlyFailures.getAttribute('aria-pressed'), 'false', '仅看失败初始不应按下');
  assert.equal(
    await trace.locator('.pi-trace-chronology > .pi-tool-card > details').count(),
    3,
    '执行记录筛选前的步骤结构应保持不变',
  );
  const writeDetails = rows.nth(0).locator(':scope > details');
  const ensureOpen = async (target, open, description) => {
    if ((await isOpen(target)) === open) return;
    await target.locator(':scope > summary').click();
    await eventually(async () => (await isOpen(target)) === open, description);
  };
  await ensureOpen(writeDetails, false, '写入步骤未保持折叠');
  await ensureOpen(receipt, true, '读取回执未保持展开');
  await ensureOpen(failedDetails, false, '失败步骤未手动折叠');
  const draft = 'TRACE-DRAFT 执行记录筛选交互草稿 9027';
  await input().fill(draft);
  assert.equal(await input().inputValue(), draft, '草稿未写入输入框');
  const callsBefore = fixtureCalls;
  const focused = (handle) => page.evaluate((element) => element === document.activeElement, handle);

  await onlyFailures.focus();
  await page.keyboard.press('Space');
  await eventually(
    async () => (await onlyFailures.getAttribute('aria-pressed')) === 'true',
    '键盘未启用仅看失败',
  );
  assert.equal(await focused(await onlyFailures.elementHandle()), true, '启用仅看失败后焦点丢失');
  await eventually(
    async () => (await trace.locator('.pi-trace-chronology > .pi-tool-card[hidden]').count()) === 2,
    '仅看失败未通过 hidden 隐藏成功步骤',
  );
  assert.equal(await rows.count(), 3, '仅看失败不能移除步骤节点');
  assert.equal(await rows.nth(0).evaluate((element) => element.hidden), true, '写入步骤应隐藏');
  assert.equal(await rows.nth(1).evaluate((element) => element.hidden), true, '读取步骤应隐藏');
  assert.equal(await rows.nth(2).evaluate((element) => element.hidden), false, '失败步骤应可见');
  assert.equal(
    await trace.locator('.pi-trace-chronology > .pi-tool-card > details').count(),
    3,
    '执行记录筛选后的步骤结构应保持不变',
  );

  const expandAll = filterGroup.getByRole('button', { name: '展开全部步骤', exact: true });
  await expandAll.waitFor();
  await expandAll.focus();
  const expandHandle = await expandAll.elementHandle();
  assert.ok(expandHandle, '展开全部步骤按钮未渲染');
  await page.keyboard.press('Space');
  await eventually(() => isOpen(failedDetails), '键盘未展开可见的失败步骤');
  assert.equal(await isOpen(writeDetails), false, '展开全部不应展开隐藏的写入步骤');
  assert.equal(await isOpen(receipt), true, '展开全部不应折叠隐藏的读取回执');
  assert.equal(await focused(expandHandle), true, '键盘展开全部后焦点丢失');
  await shot('30-trace-failures');

  const collapseAll = filterGroup.getByRole('button', { name: '收起全部步骤', exact: true });
  await collapseAll.waitFor();
  await collapseAll.focus();
  const collapseHandle = await collapseAll.elementHandle();
  assert.ok(collapseHandle, '收起全部步骤按钮未渲染');
  await page.keyboard.press('Enter');
  await eventually(async () => !(await isOpen(failedDetails)), '键盘未收起可见的失败步骤');
  assert.equal(await isOpen(writeDetails), false, '收起全部不应展开隐藏的写入步骤');
  assert.equal(await isOpen(receipt), true, '收起全部不应折叠隐藏的读取回执');
  assert.equal(await focused(collapseHandle), true, '键盘收起全部后焦点丢失');

  await onlyFailures.focus();
  await page.keyboard.press('Enter');
  await eventually(
    async () => (await onlyFailures.getAttribute('aria-pressed')) === 'false',
    '仅看失败未恢复全部步骤',
  );
  assert.equal(await focused(await onlyFailures.elementHandle()), true, '恢复全部步骤后焦点丢失');
  await eventually(
    async () => (await trace.locator('.pi-trace-chronology > .pi-tool-card[hidden]').count()) === 0,
    '恢复后仍有步骤被隐藏',
  );
  assert.equal(await isOpen(writeDetails), false, '恢复后写入步骤手动状态应保留');
  assert.equal(await isOpen(receipt), true, '恢复后读取回执手动状态应保留');
  assert.equal(await isOpen(failedDetails), false, '恢复后失败步骤手动状态应保留');

  const expandVisible = filterGroup.getByRole('button', { name: '展开全部步骤', exact: true });
  await expandVisible.click();
  await eventually(
    async () => (await isOpen(writeDetails)) && (await isOpen(receipt)) && (await isOpen(failedDetails)),
    '恢复后展开全部未展开三个可见步骤',
  );
  await filterGroup.getByRole('button', { name: '收起全部步骤', exact: true }).waitFor();
  await shot('30-trace-expanded');
  await filterGroup.getByRole('button', { name: '收起全部步骤', exact: true }).click();
  await eventually(
    async () => !(await isOpen(writeDetails)) && !(await isOpen(receipt)) && !(await isOpen(failedDetails)),
    '恢复后收起全部未折叠三个可见步骤',
  );
  assert.equal(await input().inputValue(), draft, '执行记录筛选与展开收起丢失输入草稿');
  assert.equal(fixtureCalls, callsBefore, '执行记录筛选与展开收起触发了额外请求');

  await onlyFailures.click();
  await eventually(
    async () =>
      (await onlyFailures.getAttribute('aria-pressed')) === 'true' &&
      (await trace.locator('.pi-trace-chronology > .pi-tool-card[hidden]').count()) === 2,
    '点击仅看失败未隐藏成功步骤',
  );
  const search = page.getByRole('textbox', { name: '搜索当前会话', exact: true });
  const finderCount = page.locator('.pi-finder-count');
  const activeMatch = () =>
    page.evaluate(() => {
      const [range] = CSS.highlights.get('pi-finder-current') ?? [];
      const scroller = document.querySelector('.pi-ordinary-chat .pi-chat-scroll');
      if (!range || !scroller) return null;
      const rect = range.getBoundingClientRect();
      const viewport = scroller.getBoundingClientRect();
      return {
        card: range.startContainer.parentElement?.closest('.pi-tool-card')?.id,
        text: range.toString(),
        visible: rect.height > 0 && rect.bottom > viewport.top && rect.top < viewport.bottom,
      };
    });
  await page.keyboard.press('Meta+KeyF');
  await search.waitFor();
  assert.equal(await search.evaluate((el) => el === document.activeElement), true, '查找输入未聚焦');
  assert.equal(await onlyFailures.getAttribute('aria-pressed'), 'true', '打开查找不应提前取消仅看失败');
  await search.fill(value);
  await eventually(
    async () =>
      /^\d+ \/ \d+$/.test((await finderCount.textContent()).trim()) &&
      (await onlyFailures.getAttribute('aria-pressed')) === 'false' &&
      (await trace.locator('.pi-trace-chronology > .pi-tool-card[hidden]').count()) === 0,
    '查找隐藏成功读取输出未自动取消仅看失败',
  );
  await button('会话匹配列表').click();
  const matches = page.locator('.pi-chat-match-list button');
  await matches.last().waitFor();
  await matches.last().click();
  const readId = await rows.nth(1).getAttribute('id');
  await eventually(async () => {
    const active = await activeMatch();
    return active?.card === readId && active.text === value && active.visible;
  }, '查找未定位并高亮成功读取输出');
  assert.equal(await rows.nth(1).isVisible(), true, '取消仅看失败后成功读取步骤不可见');
  assert.equal(await rows.nth(0).isVisible(), true, '取消仅看失败后成功写入步骤不可见');
  assert.equal(await isOpen(receipt), true, '查找未展开成功读取步骤');
  await shot('30-trace-reveal');
  await button('清空查找').click();
  await eventually(async () => (await finderCount.textContent()).trim() === '', '清空查找未清空计数');
  await search.press('Escape');
  await search.waitFor({ state: 'detached' });
  assert.equal(
    await page.evaluate(() => CSS.highlights.has('pi-finder-current')),
    false,
    '退出查找后高亮未清理',
  );
  assert.equal(await input().inputValue(), draft, '查找定位隐藏步骤后草稿丢失');
  assert.equal(fixtureCalls, callsBefore, '查找定位隐藏步骤触发了额外请求');
  await onlyFailures.click();
  await filterGroup.getByRole('button', { name: '查找步骤' }).click();
  const lookup = filterGroup.getByRole('searchbox', { name: '查找步骤' });
  await lookup.fill(value);
  await filterGroup.getByText('0 项', { exact: true }).waitFor();
  await lookup.fill('读取文件');
  await lookup.press('Enter');
  await rows.nth(1).locator(':scope > details[open]').waitFor();
  assert.equal(await onlyFailures.getAttribute('aria-pressed'), 'false');
  assert.equal(await rows.nth(1).getAttribute('data-located'), 'true');
  await lookup.press('Enter');
  await failed.locator(':scope > details[open]').waitFor();
  assert.equal(await failed.getAttribute('data-located'), 'true');
  await filterGroup.getByText('2/2', { exact: true }).waitFor();
  await shot('32-find-step');
  await lookup.press('Shift+Enter');
  assert.equal(await rows.nth(1).getAttribute('data-located'), 'true');
  await lookup.press('Escape');
  await lookup.waitFor({ state: 'detached' });
  assert.equal(await input().inputValue(), draft);
  assert.equal(fixtureCalls, callsBefore);
  proof.stepNavigation = true;
  await receipt.getByRole('button', { name: '在轨迹中查看' }).click();
  const focusedRow = page.locator('.pi-trace-host .pi-trace-row.is-focus.is-open');
  await focusedRow.waitFor();
  assert.match(await focusedRow.innerText(), /trace-receipt\.txt/);
  await shot('33-direct-trace');
  await page.getByRole('tab', { name: '对话', exact: true }).click();
  assert.equal(await isOpen(receipt), true);
  assert.equal(await input().inputValue(), draft);
  assert.equal(fixtureCalls, callsBefore);
  proof.openedExactTrace = true;
  await heading.click();
  await eventually(
    async () => !(await isOpen(details(trace))) && (await atBottom()),
    '收起后没有回到当前轮底部',
  );
  firstGate.resolve();
  await chat().getByText('首次报告结束。', { exact: true }).waitFor();
  await idle();
  assert.equal(await isOpen(details(trace)), false, '流结束重置折叠');
  assert.equal(await trace.locator('.pi-file-card:visible').count(), 1, '执行折叠后交付卡仍存在');
  await eventually(atBottom, '首轮未滚到最新');
  assert.match(await heading.innerText(), /3 步/);
  assert.match(await heading.innerText(), /已编辑 1 个文件/);
  await shot('04-long-answer');

  await button('设置').click();
  const settings = page.getByRole('navigation', { name: '设置导航' });
  await settings.getByRole('button', { name: '通用', exact: true }).click();
  await page.getByRole('switch', { name: '默认展开执行过程' }).check();
  await eventually(async () => (await snapshot()).settings.desktop.expandTools, '默认展开未保存');
  await settings.getByRole('button', { name: '外观', exact: true }).click();
  await button('深色模式').click();
  await eventually(async () => (await snapshot()).settings.desktop.theme === 'dark', '深色模式未保存');
  await button('返回会话').click();
  await send(second);
  await chat()
    .getByText(/再次报告 45/)
    .waitFor();
  const trace2 = traces().nth(1);
  assert.equal(await isOpen(details(trace2)), true);
  assert.equal(await isOpen(steps(trace2)), true);
  const nav = chat().getByRole('navigation', { name: '跳转到问题' });
  const turn1 = nav.getByRole('button', { name: '跳转到第 1 条对话' });
  const turn2 = nav.getByRole('button', { name: '跳转到第 2 条对话' });
  await eventually(async () => (await turn2.getAttribute('aria-current')) === 'location', '底部高亮错误');
  await turn1.click();
  await eventually(async () => (await turn1.getAttribute('aria-current')) === 'location', '轮次未高亮');
  const reading = await top();
  secondGate.resolve();
  await chat().getByText('再次报告结束。', { exact: true }).waitFor();
  await idle();
  assert.ok(Math.abs((await top()) - reading) < 10, '阅读过程中流更新抢滚动位置');
  await turn2.click();
  await eventually(async () => (await turn2.getAttribute('aria-current')) === 'location', '第二轮未高亮');
  await chat().getByRole('button', { name: '回到最新消息' }).click();
  await eventually(atBottom, '未返回最新消息');
  await chat().getByRole('button', { name: '回到回答开头' }).click();
  await eventually(
    async () =>
      scroll().evaluate((el) => {
        const answers = el.querySelectorAll('.pi-message-assistant');
        const start = answers[answers.length - 1].getBoundingClientRect().top - el.getBoundingClientRect().top;
        return start >= 0 && start < 35;
      }),
    '单击未到回答开头',
  );
  await chat().getByRole('button', { name: '回到最新消息' }).click();
  await eventually(atBottom, '双击前未返回底部');
  await chat().locator('.pi-jump-latest').dblclick();
  await eventually(async () => (await top()) < 3, '双击未到会话顶部');
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setContentSize(640, 520));
  await turn2.click();
  assert.ok(await trace2.evaluate((el) => el.scrollWidth <= el.clientWidth + 2), '窄幅执行记录横向溢出');
  const railRight = await nav.evaluate((el) => el.getBoundingClientRect().right);
  const summaryLeft = await details(trace2)
    .locator(':scope > summary')
    .evaluate((el) => el.getBoundingClientRect().left);
  assert.ok(railRight < summaryLeft, '轮次轨道遮挡执行摘要');
  await shot('05-dark-narrow');
  assert.deepEqual(server.errors, []);
  assert.deepEqual(proof.errors, []);
  proof.passed = true;
  console.log('PASS 普通会话紧凑执行记录、实时审批/失败、明细复制、键盘、默认设置、长回答单双击和滚动位置');
} finally {
  firstGate.resolve();
  secondGate.resolve();
  if (!proof.passed && page) await shot('failure').catch(() => {});
  writeFileSync(join(output, 'result.json'), JSON.stringify(proof, null, 2));
  await client.close();
  await server.close();
}
