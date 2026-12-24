import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import {
  fixture,
  isolatedApp,
  repo,
  eventually,
  lastUser,
  toolNames,
  toolText,
  tool,
} from './pi-desktop-fixture.mjs';
const exe = process.argv[2],
  out = resolve(process.env.FRIEND_PI_TEST_OUTPUT ?? 'output/playwright', 'matter-labels');
mkdirSync(out, { recursive: true });
const build = exe ? resolve(dirname(exe), '../Resources/app/dist-pi') : join(repo, 'dist-pi');
const proof = {
  passed: false,
  sourceSha256: JSON.parse(readFileSync(join(build, 'build-info.json'), 'utf8')).sourceSha256,
  packaged: !!exe,
  errors: [],
  checks: [],
  screenshots: [],
};
const topic = '每周研究进度',
  names = ['读书会论文卡', '项目周报'];
const requests = ['做一份读书会论文卡。', '另开一项，独立整理本周项目进度。'];
const quote = '仅核对我引用的事项。';
const created = [];
let received;
let modelCalls = 0;
const server = await fixture((body, index) => {
  modelCalls++;
  const user = lastUser(body);
  const last = body.messages.at(-1);
  if (!toolNames(body).includes('task_create')) return '本周核对工作已结束。';
  if (user.includes('[Friend 任务事件]')) {
    const [{ taskId }] = JSON.parse(user.split('[Friend 任务事件] ').at(-1));
    if (last.role !== 'tool') return tool('task_inspect', { taskId }, 'inspect_' + index);
    const detail = JSON.parse(toolText(body).at(-1));
    if (last.tool_call_id.startsWith('inspect_'))
      return tool(
        'task_review',
        { taskId, runId: detail.runId, verdict: 'done', summary: '已核对。' },
        'review_' + index,
      );
    assert.equal(detail.status, 'done');
    return '完成了本次核对。';
  }
  if (user.includes(quote)) {
    const message = body.messages.findLast(
      (m) =>
        JSON.stringify(m).includes('"selectedMatter"') ||
        JSON.stringify(m.content).includes('selectedMatter'),
    );
    const payload =
      typeof message.content === 'string'
        ? message.content
        : message.content.find((p) => p.text?.includes('selectedMatter'))?.text;
    const parsed = JSON.parse(payload.slice(payload.indexOf('{'), payload.lastIndexOf('}') + 1));
    received = parsed.selectedMatter;
    return '只核对了引用的这一个事项。';
  }
  const id = requests.findIndex((text) => user.includes(text));
  assert.ok(id >= 0);
  if (last.role === 'tool') {
    created[id] = JSON.parse(toolText(body).at(-1)).taskId;
    return '已委派' + names[id] + '。';
  }
  return tool(
    'task_create',
    { topic, title: names[id], goal: '请整理' + names[id] + '。' },
    'create_' + index,
  );
});
const client = await isolatedApp(server, exe);
let page;
const snapshot = () => page.evaluate(() => window.friendPi.snapshot());
const btn = (name, root = page) => root.getByRole('button', { name, exact: true });
const input = () => page.getByRole('textbox', { name: '输入消息', exact: true });
const open = async () => {
  ({ page } = await client.launch());
  page.on('pageerror', (e) => proof.errors.push(e.message));
  await input().waitFor();
  if (!(await page.locator('.pi-manager-chat').isVisible())) await btn('Doro助理').click();
  await page.locator('.pi-manager-chat').waitFor();
};
const shot = async (name) => {
  await page.screenshot({ path: join(out, name + '.png'), scale: 'css', animations: 'disabled' });
  proof.screenshots.push(name + '.png');
};
const say = async (msg) => {
  await input().fill(msg);
  await input().press('Enter');
};
const label = (i) => topic + ' · ' + names[i];
const task = async (i) => (await snapshot()).tasks.find((t) => t.id === created[i]);
const mentionPicker = () => page.getByRole('listbox', { name: '选择引用' });
const activeOptionLabel = () =>
  page.evaluate(() => {
    const list = document.querySelector('[role="listbox"][aria-label="选择引用"]');
    if (!list) return null;
    const active = document.activeElement;
    const linked = active?.getAttribute?.('aria-activedescendant');
    const focused = active?.closest?.('[role="option"]');
    const selected = list.querySelector(
      '[role="option"][aria-selected="true"], [role="option"][data-active="true"], [role="option"][aria-current="true"]',
    );
    return (
      (selected || (linked && document.getElementById(linked)) || focused)?.getAttribute('aria-label') || null
    );
  });
