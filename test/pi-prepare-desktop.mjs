// 独占前台串行：重开后真实聚焦只预热选中会话，切换回收普通预热，助理沿用原 PID 执行并退出回收。
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { eventually, fixture, isolatedApp, lastUser, repo, deferred } from './pi-desktop-fixture.mjs';
const exe = process.argv.slice(2).find((a) => !a.startsWith('--'));
const out = resolve(process.env.FRIEND_PI_TEST_OUTPUT ?? 'output/playwright', 'prepare');
const build = exe ? resolve(dirname(exe), '../Resources/app/dist-pi') : join(repo, 'dist-pi');
mkdirSync(out, { recursive: true });
const proof = {
  passed: false,
  sourceSha256: JSON.parse(readFileSync(join(build, 'build-info.json'), 'utf8')).sourceSha256,
  checks: [],
  errors: [],
  observations: [],
};
const check = (text) => proof.checks.push(text);
const observe = (stage, ids) => proof.observations.push({ stage, count: ids.length, ids });
const ORDINARY = '预载普通会话6281',
  ASSISTANT = 'Doro助理';
const EXECUTE = '助理执行验证6281。',
  ANSWER = '助理回复完成6281。';
const executionGate = deferred();
const answers = new Map(
  Object.entries({
    '普通一。': '普通回复一。',
    '普通二。': '普通回复二。',
    '助理一。': '助理回复一。',
    '助理二。': '助理回复二。',
    [EXECUTE]: { prefix: '助理执行中', content: ANSWER, hold: executionGate.promise },
  }),
);
const server = await fixture((body) => {
  const answer = answers.get(lastUser(body));
  assert.ok(answer, '未预期的模型请求正文');
  return answer;
});
const client = await isolatedApp(server, exe);
let app, page, mainPid;
const state = () => page.evaluate(() => window.friendPi.snapshot());
const view = (id) => page.evaluate((id) => window.friendPi.view(id), id);
const act = (action) => page.evaluate((action) => window.friendPi.act(action), action);
const input = () => page.getByRole('textbox', { name: '输入消息', exact: true });
const visible = (id) => page.locator(`[data-visible-session="${id}"]`);
// Limit matching to the isolated Electron instance. Never log process arguments.
const workerIds = () => {
  const { status, stdout } = spawnSync(
    '/usr/bin/pgrep',
    ['-P', String(mainPid), '-f', '.*--friend-pi-preload'],
    { encoding: 'utf8' },
  );
  if (status === 1) return [];
  assert.equal(status, 0);
  return stdout
    .trim()
    .split(/\s+/)
    .map(Number)
    .sort((a, b) => a - b);
};
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    if (err.code === 'ESRCH') return false;
    throw err;
  }
};
const modelCalls = () => server.requests.length + server.titles.length + server.suggestions.length;

async function launch() {
  ({ app, page } = await client.launch());
  mainPid = app.process().pid;
  page.on('pageerror', (e) => proof.errors.push(e.message));
  await input().waitFor();
}
const send = async (text) => {
  await input().fill(text);
  await input().press('Enter');
};
const waitIdle = (id, reply) =>
  eventually(
    async () => {
      const data = await view(id);
      return (
        data.session.status === 'idle' &&
        data.messages.some((m) => m.role === 'assistant' && m.text.includes(reply)) &&
        data
      );
    },
    '等待空闲回复：' + reply,
    30_000,
  );
