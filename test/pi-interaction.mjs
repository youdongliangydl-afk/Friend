import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { eventually, fixture, isolatedApp, lastUser, tool, toolNames, repo } from './pi-desktop-fixture.mjs';
const out = resolve(process.env.FRIEND_PI_TEST_OUTPUT ?? 'output/playwright', 'interaction');
mkdirSync(out, { recursive: true });
const exe = process.argv[2];
const dir = exe ? resolve(dirname(exe), '../Resources/app/dist-pi') : join(repo, 'dist-pi');
const { sourceSha256 } = JSON.parse(readFileSync(join(dir, 'build-info.json'), 'utf8'));
const file = '青榆简报.md',
  matter = '青榆读书会',
  draft = '等报名人数确认后，再给我一份分组建议。';
const notes =
  '# 读书会议程\n\n周四下午三点，线上共读。\n\n- 介绍本期论文\n- 讨论两个研究问题\n- 确认下期选题\n';
const events = [],
  errors = [];
const childBrief = '只核对三项议程是否齐全，不运行命令。';
const server = await fixture((body) => {
  const text = lastUser(body),
    last = body.messages.at(-1),
    manager = toolNames(body).includes('task_create');
  if (!manager) {
    const tools = toolNames(body);
    if (text === '请阅读青榆简报并概括。') {
      assert.ok(tools.includes('run_shell') && tools.includes('run_tests'));
      return '材料已整理，简报包含三项议程。';
    }
    assert.ok(tools.includes('read') && tools.includes('write'));
    assert.ok(!tools.includes('run_shell') && !tools.includes('run_tests'));
    if (text === childBrief) {
      events.push('child');
      return '三项议程齐全。';
    }
    if (last.role !== 'tool') {
      events.push('worker');
      return tool('spawn_agent', { title: '复核三项议程', prompt: childBrief }, 'delegate');
    }
    if (last.tool_call_id === 'delegate') {
      return tool('wait_agent', { id: JSON.parse(last.content).id, timeoutMs: 30000 }, 'collect');
    }
    assert.match(last.content, /三项议程齐全/);
    return '材料已整理，简报包含三项议程。';
  }
  const event = '[Friend 任务事件] ';
  if (text.includes(event)) {
    const [{ taskId }] = JSON.parse(text.slice(text.indexOf(event) + event.length));
    if (last.role !== 'tool') {
      events.push('inspect');
      return tool('task_inspect', { taskId }, 'inspect');
    }
    if (last.tool_call_id === 'inspect') {
      const detail = JSON.parse(last.content);
      assert.match(JSON.stringify(detail.messages), /材料已整理/);
      events.push('review');
      return tool(
        'task_review',
        { taskId, runId: detail.runId, verdict: 'done', summary: '议程整理完成。' },
        'review',
      );
    }
    assert.equal(JSON.parse(last.content).status, 'done');
    events.push('reported');
    return '本次议程已核对，包含三项内容。';
  }
  assert.ok(text.includes(matter) && text.includes('列出讨论议程') && !text.includes(draft));
  if (last.role === 'tool') {
    assert.ok(JSON.parse(last.content).taskId);
    return '已安排议程整理。';
  }
  events.push('request');
  return tool(
    'task_create',
    { title: '讨论议程', topic: matter, goal: '列出讨论议程，委派子任务复核，不用终端。', noTerminal: true },
    'new',
  );
});
const client = await isolatedApp(server, exe);
let page;
const btn = (name) => page.getByRole('button', { name, exact: true });
const screenshot = async (name) => {
  await page.mouse.move(8, 8);
  await page.screenshot({ path: join(out, name + '.png'), scale: 'css', animations: 'disabled' });
};
const snap = () => page.evaluate(() => window.friendPi.snapshot());
const result = { sourceSha256, passed: false, events, errors };
try {
  const opened = await client.launch();
  page = opened.page;
  page.on('pageerror', (err) => errors.push(err.message));
  const input = page.getByRole('textbox', { name: '输入消息', exact: true });
  await input.waitFor();
  const initial = (await snap()).sessions[0];
  assert.ok(initial.workspace.startsWith(client.root));
  writeFileSync(join(initial.workspace, file), notes);
  mkdirSync(join(initial.workspace, '参考资料'));
  writeFileSync(join(initial.workspace, '参考资料', '原始议程.md'), '待核实的议程');
  await input.fill('请阅读青榆简报并概括。');
  await input.press('Enter');
  await page.getByText('材料已整理，简报包含三项议程。', { exact: true }).waitFor();
  await input.fill('普通会话草稿');
  await page.keyboard.press('Meta+p');
  await page.locator('.pwb-row').filter({ hasText: file }).click();
  await page.getByRole('heading', { name: '读书会议程' }).waitFor();
  await btn('显示文件树').click();
  const tree = page.locator('.pwb-tree');
  await tree.getByRole('button', { name: /参考资料/ }).click();
  await tree.getByText('原始议程.md').waitFor();
  await screenshot('01-tree');
  await btn('源码').click();
  assert.equal(await page.locator('.file-source').textContent(), notes);
  await btn('添加标签页').click();
  const change = page.getByRole('menuitem', { name: '变更', exact: true });
  await change.waitFor();
  const menuRect = await change.boundingBox();
  assert.ok(menuRect.y > 0 && menuRect.y < 200);
  await screenshot('02-tab-menu');
  await change.click();
  await btn('切换到' + file).click();
  assert.equal(await page.locator('.file-source').textContent(), notes);
  await tree.getByText('原始议程.md').waitFor();
  const bar = page.getByRole('separator', { name: '调整工作台宽度' });
  const panel = page.locator('.pi-right-panel');
  const original = (await panel.boundingBox()).width;
  const rect = await bar.boundingBox();
  await page.mouse.move(rect.x + rect.width / 2, rect.y + 140);
  await page.mouse.down();
  await page.mouse.move(rect.x - 66, rect.y + 140, { steps: 8 });
  await page.mouse.up();
  await eventually(async () => (await panel.boundingBox()).width > original + 45, '拖动分隔线后工作台未扩大');
  await bar.dblclick();
  await eventually(async () => Math.abs((await panel.boundingBox()).width - original) < 1, '分隔线双击还原');
  await page.keyboard.press('Meta+b');
  await btn('展开侧栏').waitFor();
  await page.keyboard.press('Meta+b');
  await btn('收起侧栏').waitFor();
  await page.keyboard.press('Meta+Alt+b');
  await panel.waitFor({ state: 'hidden' });
  await page.keyboard.press('Meta+Alt+b');
  await page.locator('.file-source').waitFor();
  await page.keyboard.press('Meta+t');
  await page.getByLabel('网页地址').waitFor();
  await btn('关闭标签 网页').click();
  await page.locator('.file-source').waitFor();
  await page.keyboard.press('Meta+/');
  await page.getByRole('heading', { name: '输入与快捷键' }).waitFor();
  const search = page.getByRole('combobox', { name: '搜索设置' });
  await search.fill('换行');
  await search.press('ArrowDown');
  await search.press('Enter');
  await page.locator('[data-pref-anchor="文件预览自动换行"].pref-search-highlight').waitFor();
  await search.press('Escape');
  assert.equal(await search.inputValue(), '');
  await search.press('Escape');
  assert.equal(await page.locator('.file-source').textContent(), notes);
  assert.equal(await input.inputValue(), '普通会话草稿');
  await screenshot('03-return');
  await btn('Doro助理').click();
  await btn('新建事项').waitFor();
  await input.fill(draft);
  const prior = server.requests.length;
  for (const submit of [false, true]) {
    await btn('新建事项').click();
    const modal = page.getByRole('dialog', { name: '新建事项' });
    await eventually(
      () => modal.getByLabel('事项名称').evaluate((e) => document.activeElement === e),
      '名称应自动聚焦',
    );
    await modal.getByLabel('事项名称').fill(matter);
    await modal.getByLabel('事项目标').fill('列出讨论议程，整理为三个要点。委派子任务复核，不用终端。');
    if (!submit) {
      await modal.getByText('取消', { exact: true }).click();
      assert.equal((await snap()).tasks.length, 0);
      assert.equal(server.requests.length, prior);
      continue;
    }
    await screenshot('04-matter');
    await modal.getByText('交给助理', { exact: true }).click();
  }
  await page.getByText('本次议程已核对，包含三项内容。', { exact: true }).waitFor({ timeout: 25000 });
  assert.equal(await input.inputValue(), draft);
  const tasks = (await snap()).tasks;
  assert.equal(tasks.length, 1);
  assert.equal(tasks[0].topic, matter);
  assert.equal(tasks[0].status, 'done');
  assert.equal(tasks[0].terminalRestriction, 'task');
  assert.deepEqual(events, ['request', 'worker', 'child', 'inspect', 'review', 'reported']);
  assert.ok((await snap()).sessions.some((s) => s.parentId === tasks[0].sessionId && s.isChild));
  await btn('打开事项搜索').click();
  const searchBox = page.getByRole('searchbox', { name: '搜索事项', exact: true });
  await searchBox.fill('不存在的名称');
  await page.getByText('未找到匹配的事项').waitFor();
  await searchBox.press('Escape');
  await searchBox.waitFor({ state: 'visible' });
  assert.equal(await searchBox.inputValue(), '');
  assert.equal(await searchBox.isEditable(), true);
  await searchBox.press('Escape');
  await searchBox.waitFor({ state: 'hidden' });
  assert.ok(await btn('打开事项搜索').evaluate((e) => e === document.activeElement));
  await screenshot('05-matter-done');
  await page.keyboard.press('Meta+k');
  const quick = page.getByRole('textbox', { name: '搜索会话', exact: true });
  await quick.waitFor();
  await eventually(
    () => quick.evaluate((e) => document.activeElement === e),
    '侧栏收起时全局搜索也应获得焦点',
  );
  await quick.fill('青榆简报');
  await page
    .getByRole('dialog', { name: '全局搜索' })
    .getByRole('option')
    .filter({ hasText: '青榆简报' })
    .first()
    .click();
  await page.locator('.file-source').waitFor();
  await page.locator('.pwb-tree').getByText('原始议程.md').waitFor();
  assert.equal(await input.inputValue(), '普通会话草稿');
  await quick.waitFor({ state: 'hidden' });
  await page.keyboard.press('Meta+,');
  const nav = page.getByRole('navigation', { name: '设置导航' });
  for (const label of ['通用', '外观', '个性化', '输入与快捷键', '文件预览', '技能', 'MCP', '联网', '模型']) {
    await nav.getByRole('button', { name: label, exact: true }).click();
    await page.getByRole('heading', { name: label, exact: true, level: 1 }).waitFor();
    assert.ok(
      await page.locator('.pref-scroll').evaluate((node) => node.scrollWidth <= node.clientWidth + 1),
      '设置页越界 ' + label,
    );
    await screenshot('settings-' + label);
  }
  await search.fill('fixture');
  await search.press('Enter');
  await page.locator('.pi-model-profile.pref-search-highlight').waitFor();
  await search.press('Escape');
  await search.press('Escape');
  await page.locator('.file-source').waitFor();
  assert.deepEqual(errors, []);
  assert.deepEqual(server.errors, []);
  assert.deepEqual(server.blocked, []);
  result.passed = true;
  console.log(
    'PASS search, shortcuts, file tree, tabs, resizing, drafts, cancellation, Pi delegation and review',
  );
} catch (e) {
  console.error(e);
  result.error = String(e);
  await screenshot('failure').catch(() => {});
  process.exitCode = 1;
} finally {
  writeFileSync(join(out, 'result.json'), JSON.stringify(result, null, 2));
  await client.close();
  await server.close();
}
