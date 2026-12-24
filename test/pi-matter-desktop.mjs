// Real Pi + Electron. Only native selection results are stubbed to restrict all inputs
// to the disposable fixture. Pass --live after the binary path to use the configured model.
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import { fixture, isolatedApp, tool, toolNames, lastUser, eventually, repo } from './pi-desktop-fixture.mjs';

const live = process.argv.includes('--live');
const exe = process.argv[2] === 'dev' ? undefined : process.argv[2];
const out = resolve(
  process.env.FRIEND_PI_TEST_OUTPUT || 'output/playwright',
  live ? 'real-matter' : 'matter',
);
mkdirSync(out, { recursive: true });
const artifact = JSON.parse(
  readFileSync(
    join(exe ? resolve(dirname(exe), '../Resources/app/dist-pi') : join(repo, 'dist-pi'), 'build-info.json'),
    'utf8',
  ),
);
const title = '青榆读书会',
  updated = '青榆读书会 · 春季',
  goal = '准备报名说明，核对会场信息。';
const tag = randomUUID().slice(0, 8),
  verify = randomUUID().slice(0, 8);
const text = '报名校验码为 ' + tag,
  extra = '场地编号为 ' + verify,
  fn = '报名核对.md';
const draft = '草稿留到下次讨论。';
const prompt =
  '请立即只派发一个独立普通会话，项目选「会务组」。只使用事项的两份参考资料，把报名校验码和场地编号依次写入当前项目的「报名核对.md」，一行，两个值之间用 | 分隔。不要写其他内容。用内置写文件工具，不用命令、不联网、不外发。完成后核对交付文件再汇报。';
const proof = {
  live,
  packaged: !!exe,
  sourceSha256: artifact.sourceSha256,
  passed: false,
  stages: [],
  uiErrors: [],
};
const step = (name) => {
  proof.stages.push(name);
  console.log('PASS', name);
};
const server = live
  ? undefined
  : await fixture((body) => {
      const last = body.messages.at(-1),
        user = lastUser(body);
      if (!toolNames(body).includes('task_create')) {
        assert.ok(user.includes(tag) && user.includes(verify), '工作会话没有原始材料');
        assert.ok(!user.includes('CHANGED_SOURCE'));
        return last.role === 'tool'
          ? '已整理好报名核对。'
          : tool('write', { path: fn, content: tag + '|' + verify }, 'matterwrite');
      }
      if (user.includes('[Friend 任务事件]')) {
        const m = user.match(/"taskId":"([^"]+)"/);
        assert(m);
        const taskId = m[1];
        if (last.role !== 'tool') return tool('task_inspect', { taskId }, 'check');
        if (last.tool_call_id === 'check') {
          const detail = JSON.parse(last.content);
          assert.ok(detail.deliveryFiles.some((f) => f.path === fn));
          return tool(
            'task_review',
            { taskId, runId: detail.runId, verdict: 'done', summary: '两项资料已核实。' },
            'review',
          );
        }
        assert.equal(JSON.parse(last.content).status, 'done');
        return '报名资料核对完成。';
      }
      assert.ok(user.includes(tag) && user.includes(verify), '助理没有原始副本');
      assert.ok(!user.includes('CHANGED_SOURCE'));
      if (last.role === 'tool') {
        assert.ok(JSON.parse(last.content).taskId);
        return '已交给会务组。';
      }
      return tool(
        'task_create',
        {
          title: '核对报名资料',
          topic: '模型生成的标题不应覆盖事项',
          projectIndex: 2,
          goal: '只依据两份参考资料生成报名核对。',
        },
        'dispatch',
      );
    });
const client = await isolatedApp(server, exe, { live });
let page, app;
const state = () => page.evaluate(() => window.friendPi.snapshot());
const view = (id) => page.evaluate((id) => window.friendPi.view(id), id);
const btn = (name, loc = page) => loc.getByRole('button', { name, exact: true });
const modal = (name = '新建事项') => page.getByRole('dialog', { name, exact: true });
const input = () => page.getByRole('textbox', { name: '输入消息', exact: true });
const capture = async (name) => {
  await page.mouse.move(10, 10);
  await page.screenshot({ path: join(out, name + '.png'), scale: 'css', animations: 'disabled' });
};
const dirs = ['编辑组', '会务组'].map((name) => join(client.root, name));
for (const dir of dirs) mkdirSync(dir);
const ref1 = join(client.root, '报名须知.md'),
  ref2 = join(client.root, '会场信息.txt');