const openMention = async (draft) => {
  await input().fill(draft);
  await input().focus();
  await input().press('End');
  await page.keyboard.type('@');
  await mentionPicker().waitFor();
};
const referenceBars = () => page.locator('.pi-task-reference:visible');
const removeName = (text) =>
  text.startsWith('引用整个事项')
    ? '移除事项引用'
    : text.startsWith('引用文件')
      ? '移除文件引用'
      : '移除任务引用';
const removeReference = async (expected) => {
  const bars = referenceBars();
  const before = await bars.count();
  assert.ok(before > 0, '应有可见引用条');
  const name = removeName((await bars.first().locator('.pi-reference-locate').innerText()).trim());
  if (expected) assert.equal(name, expected, '引用条类型应与预期一致');
  await btn(name, bars.first()).click();
  await eventually(async () => (await bars.count()) < before, name + ' 未移除引用', 5000);
};
const removeReferences = async () => {
  while ((await referenceBars().count()) > 0) await removeReference();
};
const expectInputFocus = () =>
  eventually(() => input().evaluate((el) => document.activeElement === el), '移除引用后输入框应恢复焦点');
const storedReference = (owner) =>
  page.evaluate((id) => {
    const refs = JSON.parse(localStorage.getItem('friend-pi-task-refs') || '{}');
    return JSON.stringify(refs[id] ?? null);
  }, owner);