const turn = async (id, text, reply) => {
  await send(text);
  await server.waitFor((b) => lastUser(b) === text, '未收到模型请求：' + text);
  await waitIdle(id, reply);
};
async function focusWindow() {
  await app.evaluate(({ app: host, BrowserWindow }) => {
    const win = BrowserWindow.getAllWindows()[0];
    host.focus({ steal: true });
    win.show();
    win.focus();
    win.webContents.focus();
  });
  await page.bringToFront();
  await eventually(() => page.evaluate(() => document.hasFocus()), '窗口未获得实际焦点');
}
async function refocus() {
  await app.evaluate(({ app: host }) => host.hide());
  await delay(150);
  await focusWindow();
}
async function select(id, title) {
  const row =
    title === ASSISTANT
      ? page.getByRole('button', { name: ASSISTANT, exact: true })
      : page.locator('[data-session-id="' + id + '"]').first();
  await eventually(() => row.isVisible().catch(() => false), '会话列表中不可见：' + title);
  await row.click();
  await visible(id).waitFor();
  await input().waitFor();
}
try {
  await launch();
  await act({ type: 'settings', patch: { desktop: { assistantEnabled: true, collapseOnAssistant: false } } });
  const ordinary = (await state()).sessions.find((s) => s.kind === 'chat');
  await act({ type: 'update', id: ordinary.id, patch: { title: ORDINARY } });
  await turn(ordinary.id, '普通一。', '普通回复一。');
  await turn(ordinary.id, '普通二。', '普通回复二。');
  await page.getByRole('button', { name: ASSISTANT, exact: true }).click();
  const assistant = { id: await eventually(async () => (await state()).assistantId, '助理未就绪') };
  await visible(assistant.id).waitFor();
  await turn(assistant.id, '助理一。', '助理回复一。');
  await turn(assistant.id, '助理二。', '助理回复二。');
  assert.equal(server.requests.length, 4);
  check('建立普通会话与助理并各发送两条消息形成历史');

  await client.closeWindow();
  await launch();
  const quiet = modelCalls();
  await focusWindow();
  await select(ordinary.id, ORDINARY);
  await refocus();
  await delay(600);
  const ordinaryWarm = await eventually(() => {
    const ids = workerIds();
    return ids.length === 1 && ids;
  }, '选回普通会话后未出现唯一预热 worker');
  observe('ordinary-warm', ordinaryWarm);
  assert.equal(modelCalls(), quiet, '选回普通会话不得触发模型请求');
  await refocus();
  await delay(600);
  assert.deepEqual(workerIds(), ordinaryWarm, '重复聚焦不应重建预热 worker');
  assert.equal(modelCalls(), quiet, '重复聚焦不得触发模型请求');
  proof.preparationRequests = modelCalls() - quiet;
  check('退出重开并实际聚焦后，选回普通会话只预热一个 worker 且零模型请求；重复聚焦不重建');

  await select(assistant.id, ASSISTANT);
  const assistantWarm = await eventually(() => {
    const ids = workerIds();
    return ids.length === 1 && ids[0] !== ordinaryWarm[0] && ids;
  }, '切换助理后普通预热进程未回收或助理未预热');
  assert.equal(alive(ordinaryWarm[0]), false, '普通预热进程应已回收');
  observe('assistant-warm', assistantWarm);
  assert.equal(modelCalls(), quiet, '切换会话不得触发模型请求');
  check('切换到助理后普通预热 worker 被回收并出现唯一助理预热 worker');

  const [assistantPid] = assistantWarm;
  await send(EXECUTE);
  await server.waitFor((b) => lastUser(b) === EXECUTE, '助理执行请求未到达模型', 30_000);
  const executing = workerIds();
  assert.deepEqual(executing, [assistantPid], '发送时应沿用助理原预热 PID 作为执行进程');
  assert.equal(server.requests.length, 5);
  observe('assistant-executing', executing);
  executionGate.resolve();
  await waitIdle(assistant.id, ANSWER);
  await page.locator('.pi-message-assistant').filter({ hasText: ANSWER }).last().waitFor();
  check('发送助理消息时沿用原预热 PID 作为执行进程并收到真实 SSE 回复');

  await client.closeWindow();
  await eventually(
    () => !alive(assistantPid) && !alive(ordinaryWarm[0]) && workerIds().length === 0,
    '退出后未回收预热或执行进程',
  );
  observe('after-exit', workerIds());
  check('退出应用后预热与执行进程均已回收');

  // 首次非 composing 输入应在可见聚焦下立即预热当前会话；挂载与聚焦仍走延后路径。
  // 冻结渲染器定时器，只观察输入事件本身是否直接触发预热，不依赖毫秒数或睡眠。
  await launch();
  const quietInput = modelCalls();
  await page.evaluate(() => {
    const held = new Map();
    let seq = 0;
    const realSetTimeout = window.setTimeout;
    const realClearTimeout = window.clearTimeout;
    window.setTimeout = (fn, _ms, ...args) => {
      if (typeof fn !== 'function') return realSetTimeout(fn, 0, ...args);
      const id = ++seq;
      held.set(id, () => fn(...args));
      return id;
    };
    window.clearTimeout = (id) => void held.delete(id);
    window.__releaseHeldTimers = () => {
      window.setTimeout = realSetTimeout;
      window.clearTimeout = realClearTimeout;
      const pending = [...held.values()];
      held.clear();
      for (const run of pending) run();
    };
  });
  const baselineWorkers = workerIds();
  try {
    const ordinaryVisible = await visible(ordinary.id)
      .isVisible()
      .catch(() => false);
    const target = ordinaryVisible
      ? { id: assistant.id, title: ASSISTANT }
      : { id: ordinary.id, title: ORDINARY };
    await select(target.id, target.title);
    await focusWindow();
    assert.deepEqual(workerIds(), baselineWorkers, '挂载与聚焦不应立即新建预热 worker');
    const beforeInputWorkers = workerIds();
    await input().click();
    await page.keyboard.type('a');
    const inputWarm = await eventually(() => {
      const ids = workerIds();
      return ids.length === 1 && !beforeInputWorkers.includes(ids[0]) && ids;
    }, '首次真实输入后未立即预热当前会话');
    observe('input-warm', inputWarm);
    assert.equal(modelCalls(), quietInput, '输入预热不得触发模型请求');
    await input().fill('');
    check('可见聚焦下首次非 composing 输入立即预热当前会话且零模型请求，挂载与聚焦仍延后');
  } finally {
    await page.evaluate(() => window.__releaseHeldTimers?.()).catch(() => {});
  }
  await client.closeWindow();
  await eventually(() => workerIds().length === 0, '输入预热回归后退出未回收预热进程');

  assert.deepEqual(proof.errors, []);
  assert.deepEqual(server.errors, []);
  assert.deepEqual(server.blocked, []);
  proof.passed = true;
  console.log('PASS prepare ' + proof.checks.length);
} catch (error) {
  proof.errors.push(error instanceof Error ? error.message : String(error));
  throw error;
} finally {
  executionGate.resolve();
  writeFileSync(join(out, 'result.json'), JSON.stringify(proof, null, 2) + '\n');
  await client.close();
  await server.close();
}
