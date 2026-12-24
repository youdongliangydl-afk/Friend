#!/usr/bin/env node
// Real Electron and native task receipts. All requests use the isolated loopback fixture.
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import {
  fixture,
  isolatedApp,
  lastUser,
  eventually,
  tool,
  toolNames,
  toolText,
  repo,
} from './pi-desktop-fixture.mjs';

const exe = process.argv[2];
if (process.argv.length > 3)
  throw Error('用法：node test/pi-materials-desktop.mjs [已签名 App 可执行文件绝对路径]');
const out = join(resolve(process.env.FRIEND_PI_TEST_OUTPUT ?? join(repo, 'output/playwright')), 'materials');
mkdirSync(out, { recursive: true });
const artifact = JSON.parse(
  readFileSync(
    join(exe ? resolve(dirname(exe), '../Resources/app/dist-pi') : join(repo, 'dist-pi'), 'build-info.json'),
    'utf8',
  ),
);
const proof = {
  packaged: !!exe,
  sourceSha256: artifact.sourceSha256,
  stages: [],
  rendererErrors: [],
  passed: false,
};
const title = '资料验收事项',
  names = ['材料任务甲', '材料任务乙'];
const first = 'MATERIALS-INITIAL 两个任务分别生成 summary.md。';
const second = 'MATERIALS-UPDATE 让任务甲更新 summary.md。';
const goals = ['MATERIALS-WORKER-A', 'MATERIALS-WORKER-B'];
const revision = 'MATERIALS-WORKER-A-REVISION';
const payload = { [goals[0]]: '# 甲版本一\n', [goals[1]]: '# 乙版本一\n', [revision]: '# 甲版本二\n' };
const taskIds = [];
const server = await fixture((body, index) => {
  const latest = lastUser(body),
    last = body.messages.at(-1);
  const receipt = last.role === 'tool' ? last.tool_call_id : '';
  const data = () => JSON.parse(toolText(body).at(-1));
  if (!toolNames(body).includes('task_create')) {
    const key = [revision, ...goals].find((goal) => latest.includes(goal));
    assert.ok(key, '意外工作会话：' + latest);
    if (receipt.startsWith('materials_write_') || receipt.startsWith('materials_edit_')) {
      assert.equal(data().status, 'applied');
      return '文件已完成。';
    }
    if (key === revision) {
      if (receipt.startsWith('materials_read_')) {
        assert.equal(data().content, payload[goals[0]]);
        return tool(
          'edit',
          { path: 'summary.md', oldText: data().content, newText: payload[revision] },
          `materials_edit_${index}`,
        );
      }
      return tool('read', { path: 'summary.md' }, `materials_read_${index}`);
    }
    return tool('write', { path: 'summary.md', content: payload[key] }, `materials_write_${index}`);
  }
  if (latest.includes('[Friend 任务事件]')) {
    const marker = '[Friend 任务事件] ';
    const events = JSON.parse(latest.slice(latest.indexOf(marker) + marker.length));
    const ids = [...new Set(events.map((event) => event.taskId))];
    if (receipt.startsWith('materials_inspect_')) {
      const result = data();
      assert.ok(result.deliveryFiles?.some((f) => f.path === 'summary.md'));
      return tool(
        'task_review',
        { taskId: result.taskId, runId: result.runId, verdict: 'done', summary: '资料已经核实。' },
        `materials_review_${ids.indexOf(result.taskId)}_${index}`,
      );
    }
    if (receipt.startsWith('materials_review_')) {
      assert.equal(data().status, 'done');
      const next = Number(receipt.split('_')[2]) + 1;
      if (next < ids.length) return tool('task_inspect', { taskId: ids[next] }, `materials_inspect_${index}`);
      return '资料核验完成。';
    }
    return tool('task_inspect', { taskId: ids[0] }, `materials_inspect_${index}`);
  }
  if (latest.includes(second)) {
    return receipt.startsWith('materials_continue_')
      ? '已安排更新。'
      : tool('task_continue', { taskId: taskIds[0], text: revision }, `materials_continue_${index}`);
  }
  assert.ok(latest.includes(first));
  const create = (i) =>
    tool('task_create', { title: names[i], topic: title, goal: goals[i] }, `materials_create_${i}_${index}`);
  if (receipt.startsWith('materials_create_0_')) {
    taskIds[0] = data().taskId;
    return create(1);
  }
  if (receipt.startsWith('materials_create_1_')) {
    taskIds[1] = data().taskId;
    return '已安排两个资料任务。';
  }
  return create(0);
});
const client = await isolatedApp(server, exe);
let app, page;
const reference = join(client.root, 'summary.md'),
  notes = join(client.root, 'notes.txt'),
  sheet = join(client.root, 'notes.csv'),
  libraryRef = join(client.root, '资料目录.txt');