writeFileSync(ref1, text);
writeFileSync(ref2, extra);
const open = async () => {
  ({ app, page } = await client.launch());
  page.on('pageerror', (e) => proof.uiErrors.push(e.message));
  await input().waitFor();
  await app.evaluate(
    ({ dialog, shell }, { dirs, ref1, ref2 }) => {
      let fileNo = 0;
      dialog.showOpenDialog = async (_w, o) => ({
        canceled: false,
        filePaths: o.title === '关联本地项目' ? dirs : [fileNo++ === 0 ? ref1 : ref2],
      });
      shell.showItemInFolder = (file) => {
        globalThis.selectedMatterFile = file;
      };
    },
    { dirs, ref1, ref2 },
  );
};
async function menu(title, label, right = false) {
  if (right)
    await page.locator('.pia-matter > summary').filter({ hasText: title }).first().click({ button: 'right' });
  else await btn('事项操作：' + title).click();
  await page.getByRole('menuitem', { name: label, exact: true }).click();
}
try {
  await open();
  await btn('Doro助理').click();
  await btn('新建事项').waitFor();
  const owner = (await state()).assistantId;
  await input().fill(draft);
  const forbidden = await page.evaluate(
    async ({ id, parent }) => {
      try {
        await window.friendPi.act({
          type: 'createMatter',
          id,
          requestId: crypto.randomUUID(),
          title: '未选择的项目',
          goal: '',
          files: [],
          projects: [parent],
          dispatch: false,
        });
        return false;
      } catch {
        return true;
      }
    },
    { id: owner, parent: client.root },
  );
  assert.ok(forbidden);
  await btn('新建事项').click();
  const m = modal();
  await m.getByLabel('事项名称').fill(title);
  await btn('添加文件夹', m).click();
  await btn('移除项目 会务组', m).click();
  const picker = m.getByRole('combobox', { name: '选择关联项目' });
  await picker.fill('会务');
  await picker.press('Enter');
  await picker.press('Escape');
  await m.getByLabel('已关联项目').getByText('会务组', { exact: true }).waitFor();
  await btn('点击选择或拖入本地文件', m).click();
  await m.getByLabel('已选择参考资料').getByText('报名须知.md', { exact: true }).waitFor();
  await capture('01-create');
  await btn('新建事项', m).click();
  await m.waitFor({ state: 'hidden' });
  const data = await state();
  assert.equal(data.matters.length, 1);
  const record = data.matters[0];
  assert.equal(record.goal, '');
  assert.deepEqual(record.projects, dirs);
  assert.equal(record.references.length, 1);
  assert.equal(data.tasks.length, 0);
  assert.equal((await view(owner)).messages.length, 0);
  assert.equal(await input().inputValue(), draft);
  assert.ok(!JSON.stringify(data).includes(tag));
  assert.equal(server?.requests.length ?? 0, 0);
  proof.id = record.id;
  step('仅建档、二次选择项目、原草稿和资料隔离');
  const originalCard = await page.locator(`details[id="matter-${record.id}"]`).elementHandle();
  assert.ok(originalCard);
  await menu(title, '置顶', true);
  await page.locator(`details[id="matter-${record.id}"] .pia-matter-pin`).waitFor({ state: 'visible' });
  assert.ok((await state()).matters[0].pinned, '置顶失败');
  assert.equal(await originalCard.evaluate((node) => node.isConnected), true, '置顶后原事项卡片不应被卸载');
  await menu(title, '详情');
  await page.getByLabel('事项状态', { exact: true }).selectOption('doing');
  await eventually(async () => (await state()).matters[0].status === 'doing', '手动标记没有保存');
  await btn('编辑事项').click();
  const edit = modal('编辑事项');
  await edit.getByLabel('事项名称').fill(updated);
  await edit.getByLabel('事项目标').fill(goal);
  await btn('保存', edit).click();
  await page.getByRole('heading', { name: updated, exact: true }).waitFor();
  await page.getByRole('tab', { name: '资料 1' }).click();
  await btn('添加资料').click();
  await btn('在 Finder 中显示 会场信息.txt').waitFor();
  await btn('在 Finder 中显示 报名须知.md').click();
  const copy = await eventually(
    () => app.evaluate(() => globalThis.selectedMatterFile),
    '没有定位到资料副本',
  );
  assert.ok(copy.startsWith(join(client.data, 'matters', record.id) + '/'));
  assert.equal(readFileSync(copy, 'utf8'), text);
  writeFileSync(ref1, 'CHANGED_SOURCE');
  await btn('预览参考资料 报名须知.md').click();
  const preview = page.getByRole('region', { name: '参考资料预览' });
  await preview.getByText(text, { exact: true }).waitFor();
  await preview.getByRole('button', { name: '源码', exact: true }).click();
  assert.equal(await preview.locator('.file-source').textContent(), text);
  await capture('02-references');
  await btn('关闭参考资料预览').click();
  await btn('返回我的事项').click();
  await btn('打开事项搜索').click();
  const search = page.getByRole('searchbox', { name: '搜索事项' });
  await search.fill('会场信息.txt');
  await btn('事项操作：' + updated).waitFor();
  await search.press('Escape');
  await btn('引用整个事项').click();
  await page.getByText('引用整个事项 · ' + updated, { exact: true }).waitFor();
  await client.closeWindow();
  await open();
  await page.getByText('引用整个事项 · ' + updated, { exact: true }).waitFor();
  assert.equal(await input().inputValue(), draft);
  const cold = await state();
  const [item] = cold.matters;
  assert.ok(
    item.id === record.id &&
      item.status === 'doing' &&
      item.pinned &&
      item.goal === goal &&
      item.references.length === 2,
  );
  assert.equal(cold.tasks.length, 0);
  assert.equal((await view(owner)).messages.length, 0);
  assert.equal(server?.requests.length ?? 0, 0);
  step('置顶、编辑、追加资料、搜索、引用与重启');
  await capture('03-restored');
  await input().fill(prompt);
  await input().press('Enter');
  await eventually(
    async () => (await state()).tasks.length > 0 || server?.errors[0],
    '模型没有派发',
    live ? 90000 : 20000,
  );
  const run = await eventually(
    async () => {
      if (server?.errors.length) throw Error(server.errors[0]);
      const s = await state();
      if (s.tasks.some((t) => t.status === 'failed')) throw Error('委托执行失败');
      return (
        s.tasks.length === 1 &&
        s.tasks[0].status === 'done' &&
        s.sessions.find((x) => x.id === owner)?.status === 'idle' &&
        s
      );
    },
    '事项未核验完成',
    live ? 210000 : 30000,
  );
  const task = run.tasks[0];
  assert.equal(task.matterId, record.id);
  assert.equal(task.topic, updated);
  assert.deepEqual(
    run.matters.map((x) => x.id),
    [record.id],
  );
  assert.equal(run.matters[0].status, 'doing', '用户标记不随任务改变');
  assert.equal(task.workspace, dirs[1]);
  assert.equal(readFileSync(join(dirs[1], fn), 'utf8').trim(), tag + '|' + verify);
  assert.deepEqual(readdirSync(dirs[0]), []);
  assert.deepEqual(readdirSync(dirs[1]), [fn]);
  const worker = await view(task.sessionId),
    manager = await view(owner);
  const assignment = worker.messages.find((m) => m.role === 'user');
  assert.ok(assignment.materials.some((m) => m.text === text));
  assert.ok(assignment.materials.some((m) => m.text === extra));
  assert.ok(worker.messages.some((m) => m.file === fn && m.applied));
  const tools = manager.messages.filter((m) => m.role === 'tool' && !m.error).map((m) => m.tool);
  assert.ok(
    ['task_create', 'task_inspect', 'task_review'].every((t) => tools.includes(t)),
    JSON.stringify(tools),
  );
  proof.tools = tools;
  proof.file = { name: fn, project: 2, verified: true };
  proof.worker = task.sessionId;
  await capture('04-completed');
  await menu(updated, '详情');
  await page.getByRole('tab', { name: '任务 1' }).waitFor();
  await capture('05-detail');
  await page.getByRole('tab', { name: '资料 3' }).click();
  await page.getByRole('region', { name: '事项交付资料' }).waitFor();
  await capture('06-files');
  step('普通会话在第二项目生成文件，助理核验原件，手动状态保持');
  await btn('返回我的事项').click();
  const toggle = page.locator('.pia-material-toggle:visible').first();
  await toggle.click();
  await page.locator('.pia-matter-tiles').waitFor({ state: 'hidden' });
  await toggle.click();
  await page.locator('.pia-matter-tiles .pia-matter-tile-main').first().waitFor();
  await page.locator('.pia-matter-all:visible').first().click();
  await page
    .getByRole('tabpanel', { name: '事项资料' })
    .getByRole('region', { name: '事项交付资料' })
    .waitFor();
  await btn('返回我的事项').click();
  step('首页收放资料、全部直达资料页');
  if (await btn('展开侧栏').isVisible()) await btn('展开侧栏').click();
  await btn('Doro助理').click({ button: 'right' });
  await btn('初始化助理').click();
  await btn('确认初始化', modal('初始化助理')).click();
  const reset = await eventually(async () => {
    const s = await state();
    return s.assistantId !== owner && s.assistantId && s.tasks.length === 0 && s;
  }, '初始化未清除事项');
  assert.equal(reset.matters.length, 0);
  assert.ok(!existsSync(copy));
  assert.equal(readFileSync(ref1, 'utf8'), 'CHANGED_SOURCE');
  assert.equal(readFileSync(ref2, 'utf8'), extra);
  assert.equal(readFileSync(join(dirs[1], fn), 'utf8').trim(), tag + '|' + verify);
  assert.equal(reset.sessions.find((s) => s.id === task.sessionId)?.kind, 'chat');
  assert.deepEqual(proof.uiErrors, []);
  step('初始化清理副本，保留原文件及普通会话');
  proof.passed = true;
} catch (e) {
  await capture('failure').catch(() => {});
  if (server?.errors.length) console.error(server.errors.slice(0, 2));
  throw e;
} finally {
  writeFileSync(join(out, 'result.json'), JSON.stringify(proof, null, 2) + '\n');
  await client.close();
  await server?.close();
}