try {
  await open();
  await page.evaluate(() =>
    window.friendPi.act({
      type: 'settings',
      patch: { desktop: { showAssistantTasks: true, collapseOnAssistant: false } },
    }),
  );
  const idle = async () => {
    const snap = await snapshot();
    return snap.sessions.find((s) => s.id === snap.assistantId)?.status === 'idle';
  };
  for (let i = 0; i < 2; i++) {
    await say(requests[i]);
    await eventually(
      async () => (await task(i))?.status === 'done' && (await idle()),
      '任务未完成 ' + i,
      45000,
    );
  }
  const ids = await Promise.all([0, 1].map(async (i) => (await task(i)).matterId));
  assert.equal(new Set(ids).size, 2);
  const card = (i) => page.locator('details[id="matter-' + ids[i] + '"]');
  const menu = async (i, name) => {
    await btn('事项操作：' + label(i)).click();
    await page.getByRole('menuitem', { name, exact: true }).click();
  };
  for (let i = 0; i < 2; i++) {
    await page.locator('.pi-managed-sessions button').filter({ hasText: names[i] }).waitFor();
    assert.equal(await card(i).locator('summary .pia-matter-hint').textContent(), names[i]);
    await card(i).locator(':scope > summary').click();
  }
  await shot('01-folded');
  await menu(0, '置顶');
  await eventually(async () => (await snapshot()).matters.some((m) => m.id === ids[0] && m.pinned), '未置顶');
  await btn('打开事项搜索').click();
  const search = page.getByRole('searchbox', { name: '搜索事项' });
  await search.fill(names[1]);
  await card(0).waitFor({ state: 'hidden' });
  await card(1).waitFor();
  assert.equal(await card(1).locator('.pia-matter-hint').textContent(), names[1]);
  await shot('02-search');
  await btn('引用整个事项', card(1)).click();
  const quotedMatterBar = referenceBars().filter({ hasText: '引用整个事项 · ' + label(1) });
  await quotedMatterBar.waitFor();
  assert.equal(await quotedMatterBar.count(), 1);
  assert.equal(await quotedMatterBar.locator('.pi-reference-locate').getAttribute('title'), label(1));
  assert.ok((await quotedMatterBar.innerText()).includes('1 个任务'), '事项引用条应显示 1 个任务');
  assert.equal(await btn('移除事项引用', quotedMatterBar).count(), 1);
  await shot('03-reference');
  await say(quote);
  await eventually(async () => received && (await idle()), '未取得真实事项引用', 30000);
  assert.equal(received.matterId, ids[1]);
  assert.equal(received.topic, topic);
  assert.deepEqual(
    received.tasks.map((t) => t.taskId),
    [created[1]],
  );
  proof.checks.push('同名事项在列表、折叠、置顶、搜索和引用框中可区分，模型收到单一正确事项的原名及任务');
  // Manual @ reference picker: same-name options, keyboard operation and draft-only selection.
  await removeReferences();
  const owner = (await snapshot()).assistantId;
  const draft = '只记录草稿，暂不发送';
  await openMention(draft + ' ');
  const picker = mentionPicker();
  const matterGroup = picker.getByRole('group', { name: '事项' });
  await matterGroup.waitFor();
  await matterGroup.getByRole('option', { name: label(0), exact: true }).waitFor();
  await matterGroup.getByRole('option', { name: label(1), exact: true }).waitFor();
  assert.notEqual(label(0), label(1));
  const taskGroup = picker.getByRole('group', { name: '任务' });
  await taskGroup.waitFor();
  for (let i = 0; i < 2; i++) await taskGroup.getByRole('option', { name: names[i], exact: true }).waitFor();
  const pickerBox = await picker.evaluate((el) => {
    const own = el.getBoundingClientRect();
    const parent = el.closest('.pi-composer').getBoundingClientRect();
    return {
      width: own.width,
      left: own.left,
      right: own.right,
      parentWidth: parent.width,
      parentLeft: parent.left,
      parentRight: parent.right,
    };
  });
  assert.ok(
    pickerBox.width >= Math.min(pickerBox.parentWidth, 380) - 2,
    `@菜单宽度不足: ${JSON.stringify(pickerBox)}`,
  );
  assert.ok(
    pickerBox.left >= pickerBox.parentLeft - 2 && pickerBox.right <= pickerBox.parentRight + 2,
    `@菜单超出输入框: ${JSON.stringify(pickerBox)}`,
  );
  assert.ok(await picker.locator('.pi-mention-picker__foot').isVisible(), '键盘提示不可见');
  await shot('06-at-picker');
  await page.keyboard.press('Escape');
  await picker.waitFor({ state: 'hidden' });
  assert.ok((await input().inputValue()).includes(draft));
  const beforeCalls = modelCalls;
  await openMention(draft + ' ');
  await mentionPicker()
    .getByRole('option', { name: label(1), exact: true })
    .click();
  await mentionPicker().waitFor({ state: 'hidden' });
  const afterPick = await input().inputValue();
  assert.ok(afterPick.includes(draft), '选择引用后草稿应保留');
  assert.ok(!afterPick.includes('@'), '选择引用后应清除 @ 段落');
  const bar = referenceBars().filter({ hasText: '引用整个事项 · ' + label(1) });
  await bar.waitFor();
  assert.equal(await bar.count(), 1);
  await bar.locator('.pi-reference-locate').waitFor();
  assert.equal(await bar.locator('.pi-reference-locate').getAttribute('title'), label(1));
  assert.ok((await bar.innerText()).includes('1 个任务'), '事项引用条应显示 1 个任务');
  assert.equal(await btn('移除事项引用', bar).count(), 1);
  const picked = String(await storedReference(owner));
  assert.ok(picked.includes(ids[1]), '引用应保存选中的同名事项 ID');
  assert.ok(!picked.includes(ids[0]), '引用不应指向另一同名事项');
  await page.waitForTimeout(300);
  assert.equal(modelCalls, beforeCalls, '选择引用不应调用模型');
  await shot('07-at-selected');
  await removeReference('移除事项引用');
  assert.ok((await input().inputValue()).includes(draft), '移除事项引用后草稿仍保留');
  await expectInputFocus();
  assert.equal(modelCalls, beforeCalls, '移除事项引用不应调用模型');
  await openMention(draft + ' ');
  await page.keyboard.press('ArrowDown');
  const highlighted = await activeOptionLabel();
  await page.keyboard.press('Enter');
  await mentionPicker().waitFor({ state: 'hidden' });
  const keyboardDraft = await input().inputValue();
  assert.ok(keyboardDraft.includes(draft), '键盘选择后草稿应保留');
  assert.ok(!keyboardDraft.includes('@'), '键盘选择后应清除 @ 段落');
  const keyboardRef = String(await storedReference(owner));
  assert.ok(
    [...ids, ...created].some((id) => keyboardRef.includes(id)),
    '键盘选择应保存对应事项或任务 ID',
  );
  if (highlighted === label(0)) assert.ok(keyboardRef.includes(ids[0]));
  if (highlighted === label(1)) assert.ok(keyboardRef.includes(ids[1]));
  if (highlighted === names[0]) assert.ok(keyboardRef.includes(created[0]));
  if (highlighted === names[1]) assert.ok(keyboardRef.includes(created[1]));
  await shot('08-at-keyboard');
  assert.equal(await referenceBars().count(), 1, '键盘选择引用后只应有一个引用条');
  await removeReferences();
  assert.ok((await input().inputValue()).includes(draft), '键盘选择后移除引用草稿仍保留');
  await expectInputFocus();
  await input().fill('');
  assert.equal(modelCalls, beforeCalls, '引用选择与移除全程不应调用模型');
  proof.checks.push('手动输入 @ 可选择同名可区分引用并支持键盘，只清除 @ 段落、保留草稿且不触发模型请求');
  await client.closeWindow();
  await open();
  await menu(1, '详情');
  await page.getByRole('heading', { name: label(1), exact: true }).waitFor();
  await shot('04-detail');
  await btn('返回我的事项').click();
  await menu(1, '编辑事项');
  const modal = page.getByRole('dialog', { name: '编辑事项' });
  assert.equal(await modal.getByLabel('事项名称').inputValue(), topic);
  const updated = '项目组周报';
  await modal.getByLabel('事项名称').fill(updated);
  await btn('保存', modal).click();
  await btn('事项操作：' + updated).waitFor();
  await btn('事项操作：' + topic).waitFor();
  assert.equal(await page.locator('.pia-matter-hint, .pi-matter-hint').count(), 0);
  await shot('05-distinct');
  await client.closeWindow();
  await open();
  await btn('事项操作：' + updated).waitFor();
  await btn('事项操作：' + topic).waitFor();
  assert.equal((await snapshot()).tasks.length, 2);
  for (let i = 0; i < 2; i++) assert.equal((await task(i)).matterId, ids[i]);
  assert.ok((await snapshot()).matters.find((m) => m.id === ids[0]).pinned);
  proof.checks.push('重启、详情、编辑后重新区分两项，原引用、置顶和任务 ID 独立');
  // Wait for all earlier work to settle, then verify the reference bar can locate the original task.
  const taskShown = async () =>
    (await page
      .locator('[data-task-id="' + created[1] + '"]')
      .isVisible()
      .catch(() => false)) ||
    (await page
      .getByRole('heading', { name: names[1], exact: true })
      .isVisible()
      .catch(() => false));
  await removeReferences();
  await btn('打开事项搜索').click();
  await page.getByRole('searchbox', { name: '搜索事项' }).fill(names[0]);
  await eventually(async () => !(await taskShown()), '搜索应隐藏待定位任务', 5000);
  const locateDraft = '定位引用任务前保留的草稿';
  await openMention(locateDraft + ' ');
  const locatePicker = mentionPicker();
  await locatePicker
    .getByRole('group', { name: '任务' })
    .getByRole('option', { name: names[1], exact: true })
    .click();
  await locatePicker.waitFor({ state: 'hidden' });
  assert.ok((await input().inputValue()).includes(locateDraft));
  const taskBar = referenceBars().filter({ hasText: '引用任务 · ' + names[1] });
  await taskBar.waitFor();
  assert.equal(await referenceBars().count(), 1, '任务引用应只有一个引用条');
  assert.equal(await taskBar.locator('.pi-reference-locate').getAttribute('title'), names[1]);
  assert.equal(await btn('移除任务引用', taskBar).count(), 1);
  assert.equal(await btn('移除事项引用', taskBar).count(), 0);
  const locateRef = String(await storedReference((await snapshot()).assistantId));
  assert.ok(locateRef.includes(created[1]), '定位任务引用应指向目标任务 ID');
  assert.ok(!locateRef.includes(created[0]), '定位任务引用不应指向另一任务');
  await shot('09-before-locate');
  const callsBeforeLocate = modelCalls;
  await taskBar.locator('.pi-reference-locate').click();
  const sourceThread = page.getByRole('region', { name: '任务对话 ' + names[1], exact: true });
  await sourceThread.locator('[data-visible-session="' + (await task(1)).sessionId + '"]').waitFor();
  assert.ok((await input().inputValue()).includes(locateDraft));
  await shot('10-located-task');
  await page.waitForTimeout(300);
  assert.equal(modelCalls, callsBeforeLocate, '定位引用不应调用模型');
  await removeReference('移除任务引用');
  assert.ok((await input().inputValue()).includes(locateDraft), '移除任务引用后草稿仍保留');
  await expectInputFocus();
  assert.equal(await referenceBars().count(), 0);
  await input().fill('');
  proof.checks.push('引用条 .pi-reference-locate 可点击定位原任务（列表或详情），且不触发模型调用');
  assert.deepEqual(server.errors, []);
  assert.deepEqual(server.blocked, []);
  assert.deepEqual(proof.errors, []);
  proof.passed = true;
} catch (e) {
  proof.errors.push(String(e));
  if (page && !page.isClosed()) await shot('error').catch(() => {});
  throw e;
} finally {
  writeFileSync(join(out, 'result.json'), JSON.stringify(proof, null, 2));
  await client.close();
  await server.close();
}