writeFileSync(reference, '# 参考原件\n');
writeFileSync(notes, '独立资料文本\n');
writeFileSync(sheet, '名称,数量\nalpha,2\n');
writeFileSync(libraryRef, 'LIBRARY-ORIGINAL 资料目录原件\n');
const step = (name) => {
  proof.stages.push(name);
  console.log('PASS', name);
};
const button = (name, scope = page) => scope.getByRole('button', { name, exact: true });
const snapshot = () => page.evaluate(() => window.friendPi.snapshot());
const capture = async (name) => {
  await page.mouse.move(8, 8);
  await page.screenshot({ path: join(out, name + '.png'), scale: 'css', animations: 'disabled' });
};
const wait = (predicate, message) =>
  eventually(
    async () => {
      if (server.errors.length) throw Error(server.errors[0]);
      const data = await snapshot();
      return predicate(data) && data;
    },
    message,
    40_000,
  );
const open = async (offset = 0) => {
  ({ app, page } = await client.launch());
  page.on('pageerror', (e) => proof.rendererErrors.push(e.message));
  await button('Doro助理').or(button('展开侧栏')).first().waitFor();
  if (await button('展开侧栏').isVisible()) await button('展开侧栏').click();
  await button('Doro助理').waitFor();
  await app.evaluate(
    ({ dialog, shell }, paths) => {
      const files = [paths.reference, paths.notes, paths.sheet];
      let selection = paths.offset;
      dialog.showOpenDialog = async () => ({
        canceled: false,
        filePaths: [files[Math.min(selection++, files.length - 1)]],
      });
      shell.showItemInFolder = (path) => {
        globalThis.materialRevealed = path;
      };
    },
    { reference, notes, sheet, offset },
  );
};
const send = async (text) => {
  const input = page.getByRole('textbox', { name: '输入消息', exact: true });
  await input.fill(text);
  await input.press('Enter');
};
const enterMaterials = async () => {
  const card = page.locator('.pia-matter').filter({ has: button('事项操作：' + title) });
  await card.locator('.pia-matter-all').click();
  return page.getByRole('region', { name: '全量资料', exact: true });
};
try {
  await open();
  await button('Doro助理').click();
  const owner = (await wait((s) => s.assistantId, '助理初始化失败')).assistantId;
  await button('新建事项').click();
  const editor = page.getByRole('dialog', { name: '新建事项', exact: true });
  await editor.getByLabel('事项名称').fill(title);
  await button('点击选择或拖入本地文件', editor).click();
  await editor.getByLabel('已选择参考资料').getByText('summary.md', { exact: true }).waitFor();
  await button('新建事项', editor).click();
  await editor.waitFor({ state: 'hidden' });
  const matter = (await wait((s) => s.matters?.length === 1, '事项未建档')).matters[0];
  assert.equal(matter.references[0].name, 'summary.md');
  let materials = await enterMaterials();
  await button('添加资料', materials).click();
  await button('预览参考资料 notes.txt', materials).waitFor();
  await button('预览参考资料 summary.md', materials).click();
  await page.getByRole('region', { name: '参考资料预览' }).getByText('参考原件', { exact: true }).waitFor();
  await button('关闭参考资料预览').click();
  await button('返回我的事项').click();
  await button('引用整个事项').click();
  await send(first);
  const initial = await wait(
    (s) =>
      s.tasks.length === 2 &&
      s.tasks.every((t) => t.status === 'done') &&
      s.sessions.find((t) => t.id === owner)?.status === 'idle',
    '两个任务未核验完成',
  );
  assert.ok(
    initial.tasks.every((t) => t.matterId === matter.id && t.files.some((f) => f.path === 'summary.md')),
  );
  await send(second);
  const done = await wait(
    (s) =>
      s.tasks.find((t) => t.id === taskIds[0])?.files.filter((f) => f.path === 'summary.md').length === 2 &&
      s.tasks.every((t) => t.status === 'done') &&
      s.sessions.find((t) => t.id === owner)?.status === 'idle',
    '历史交付未核验完成',
  );
  const taskA = done.tasks.find((t) => t.id === taskIds[0]);
  const taskB = done.tasks.find((t) => t.id === taskIds[1]);
  assert.notEqual(taskA.sessionId, taskB.sessionId);
  materials = await enterMaterials();
  assert.equal(await materials.locator('.pim-row').count(), 4);
  assert.deepEqual(await materials.getByLabel('资料类型').locator('option').allTextContents(), [
    '所有类型',
    'MD',
    'TXT',
  ]);
  await capture('01-default');
  step('参考资料和两份同名交付按任务展示，默认最新版本');
  const search = materials.getByRole('searchbox', { name: '搜索资料' });
  await search.fill('summary');
  assert.equal(await materials.locator('.pim-row').count(), 3);
  await materials.getByLabel('资料类型').selectOption('TXT');
  await materials.getByText('没有匹配的资料', { exact: true }).waitFor();
  await search.fill('');
  assert.equal(await materials.locator('.pim-row').count(), 1);
  await materials.getByLabel('资料类型').selectOption('');
  const groupA = materials.getByRole('region', { name: names[0], exact: true });
  await groupA.locator('.pim-row').hover();
  await button('添加星标 summary.md', groupA).click();
  await button('仅显示星标资料', materials).click();
  assert.equal(await materials.locator('.pim-row').count(), 1);
  await button('取消星标 summary.md', groupA).waitFor();
  await capture('02-starred');
  await button('仅显示星标资料', materials).click();
  await button('视图', materials).click();
  await materials.getByLabel('按时间分组').check();
  await materials.getByLabel('显示全部文件').check();
  assert.equal(await materials.locator('.pim-row').count(), 5);
  assert.equal(await materials.getByText('第 1 版 · 历史交付', { exact: true }).count(), 1);
  await button('视图', materials).click();
  await capture('03-time-history');
  step('文件类型、搜索、具体同名文件星标、时间分组及历史切换');
  await button('视图', materials).click();
  await materials.getByLabel('按任务分组').check();
  await button('视图', materials).click();
  const old = groupA.locator('.pim-row').filter({ hasText: '第 1 版 · 历史交付' });
  await old.hover();
  await button('在文件夹中显示 summary.md', old).click();
  const revealed = await eventually(
    () => app.evaluate(() => globalThis.materialRevealed),
    '交付原文件未定位',
  );
  assert.equal(revealed, join(taskA.workspace, 'summary.md'));
  assert.equal(readFileSync(revealed, 'utf8'), payload[revision]);
  await button('预览资料 ' + names[0] + ' summary.md', old).click();
  await page.getByRole('region', { name: '资料版本预览' }).waitFor();
  await page.getByText('甲版本一', { exact: true }).first().waitFor();
  await capture('04-historical-preview');
  await button('返回资料').click();
  const oldVersion = [...taskA.files].sort((a, b) => a.at - b.at)[0].version;
  await old.hover();
  await button('跳到会话中的位置 summary.md', old).click();
  await page.locator('[id="msg-' + oldVersion + '"].pi-message-highlight').waitFor();
  await capture('05-located');
  step('历史交付预览、Finder 原文件与指定消息位置');
  await client.closeWindow();
  await open(2);
  await button('Doro助理').click();
  materials = await enterMaterials();
  await button('视图', materials).click();
  await materials.getByLabel('按任务分组').check();
  const showAllBox = materials.getByLabel('显示全部文件');
  if (await showAllBox.isChecked()) await showAllBox.uncheck();
  await button('视图', materials).click();
  assert.equal(await materials.locator('.pim-row').count(), 4);
  await button('添加资料', materials).click();
  await button('预览参考资料 notes.csv', materials).waitFor();
  await eventually(async () => (await materials.locator('.pim-row').count()) === 5, '新增表格资料未显示');
  assert.deepEqual(await materials.getByLabel('资料类型').locator('option').allTextContents(), [
    '所有类型',
    'CSV',
    'MD',
    'TXT',
  ]);
  const categories = materials.locator('[aria-label="资料分类"]');
  const category = (name) => categories.getByRole('button', { name, exact: true });
  const categoryCount = async (name) => {
    const text = await category(name).evaluate((node) => {
      const own = node.textContent ?? '';
      if (/\d/.test(own)) return own;
      return [
        node.getAttribute('aria-description') ?? '',
        node.getAttribute('title') ?? '',
        node.nextElementSibling?.textContent ?? '',
      ].join(' ');
    });
    const numbers = text.match(/\d+/g) ?? [];
    assert.ok(numbers.length, `资料分类 ${name} 未显示命中数量：${text}`);
    return Number(numbers.at(-1));
  };
  const pressed = async (name) => (await category(name).getAttribute('aria-pressed')) === 'true';
  assert.equal(await pressed('全部'), true);
  assert.equal(await pressed('文档'), false);
  assert.equal(await pressed('表格'), false);
  assert.equal(await categoryCount('全部'), 5);
  assert.equal(await categoryCount('文档'), 4);
  assert.equal(await categoryCount('表格'), 1);
  await category('表格').click();
  assert.equal(await pressed('表格'), true);
  assert.equal(await pressed('全部'), false);
  assert.equal(await materials.locator('.pim-row').count(), 1);
  assert.equal(
    await materials.getByRole('region', { name: '参考资料', exact: true }).locator('.pim-row').count(),
    1,
  );
  await button('预览参考资料 notes.csv', materials).waitFor();
  await capture('06-category');
  await category('全部').click();
  const searchBox = materials.getByRole('searchbox', { name: '搜索资料' });
  const typesSelect = materials.getByLabel('资料类型');
  await searchBox.fill('notes');
  assert.equal(await categoryCount('全部'), 2);
  assert.equal(await categoryCount('文档'), 1);
  assert.equal(await categoryCount('表格'), 1);
  await category('文档').click();
  assert.equal(await materials.locator('.pim-row').count(), 1);
  await typesSelect.selectOption('TXT');
  assert.equal(await materials.locator('.pim-row').count(), 1);
  await typesSelect.selectOption('MD');
  await materials.getByText('没有匹配的资料', { exact: true }).waitFor();
  await typesSelect.selectOption('');
  await category('表格').click();
  assert.equal(await materials.locator('.pim-row').count(), 1);
  await typesSelect.selectOption('CSV');
  assert.equal(await materials.locator('.pim-row').count(), 1);
  assert.equal(await categoryCount('全部'), 1);
  await typesSelect.selectOption('');
  await searchBox.fill('');
  await category('全部').click();
  await searchBox.fill('summary');
  assert.equal(await categoryCount('全部'), 3);
  assert.equal(await categoryCount('文档'), 3);
  await button('仅显示星标资料', materials).click();
  assert.equal(await categoryCount('全部'), 1);
  assert.equal(await categoryCount('文档'), 1);
  assert.equal(await materials.locator('.pim-row').count(), 1);
  await button('仅显示星标资料', materials).click();
  await searchBox.fill('');
  step('新增表格资料及单行分类按关键词、星标和类型取交集计数');
  const activeGroupA = materials.getByRole('region', { name: names[0], exact: true });
  const activeGroupB = materials.getByRole('region', { name: names[1], exact: true });
  await button('收起资料组 ' + names[0], materials).click();
  await button('展开资料组 ' + names[0], materials).waitFor();
  await eventually(
    async () => !(await activeGroupA.locator('.pim-row').first().isVisible()),
    '资料组折叠后仍显示资料行',
  );
  await searchBox.fill('summary');
  await eventually(
    async () => await activeGroupA.locator('.pim-row').first().isVisible(),
    '搜索未找出折叠组中的隐藏行',
  );
  await capture('07-collapsed-search');
  await searchBox.fill('');
  await eventually(
    async () => !(await activeGroupA.locator('.pim-row').first().isVisible()),
    '退出搜索未恢复折叠状态',
  );
  await button('展开资料组 ' + names[0], materials).waitFor();
  await button('展开资料组 ' + names[0], materials).click();
  await activeGroupA.locator('.pim-row').first().waitFor();
  step('折叠资料组后搜索可找出隐藏行，退出搜索恢复折叠');
  await searchBox.fill('summary');
  await typesSelect.selectOption('MD');
  await category('文档').click();
  await button('仅显示星标资料', materials).click();
  assert.equal(await materials.locator('.pim-row').count(), 1);
  await searchBox.press('Escape');
  await eventually(async () => (await searchBox.inputValue()) === '', 'Esc 未先清除搜索词');
  assert.equal(await typesSelect.inputValue(), 'MD');
  assert.equal(await pressed('文档'), true);
  assert.equal(await button('仅显示星标资料', materials).getAttribute('aria-pressed'), 'true');
  assert.equal(await materials.locator('.pim-row').count(), 1);
  await searchBox.press('Escape');
  await eventually(
    async () =>
      (await typesSelect.inputValue()) === '' &&
      (await pressed('全部')) &&
      (await button('仅显示星标资料', materials).getAttribute('aria-pressed')) === 'false',
    'Esc 未清除资料筛选条件',
  );
  assert.equal(await searchBox.inputValue(), '');
  assert.equal(await materials.locator('.pim-row').count(), 5);
  step('Esc 先清除搜索词再清除星标、类型和分类条件');
  await searchBox.fill('notes');
  await typesSelect.selectOption('TXT');
  await category('文档').click();
  await button('仅显示星标资料', materials).click();
  assert.equal(await materials.locator('.pim-row').count(), 0);
  await capture('08-filters');
  await button('清除资料筛选', materials).click();
  await eventually(
    async () =>
      (await searchBox.inputValue()) === '' &&
      (await typesSelect.inputValue()) === '' &&
      (await pressed('全部')) &&
      (await button('仅显示星标资料', materials).getAttribute('aria-pressed')) === 'false',
    '清除资料筛选未重置条件',
  );
  assert.equal(await materials.locator('.pim-row').count(), 5);
  await capture('09-cleared');
  step('清除资料筛选重置搜索、类型、分类和星标');
  const rowA = activeGroupA.locator('.pim-row').first();
  const rowB = activeGroupB.locator('.pim-row').first();
  const checkA = rowA.getByRole('checkbox');
  const checkB = rowB.getByRole('checkbox');
  await rowA.hover();
  assert.equal(await checkA.count(), 1);
  await checkA.check();
  assert.equal(await checkA.isChecked(), true);
  await rowB.hover();
  assert.equal(await checkB.count(), 1);
  assert.equal(await checkB.isChecked(), false);
  await capture('10-selection');
  await checkB.check();
  assert.equal(await checkA.isChecked(), true);
  assert.equal(await checkB.isChecked(), true);
  await checkA.uncheck();
  assert.equal(await checkA.isChecked(), false);
  assert.equal(await checkB.isChecked(), true);
  await checkB.uncheck();
  step('选择列按行区分两个任务的同名 summary.md');
  await checkA.check();
  assert.equal(await materials.getByText('已选 1 项', { exact: true }).count(), 1);
  await button('全选可见', materials).click();
  assert.equal(await materials.getByText('已选 5 项', { exact: true }).count(), 1);
  assert.equal(await materials.getByRole('checkbox', { checked: true }).count(), 5);
  await button('取消选择', materials).click();
  assert.equal(await materials.getByRole('checkbox', { checked: true }).count(), 0);
  assert.equal(await button('批量添加星标', materials).count(), 0);
  await checkA.check();
  await checkB.check();
  assert.equal(await materials.getByText('已选 2 项', { exact: true }).count(), 1);
  await capture('11-batch-selection');
  await button('批量添加星标', materials).click();
  await button('取消星标 summary.md', activeGroupA).waitFor();
  await button('取消星标 summary.md', activeGroupB).waitFor();
  assert.equal(await materials.getByRole('checkbox', { checked: true }).count(), 0);
  assert.equal(await button('批量添加星标', materials).count(), 0);
  await checkA.check();
  await checkB.check();
  await button('批量取消星标', materials).click();
  await button('添加星标 summary.md', activeGroupA).waitFor();
  await button('添加星标 summary.md', activeGroupB).waitFor();
  assert.equal(await materials.getByRole('checkbox', { checked: true }).count(), 0);
  assert.equal(await button('批量取消星标', materials).count(), 0);
  await checkB.check();
  assert.equal(await materials.getByText('已选 1 项', { exact: true }).count(), 1);
  await button('收起资料组 ' + names[1], materials).click();
  await button('展开资料组 ' + names[1], materials).click();
  await rowB.waitFor();
  assert.equal(await checkB.isChecked(), false);
  assert.equal(await button('批量添加星标', materials).count(), 0);
  await rowA.hover();
  await button('添加星标 summary.md', activeGroupA).click();
  await button('取消星标 summary.md', activeGroupA).waitFor();
  await capture('12-batch-restored');
  step('批量星标只改差异行，折叠隐藏后选择不恢复，恢复原星标');
  await client.closeWindow();
  await open();
  await button('Doro助理').click();
  materials = await enterMaterials();
  await button('仅显示星标资料', materials).click();
  assert.equal(await materials.locator('.pim-row').count(), 1);
  await button(
    '取消星标 summary.md',
    materials.getByRole('region', { name: names[0], exact: true }),
  ).waitFor();
  await button('返回我的事项').click();
  const libTitle = '资料库第二事项';
  const libRequestCount = server.requests.length;
  await button('新建事项').click();
  const libEditor = page.getByRole('dialog', { name: '新建事项', exact: true });
  await libEditor.getByLabel('事项名称').fill(libTitle);
  await app.evaluate(({ dialog }, path) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] });
  }, libraryRef);
  await button('点击选择或拖入本地文件', libEditor).click();
  await libEditor.getByLabel('已选择参考资料').getByText('资料目录.txt', { exact: true }).waitFor();
  await button('新建事项', libEditor).click();
  await libEditor.waitFor({ state: 'hidden' });
  const libMatter = (await wait((s) => s.matters?.length === 2, '第二事项未建档')).matters.find(
    (item) => item.title === libTitle,
  );
  assert.ok(libMatter, '未找到资料库第二事项');
  assert.equal(libMatter.references.length, 1);
  assert.equal(libMatter.references[0].name, '资料目录.txt');
  writeFileSync(libraryRef, 'CHANGED_LIBRARY_SOURCE\n');
  const libDraftText = 'LIBRARY-DRAFT 保留资料库回归原稿';
  const libDraftInput = page.getByRole('textbox', { name: '输入消息', exact: true });
  await libDraftInput.fill(libDraftText);
  const libDraft = async () =>
    (await snapshot()).sessions.find((session) => session.id === owner)?.draft ?? '';
  await eventually(async () => (await libDraft()).includes(libDraftText), '资料库回归草稿未保存');
  await button('打开资料库').click();
  let libRegion = page.getByRole('region', { name: '资料库', exact: true });
  await libRegion.waitFor();
  const libFilter = libRegion.getByLabel('按事项筛选资料', { exact: true });
  const libBack = libRegion.getByRole('button', { name: '返回我的事项', exact: true });
  await libBack.waitFor();
  await eventually(
    async () => await libBack.evaluate((element) => document.activeElement === element),
    '打开资料库后焦点未进入资料库',
  );
  assert.equal(await button('添加资料', libRegion).count(), 0);
  const libOptions = await libFilter
    .locator('option')
    .evaluateAll((nodes) =>
      nodes.map((node) => ({ value: node.value, label: (node.textContent ?? '').trim() })),
    );
  assert.equal(libOptions[0]?.value, '');
  assert.equal(libOptions[0]?.label, '全部事项');
  assert.equal(libOptions.length, 3);
  assert.ok(libOptions.some((option) => option.value === matter.id && option.label.includes(title)));
  assert.ok(libOptions.some((option) => option.value === libMatter.id && option.label.includes(libTitle)));
  assert.equal(await libFilter.inputValue(), '');
  const libRows = () => libRegion.locator('.pim-row-wrap');
  const libRow = (preview) =>
    libRegion.locator('.pim-row-wrap').filter({
      has: page.getByRole('button', { name: preview, exact: true }),
    });
  const libRowA = libRow('预览资料 ' + names[0] + ' summary.md');
  const libRowB = libRow('预览资料 ' + names[1] + ' summary.md');
  const libRowExtra = libRow('预览参考资料 资料目录.txt');
  await eventually(async () => (await libRows().count()) === 6, '资料库未默认展示全部事项资料');
  assert.equal(await libRegion.locator('.pim-row').count(), 6);
  const libKeys = await libRows().evaluateAll((nodes) =>
    nodes.map((node) => node.getAttribute('data-material-key')),
  );
  assert.equal(new Set(libKeys).size, 6, '资料库跨事项同名交付不应合并');
  assert.equal(
    await libRegion
      .getByRole('button', { name: '预览资料 ' + names[0] + ' summary.md', exact: true })
      .count(),
    1,
  );
  assert.equal(
    await libRegion
      .getByRole('button', { name: '预览资料 ' + names[1] + ' summary.md', exact: true })
      .count(),
    1,
  );
  await button('视图', libRegion).click();
  assert.equal(await libRegion.getByLabel('按时间分组').isChecked(), true);
  await button('视图', libRegion).click();
  await capture('31-library-all');
  await libFilter.selectOption(libMatter.id);
  await eventually(
    async () => (await libRegion.locator('.pim-row').count()) === 1,
    '按事项筛选未只显示目标事项',
  );
  assert.equal(await libRows().count(), 1);
  assert.equal(await libRowExtra.count(), 1);
  assert.equal(
    await libRegion.getByRole('button', { name: '预览参考资料 notes.csv', exact: true }).count(),
    0,
  );
  await capture('31-library-filter');
  await libFilter.selectOption(matter.id);
  await eventually(async () => (await libRegion.locator('.pim-row').count()) === 5, '按原事项筛选行数不符');
  assert.equal(await libRows().count(), 5);
  assert.equal(await libRowExtra.count(), 0);
  await libFilter.selectOption('');
  await eventually(async () => (await libRegion.locator('.pim-row').count()) === 6, '切回全部事项行数不符');
  const libSearch = libRegion.getByRole('searchbox', { name: '搜索资料' });
  await libSearch.fill(libTitle);
  await eventually(async () => (await libRegion.locator('.pim-row').count()) === 1, '资料库按事项搜索未命中');
  assert.equal(await libRowExtra.count(), 1);
  await libSearch.fill('资料目录');
  await eventually(
    async () => (await libRegion.locator('.pim-row').count()) === 1,
    '资料库按文件名搜索未命中',
  );
  assert.equal(await libRowExtra.count(), 1);
  await libSearch.fill('summary');
  await eventually(
    async () => (await libRegion.locator('.pim-row').count()) === 3,
    '资料库跨事项搜索同名文件行数不符',
  );
  assert.equal(await libRowA.count(), 1);
  assert.equal(await libRowB.count(), 1);
  await libSearch.fill('');
  await eventually(async () => (await libRegion.locator('.pim-row').count()) === 6, '清空资料库搜索未恢复');
  const libCategories = libRegion.locator('[aria-label="资料分类"]');
  const libCategory = (name) => libCategories.getByRole('button', { name, exact: true });
  const libCategoryCount = async (name) => {
    const text = await libCategory(name).evaluate((node) => {
      const own = node.textContent ?? '';
      if (/\d/.test(own)) return own;
      return [
        node.getAttribute('aria-description') ?? '',
        node.getAttribute('title') ?? '',
        node.nextElementSibling?.textContent ?? '',
      ].join(' ');
    });
    const numbers = text.match(/\d+/g) ?? [];
    assert.ok(numbers.length, `资料库分类 ${name} 未显示命中数量：${text}`);
    return Number(numbers.at(-1));
  };
  const libPressed = async (name) => (await libCategory(name).getAttribute('aria-pressed')) === 'true';
  assert.equal(await libCategoryCount('全部'), 6);
  assert.equal(await libCategoryCount('文档'), 5);
  assert.equal(await libCategoryCount('表格'), 1);
  await libCategory('表格').click();
  assert.equal(await libPressed('表格'), true);
  assert.equal(await libRegion.locator('.pim-row').count(), 1);
  assert.equal(
    await libRegion.getByRole('button', { name: '预览参考资料 notes.csv', exact: true }).count(),
    1,
  );
  await libCategory('全部').click();
  await libRowA.hover();
  await button('取消星标 summary.md', libRowA).waitFor();
  await libRowExtra.hover();
  await button('添加星标 资料目录.txt', libRowExtra).click();
  await button('取消星标 资料目录.txt', libRowExtra).waitFor();
  await button('仅显示星标资料', libRegion).click();
  await eventually(
    async () => (await libRegion.locator('.pim-row').count()) === 2,
    '资料库星标筛选未合并跨事项收藏',
  );
  await libRowExtra.hover();
  await button('取消星标 资料目录.txt', libRowExtra).click();
  await eventually(
    async () => (await libRegion.locator('.pim-row').count()) === 1,
    '资料库取消星标未即时过滤',
  );
  assert.equal(await button('取消星标 summary.md', libRowA).count(), 1);
  await button('仅显示星标资料', libRegion).click();
  await eventually(
    async () => (await libRegion.locator('.pim-row').count()) === 6,
    '关闭星标筛选未恢复全部资料',
  );
  await libRowExtra.hover();
  await button('添加星标 资料目录.txt', libRowExtra).waitFor();
  await button('视图', libRegion).click();
  const libShowAll = libRegion.getByLabel('显示全部文件');
  await libShowAll.check();
  await button('视图', libRegion).click();
  await eventually(async () => (await libRegion.locator('.pim-row').count()) === 7, '资料库历史版本未展开');
  assert.equal(await libRegion.getByText('第 1 版 · 历史交付', { exact: true }).count(), 1);
  await button('视图', libRegion).click();
  await libShowAll.uncheck();
  await button('视图', libRegion).click();
  await eventually(async () => (await libRegion.locator('.pim-row').count()) === 6, '资料库历史版本未收起');
  const libPreview = page.getByRole('region', { name: '参考资料预览' });
  const libPreviewText = async () =>
    libPreview.evaluate((node) => {
      const fields = [...node.querySelectorAll('textarea,input')]
        .map((field) => field.value ?? '')
        .join('\n');
      return (node.textContent ?? '') + '\n' + fields;
    });
  await libRegion.getByRole('button', { name: '预览参考资料 notes.csv', exact: true }).click();
  await libPreview.waitFor();
  await eventually(async () => {
    const text = await libPreviewText();
    return text.includes('名称,数量') && text.includes('alpha,2');
  }, '资料库预览未按原始索引读取表格参考资料');
  await libPreview.getByRole('button', { name: '关闭参考资料预览', exact: true }).click();
  await libPreview.waitFor({ state: 'hidden' });
  await libRegion.getByRole('button', { name: '预览参考资料 资料目录.txt', exact: true }).click();
  await libPreview.waitFor();
  await eventually(async () => {
    const text = await libPreviewText();
    return text.includes('LIBRARY-ORIGINAL') && !text.includes('CHANGED_LIBRARY_SOURCE');
  }, '资料库预览第二事项参考资料未读取原始副本');
  await libPreview.getByRole('button', { name: '关闭参考资料预览', exact: true }).click();
  await libPreview.waitFor({ state: 'hidden' });
  await libRowB.hover();
  await button('在文件夹中显示 summary.md', libRowB).click();
  const libRevealed = await eventually(async () => {
    const path = await app.evaluate(() => globalThis.materialRevealed);
    return path === join(taskB.workspace, 'summary.md') && path;
  }, '资料库未定位到同名交付的真实原文件');
  assert.equal(readFileSync(libRevealed, 'utf8'), payload[goals[1]]);
  const libLocate = button('跳到会话中的位置 summary.md', libRowB);
  await libLocate.waitFor();
  assert.equal(await libLocate.isEnabled(), true, '资料库未启用跳到会话位置控件');
  const libTaskA = taskA,
    libTaskB = taskB;
  const libFileA = [...libTaskA.files]
    .filter((file) => file.path === 'summary.md')
    .sort((a, b) => b.at - a.at)[0];
  const libFileB = [...libTaskB.files]
    .filter((file) => file.path === 'summary.md')
    .sort((a, b) => b.at - a.at)[0];
  assert.ok(libFileA?.version && libFileB?.version, '同名交付缺少可引用快照版本');
  const libQuoteMatches = async (task, file) => {
    const stored = await page.evaluate(
      (id) => JSON.parse(localStorage.getItem('friend-pi-task-refs') ?? '{}')[id],
      owner,
    );
    return (
      stored === 'delivery:' + JSON.stringify([task.id, file.sessionId, file.version, file.path]) &&
      (await libDraft()) === libDraftText &&
      (await page.locator('.pi-task-reference:visible').count()) === 1
    );
  };
  const libEnsureVisible = async () => {
    libRegion = page.getByRole('region', { name: '资料库', exact: true });
    if (!(await libRegion.isVisible().catch(() => false))) {
      if (
        await button('展开侧栏')
          .isVisible()
          .catch(() => false)
      )
        await button('展开侧栏').click();
      await button('打开资料库').click();
    }
    await libRegion.waitFor();
  };
  const libQuote = async (row) => {
    await row.hover();
    await row.locator('summary[aria-label="更多操作 summary.md"]').click();
    await row.getByRole('button', { name: '引用到对话框', exact: true }).click();
  };
  await libQuote(libRowA);
  await eventually(
    () => libQuoteMatches(libTaskA, libFileA),
    '资料库引用任务甲交付未保留准确 taskId/sessionId/version 与原稿',
  );
  assert.equal(await libDraftInput.inputValue(), libDraftText);
  await libEnsureVisible();
  await libQuote(libRowB);
  await eventually(
    () => libQuoteMatches(libTaskB, libFileB),
    '资料库引用任务乙同名交付未保留准确 taskId/sessionId/version 与原稿',
  );
  assert.equal(await libDraftInput.inputValue(), libDraftText);
  await libEnsureVisible();
  const libOriginalWidth = await page.evaluate(() => window.innerWidth);
  const libWindow = await app.evaluate(({ BrowserWindow }) => {
    const win = BrowserWindow.getAllWindows()[0];
    return { bounds: win.getBounds(), min: win.getMinimumSize() };
  });
  await app.evaluate(({ BrowserWindow }) => {
    const win = BrowserWindow.getAllWindows()[0];
    win.setMinimumSize(360, 520);
    win.setBounds({ ...win.getBounds(), width: 480, height: 720 });
  });
  await eventually(async () => (await page.evaluate(() => window.innerWidth)) <= 520, '窄窗尺寸未生效');
  await page.evaluate(
    () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
  );
  const libOverflow = await libRegion.evaluate((node) => {
    const rows = [...node.querySelectorAll('.pim-row-wrap')];
    return {
      region: node.scrollWidth - node.clientWidth,
      document: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      rows: rows.reduce((max, row) => {
        const rect = row.getBoundingClientRect();
        return rect.width ? Math.max(max, rect.right - window.innerWidth, -rect.left) : max;
      }, 0),
    };
  });
  assert.ok(libOverflow.region <= 1, '资料库窄窗内容横向溢出：' + JSON.stringify(libOverflow));
  assert.ok(libOverflow.document <= 1, '窄窗页面横向溢出：' + JSON.stringify(libOverflow));
  assert.ok(libOverflow.rows <= 1, '资料库窄窗资料行横向溢出：' + JSON.stringify(libOverflow));
  await app.evaluate(({ BrowserWindow }, state) => {
    const win = BrowserWindow.getAllWindows()[0];
    win.setMinimumSize(state.min[0], state.min[1]);
    win.setBounds(state.bounds);
  }, libWindow);
  await eventually(
    async () => (await page.evaluate(() => window.innerWidth)) >= libOriginalWidth - 2,
    '资料库窄窗未恢复',
  );
  await libRegion.waitFor();
  const libBackButton = libRegion.getByRole('button', { name: '返回我的事项', exact: true });
  await libBackButton.focus();
  await page.keyboard.press('Escape');
  await libRegion.waitFor({ state: 'hidden' });
  await button('打开资料库').waitFor();
  await eventually(
    async () => await button('打开资料库').evaluate((element) => document.activeElement === element),
    'Escape 关闭资料库后焦点未回到入口',
  );
  assert.equal(await libDraftInput.inputValue(), libDraftText);
  assert.equal(server.requests.length, libRequestCount);
  step('资料库跨事项按时间不合并，筛选搜索分类星标历史预览定位引用，保留原稿及窄窗与键盘返回');
  if (await button('展开侧栏').isVisible()) await button('展开侧栏').click();
  await button('Doro助理').click({ button: 'right' });
  await button('初始化助理').click();
  await button('确认初始化', page.getByRole('dialog', { name: '初始化助理' })).click();
  await wait((s) => !!s.assistantId && s.assistantId !== owner && !s.tasks.length, '助理初始化未完成');
  assert.equal(await page.evaluate(() => localStorage.getItem('friend.pi.matter-material-stars.v1')), null);
  step('冷重启保留星标，初始化删除星标');
  assert.deepEqual(proof.rendererErrors, []);
  assert.deepEqual(server.errors, []);
  proof.passed = true;
} catch (error) {
  proof.error = String(error);
  await capture('failure').catch(() => {});
  throw error;
} finally {
  writeFileSync(join(out, 'result.json'), JSON.stringify(proof, null, 2) + '\n');
  await client.close();
  await server.close();
}
