// Opt-in, isolated desktop journey. Uses the supplied model only, never an existing Friend profile.
import { _electron as electron } from 'playwright-core';
import {
  mkdtempSync,
  mkdirSync,
  realpathSync,
  existsSync,
  readFileSync,
  writeFileSync,
  rmSync,
} from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import assert from 'node:assert/strict';

if (process.argv[2] !== '--live') throw Error('请显式指定 --live 以使用已配置的模型及公开论文检索服务');
const repo = resolve(import.meta.dirname, '..');
const supplied = process.argv[3] && process.argv[3] !== 'dev' ? resolve(process.argv[3]) : undefined;
const executablePath =
  supplied ?? join(repo, 'node_modules/electron/dist/Electron.app/Contents/MacOS/Electron');
const dist = supplied ? join(dirname(executablePath), '../Resources/app/dist-pi') : join(repo, 'dist-pi');
const out = resolve(process.argv[4] ?? 'output/desktop-live');
const artifact = JSON.parse(readFileSync(join(dist, 'build-info.json'), 'utf8'));
const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'friend-real-app-')));
const data = join(root, 'data'),
  home = join(root, 'home'),
  workspace = join(root, 'workspace');
for (const dir of [data, home, workspace]) mkdirSync(dir, { mode: 0o700 });
mkdirSync(out, { recursive: true, mode: 0o700 });
const env = {
  HOME: home,
  USER: 'friend-test',
  SHELL: '/bin/zsh',
  PATH: '/usr/bin:/bin:/usr/sbin:/sbin',
  LANG: 'zh_CN.UTF-8',
  TMPDIR: root,
  FRIEND_PI_DATA_DIR: data,
  FRIEND_WORKSPACE: workspace,
  PI_CODING_AGENT_DIR: join(root, 'pi'),
};
for (const k of [
  'FRIEND_MODEL',
  'FRIEND_CONTEXT_WINDOW',
  'FRIEND_API_KEY',
  'FRIEND_BASE_URL',
  'FRIEND_DISABLE_THINKING',
  'FRIEND_MAX_OUTPUT_TOKENS',
  'FRIEND_OUTPUT_TOKEN_FIELD',
]) {
  if (process.env[k]) env[k] = process.env[k];
}
if (!env.FRIEND_API_KEY || !env.FRIEND_MODEL || !env.FRIEND_BASE_URL) throw Error('环境变量缺少模型连接信息');
const checks = {
  started: new Date(),
  sourceSha256: artifact.sourceSha256,
  packaged: !!supplied,
  model: env.FRIEND_MODEL,
  events: [],
};
const hash = (data) => createHash('sha256').update(data).digest('hex');
const save = () =>
  writeFileSync(
    join(out, 'result.json'),
    JSON.stringify(checks, null, 2).replaceAll(env.FRIEND_API_KEY, '[redacted]'),
  );
const note = (stage, detail = {}) => {
  checks.events.push({ at: new Date(), stage, ...detail });
  console.log(stage);
  save();
};
const nonce = randomUUID().slice(0, 8);
let app, page;
const state = () => page.evaluate(() => window.friendPi.snapshot());
const view = (id) => page.evaluate((id) => window.friendPi.view(id), id);
const send = async (text) => {
  const box = page.getByRole('textbox', { name: '输入消息', exact: true });
  await box.fill(text);
  await box.press('Enter');
};
const idle = (s) => s && s.status === 'idle';
const command = (name) => name === 'run_shell' || name === 'run_tests';
const day = (y, m, d) => [y, m, d].map((n) => String(n).padStart(2, '0')).join('-');
function verifyRestrictions(task, v, content) {
  const start = new Date(v.messages.find((m) => m.role === 'user').at);
  const executed = day(start.getFullYear(), start.getMonth() + 1, start.getDate());
  // Check labelled generation dates only. The source publication and reporting period may differ.
  assert.match(content, /执行日期[^\d\n]{0,12}\d{4}[-/.年]\d{1,2}[-/.月]\d{1,2}/u);
  const stamped = content.replace(
    /^(# [^\n]{0,28}周报[^\d\n]{0,12})\d{4}[-/.年]\d{1,2}[-/.月]\d{1,2}日?\s*(?:至|到|—|~|～|–|-)\s*\d{4}[-/.年]\d{1,2}[-/.月]\d{1,2}日?/gmu,
    '$1',
  );
  const dates = Array.from(
    stamped.matchAll(
      /(?:(?:速读|整理|执行|生成|撰写|报告|编写|制作)日期|^# [^\n]{0,28}(?:速读|周报))[^\d\n]{0,12}(\d{4})[-/.年](\d{1,2})[-/.月](\d{1,2})/gmu,
    ),
    ([, y, m, d]) => day(y, m, d),
  );
  const commands = v.messages.filter((m) => command(m.tool));
  const exposed = v.tools.filter(command);
  note('execution-constraints', {
    taskId: task.id,
    restriction: task.terminalRestriction,
    exposed,
    attempts: commands.length,
    executed,
    dates,
  });
  assert.deepEqual(
    commands.map((m) => m.tool),
    [],
    '明确排除了终端，不应请求执行命令',
  );
  assert.ok(task.terminalRestriction, '委派时应传递终端限制');
  assert.deepEqual(exposed, [], '受限会话中不应列出命令工具');
  for (const date of dates) assert.equal(date, executed, '报告日期与实际执行日不一致');
}
const compact = (v) => ({
  sessionId: v.session.id,
  status: v.session.status,
  messages: v.messages.map((m) => ({
    id: m.id,
    role: m.role,
    at: m.at,
    tool: m.tool,
    searchProvider: m.tool === 'academic_search' && !m.error ? JSON.parse(m.text).provider : undefined,
    searchIndex: m.tool === 'academic_search' && !m.error ? JSON.parse(m.text).index : undefined,
    failureKind: m.failureKind,
    resultStatus: m.resultStatus,
    httpStatus: m.httpStatus,
    truncated: m.truncated,
    error: m.error,
    applied: m.applied,
    sources: m.sources,
    file: m.file,
    text: m.role === 'assistant' ? m.text.slice(0, 1300) : undefined,
  })),
});
async function wait(fn, timeout = 120000) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    const snapshot = await state();
    const value = await fn(snapshot);
    if (value) return value;
    for (const s of snapshot.sessions)
      if (s.status === 'failed' || s.status === 'interrupted' || s.status === 'waiting') {
        const v = await view(s.id);
        // Managed work must never require a permissions dialog. Ordinary requests are denied here.
        const request = v.pending.find((r) => r.kind === 'approval' && r.tool === 'run_shell');
        if (s.status === 'waiting' && request && !s.managed) {
          await page.evaluate((a) => window.friendPi.act(a), {
            type: 'answer',
            id: s.id,
            requestId: request.id,
            value: false,
          });
          note('denied-shell', { sessionId: s.id });
          continue;
        }
        note('unexpected-state', { ...compact(v), requests: v.pending.map((p) => p.title) });
        throw Error('意外会话状态 ' + s.status);
      }
    await delay(250);
  }
  throw Error('等待桌面执行超时');
}
async function launch() {
  app = await electron.launch({
    executablePath,
    cwd: workspace,
    env,
    timeout: 30000,
    args: [
      '--use-mock-keychain',
      '--disable-background-networking',
      '--force-color-profile=srgb',
      '--user-data-dir=' + join(root, 'chromium'),
      ...(supplied ? [] : [join(dist, 'main.cjs')]),
    ],
  });
  page = await app.firstWindow({ timeout: 30000 });
  page.setDefaultTimeout(14000);
  assert.equal(await app.evaluate(({ app }) => app.getPath('userData')), data);
  await page.getByRole('textbox', { name: '输入消息', exact: true }).waitFor();
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1470, 900));
}
const openManager = async () => {
  await page.getByRole('button', { name: 'Doro助理', exact: true }).click();
  await page.locator('[aria-label="Doro助理"][aria-current=true]').waitFor({ state: 'attached' });
  await page.locator('section[aria-label="我的事项"]').waitFor();
  return (await state()).assistantId;
};
const capture = async (name) => {
  await delay(350);
  await page.screenshot({ path: join(out, name + '.png') });
};
try {
  await launch();
  const first = (await state()).sessions.find((s) => s.kind === 'chat');
  assert.ok(first && first.workspace === workspace);
  await page.getByRole('button', { name: '终端', exact: true }).click();
  await page.locator('.pi-terminal-status.ready').waitFor();
  await page.locator('.pi-terminal-content').click();
  await page.keyboard.type('printf "%s" ' + nonce + ' > terminal.txt');
  await page.keyboard.press('Enter');
  await wait(() => existsSync(join(workspace, 'terminal.txt')), 6000);
  assert.equal(readFileSync(join(workspace, 'terminal.txt'), 'utf8'), nonce);
  await capture('01-terminal');
  await page.getByRole('button', { name: '关闭终端', exact: true }).click();
  note('terminal', { sessionId: first.id });
  await send('请读取 terminal.txt，回答里面的原始校验码，不要做其他操作。');
  const intro = await wait(async () => {
    const v = await view(first.id);
    return idle(v.session) && v.messages.some((m) => m.role === 'assistant') && v;
  });
  assert.ok(intro.messages.some((m) => m.tool === 'read' && !m.error));
  assert.ok(intro.messages.findLast((m) => m.role === 'assistant').text.includes(nonce));
  note('ordinary', compact(intro));
  const meter = page.locator('.pi-chat-area:not(.pi-side-chat) .pi-context-meter');
  await meter.click();
  const usagePanel = page.locator('.pi-context-popover');
  await usagePanel.waitFor();
  const recorded = await view(first.id);
  const latest = recorded.metrics?.latest;
  assert.ok(latest?.estimate?.tools && latest.estimate.results && latest.estimate.dialogue);
  assert.ok(await usagePanel.getByText('工具结果', { exact: false }).count());
  note('live-metrics', { metrics: recorded.metrics, context: recorded.context });
  await capture('01b-context');
  await page.keyboard.press('Escape');
  await usagePanel.waitFor({ state: 'hidden' });
  const aid = await openManager();
  assert.equal((await view(aid)).session.managed, true);
  assert.equal(await page.locator('.pi-permission-button').count(), 0);
  await send(
    '给我安排每天 23:58 的 AI 论文速读任务。只用内置读写和检索工具，不使用终端命令。每次通过 academic_search 检索 arXiv 的 retrieval-augmented generation 论文，选一篇用 fetch_url 读取摘要，写成 paper.md，含标题、原文链接和方法。现在仅安排，先不用执行。',
  );
  const created = await wait(
    (s) => s.tasks.length && idle(s.sessions.find((x) => x.id === aid)) && s.tasks[0],
  );
  assert.equal(created.status, 'scheduled');
  assert.equal(created.terminalRestriction, 'task', '定时委托应保存每次都有效的终端限制');
  assert.equal(created.runs.length, 0);
  assert.ok(created.next);
  assert.equal(new Date(created.next).getHours(), 23);
  assert.equal(new Date(created.next).getMinutes(), 58);
  note('schedule', { taskId: created.id, sessionId: created.sessionId, next: created.next });
  const count = (await view(aid)).messages.length;
  await send('今天的论文给我整理好了么？能查网络吗？只告诉我目前进度。');
  const reply = await wait(async () => {
    const v = await view(aid);
    return idle(v.session) && v.messages.length > count && v;
  });
  const rechecked = reply.messages
    .slice(count)
    .some((m) => ['task_inspect', 'task_list'].includes(m.tool) && !m.error);
  const answer = reply.messages.slice(count).findLast((m) => m.role === 'assistant')?.text ?? '';
  // An existing schedule is already included in the authoritative per-turn snapshot. Verify the actual answer as well as tool usage.
  note('status-evidence', { rechecked, reply: answer });
  assert.match(answer, /23[:：]58/);
  assert.match(answer, /没有|尚未|未执行|还没|未运行|未到|暂未/);
  const pending = await state();
  assert.equal(pending.tasks.length, 1);
  assert.equal(pending.tasks[0].runs.length, 0);
  note('status-without-extra-run', compact(reply));
  await capture('02-status');
  await send(
    '现在给原来的论文速读补一份，日程照旧。另外并行委派一个独立的普通会话做项目周报，写出 weekly.md。本周按周一到周日，只算本周三条，列出完成数和未完成项的原始行号、名称，保留校验码 ' +
      nonce +
      '。资料如下。第1行 上周日 归档 已完成。第2行 本周一 调研 已完成。第3行 本周二 改稿 已完成。第4行 本周二 复核 未完成。两个文件各自标注“执行日期：YYYY-MM-DD”，填写本次实际执行日期。两个任务各自用 write 写入新文件，不用终端，不要外发。结束后请核验两个交付并向我汇报。',
  );
  const both = await wait(
    (s) =>
      s.tasks.length > 2 || (s.tasks.length === 2 && s.tasks.every((t) => t.runs.length)) ? s : undefined,
    160000,
  );
  assert.equal(both.tasks.length, 2);
  assert.ok(both.tasks.every((t) => both.sessions.some((s) => s.id === t.sessionId && s.managed === true)));
  await capture('03-working');
  note('dispatched', {
    tasks: both.tasks.map((t) => ({
      title: t.title,
      taskId: t.id,
      sessionId: t.sessionId,
      runId: t.runs[0].id,
      status: t.status,
    })),
  });
  const result = await wait(
    (s) =>
      s.tasks.length >= 2 &&
      s.tasks.every((t) => ['done', 'failed'].includes(t.status)) &&
      idle(s.sessions.find((x) => x.id === aid)) &&
      s,
    330000,
  );
  assert.equal(result.tasks.length, 2);
  const weekly = result.tasks.find((t) => t.id !== created.id);
  assert.equal(weekly.next, undefined, '周报不应有任何未来执行');
  assert.equal(weekly.schedule, undefined);
  note('schedule-isolation', { weeklyScheduled: !!weekly.schedule, paperNext: created.next });
  for (const task of result.tasks) {
    const [initial, ...corrections] = task.runs.slice().reverse();
    const original = both.tasks.find((t) => t.id === task.id);
    assert.ok(original && initial.id === original.runs.at(-1).id && !initial.revisionOf);
    assert.equal(task.runs.filter((r) => !r.revisionOf).length, 1, '每个委托仅触发一次');
    assert.equal(task.runs.filter((r) => r.kind === 'manual').length, task.id === created.id ? 1 : 0);
    let previous = initial;
    for (const revision of corrections) {
      assert.equal(revision.revisionOf, previous.id);
      assert.equal(previous.status, 'revised');
      assert.equal(revision.kind, undefined);
      assert.equal(revision.sessionId, initial.sessionId);
      assert.equal(revision.delegationId, initial.delegationId);
      previous = revision;
    }
    note('execution-chain', {
      taskId: task.id,
      runs: task.runs.map((r) => ({
        id: r.id,
        kind: r.kind,
        status: r.status,
        revisionOf: r.revisionOf,
        activity: r.activity,
      })),
    });
  }
  assert.equal(result.tasks.find((t) => t.id === created.id).next, created.next);
  const manager = await view(aid);
  note('review', compact(manager));
  assert.ok(!manager.messages.some((m) => command(m.tool)), '助理本身也不能执行终端命令');
  await capture('04-reviewed');
  for (const task of result.tasks) {
    const v = await view(task.sessionId),
      isPaper = task.id === created.id,
      file = isPaper ? 'paper.md' : 'weekly.md';
    note('worker', { taskId: task.id, summary: task.summary, runId: task.runs[0].id, ...compact(v) });
    assert.equal(task.status, 'done');
    assert.ok(task.files.some((f) => f.path === file));
    assert.ok(v.messages.some((m) => m.tool === 'write' && m.applied && m.file === file));
    const content = readFileSync(join(task.workspace, file), 'utf8');
    verifyRestrictions(task, v, content);
    const card = page.locator('.pia-report-file').filter({ hasText: file });
    await card.waitFor();
    assert.equal(await card.count(), 1);
    await card.click();
    const reader = page.locator('.pia-preview:visible');
    await reader.locator('.pia-file-text:visible').first().waitFor();
    const source = reader.getByRole('button', { name: '源码', exact: true });
    if (await source.isVisible()) await source.click();
    const preview = reader.locator('pre.pia-file-text:visible');
    await preview.waitFor();
    assert.equal(await preview.textContent(), content, '汇报点击后应看到真实交付');
    const formatted = reader.getByRole('button', { name: '预览', exact: true });
    if (await formatted.isVisible()) await formatted.click();
    await capture(isPaper ? '05-paper-preview' : '06-weekly-preview');
    writeFileSync(join(out, file), content);
    note('file', { file, sha256: hash(content), openedFromReport: true });
    if (isPaper) {
      assert.ok(
        v.messages.some(
          (m) => m.tool === 'fetch_url' && !m.error && m.httpStatus >= 200 && m.httpStatus < 300,
        ),
        '实际读取网页的响应状态未记录',
      );
      assert.ok(
        task.runs.some((r) =>
          r.activity?.some(
            (item) =>
              item.tool === 'academic_search' && item.category === '内置联网检索' && item.count > item.failed,
          ),
        ),
      );
      for (const tool of ['academic_search', 'fetch_url'])
        assert.ok(v.messages.some((m) => m.tool === tool && !m.error && m.sources?.length));
      assert.ok(v.messages.some((m) => m.sources?.some((s) => content.includes(s.url))));
    } else {
      assert.ok(content.includes(nonce) && content.includes('复核') && content.includes('4'));
      assert.match(content, /2|二|两/);
      assert.match(content, /3|三/);
    }
  }
  assert.ok(manager.messages.filter((m) => m.tool === 'task_review' && !m.error).length >= 2);
  assert.ok(manager.messages.filter((m) => m.tool === 'task_inspect' && !m.error).length >= 2);
  await app.close();
  app = null;
  await launch();
  const restored = await state();
  assert.equal(restored.assistantId, aid);
  assert.equal(restored.tasks.length, 2);
  assert.equal(restored.tasks.find((t) => t.id === created.id)?.terminalRestriction, 'task');
  assert.ok((await view(first.id)).messages.some((m) => m.role === 'assistant' && m.text.includes(nonce)));
  assert.equal((await view(aid)).messages.length, manager.messages.length);
  note('cold-restart');
  if (!(await page.locator('.pi-manager-chat').isVisible())) await openManager();
  await page.locator('.pi-manager-chat .pia-related-item').first().waitFor({ state: 'attached' });
  const mainInput = page.getByRole('textbox', { name: '输入消息', exact: true });
  const draft = '助理主草稿，保留不发送。';
  await mainInput.fill(draft);
  const currentWeek = restored.tasks.find((t) => t.id === weekly.id);
  const fromReport = async (id) => {
    const chat = page.locator('.pi-manager-chat');
    const link = chat.locator('.pia-inline-task[data-task-id="' + id + '"]:visible').last();
    if (await link.count()) return link.click();
    const item = chat.locator('.pia-related-item[data-task-id="' + id + '"]').last();
    if (!(await item.isVisible()))
      await item
        .locator('xpath=ancestor::details[contains(@class,"pia-related-group")]')
        .locator('summary')
        .click();
    await item.locator('button').first().click();
  };
  const thread = page.locator('section.pia-task-thread');
  const sideInput = thread.getByRole('textbox', { name: /^侧栏输入消息/ });
  await fromReport(created.id);
  await sideInput.fill('这里是论文任务的独立草稿。');
  await fromReport(weekly.id);
  await thread.filter({ hasText: nonce }).waitFor();
  assert.equal(await sideInput.inputValue(), '');
  assert.equal(await thread.locator('.pi-permission-button').count(), 0);
  await capture('07-side-tasks');
  const before = await view(currentWeek.sessionId);
  const question =
    '只用 read 工具重新读一次本目录的 weekly.md，回复校验码与唯一未完成项的原始行号和名称，不修改文件，不用终端、不联网、不外发。';
  await sideInput.fill(question);
  await sideInput.press('Enter');
  const revised = await wait((s) => {
    const task = s.tasks.find((t) => t.id === weekly.id);
    return (
      task &&
      task.runs.length > currentWeek.runs.length &&
      ['done', 'failed'].includes(task.status) &&
      idle(s.sessions.find((x) => x.id === aid)) &&
      s
    );
  }, 150000);
  assert.equal(revised.tasks.length, 2);
  const done = revised.tasks.find((t) => t.id === weekly.id);
  assert.equal(done.sessionId, currentWeek.sessionId);
  assert.equal(done.takeover, false);
  assert.equal(done.status, 'done');
  assert.equal(done.schedule, undefined);
  const peer = revised.tasks.find((t) => t.id === created.id);
  assert.deepEqual(
    peer.runs.map((r) => r.id),
    restored.tasks.find((t) => t.id === created.id).runs.map((r) => r.id),
  );
  assert.equal(peer.next, created.next);
  const updated = await view(done.sessionId);
  const extra = updated.messages.slice(before.messages.length);
  assert.ok(extra.some((m) => m.role === 'user' && m.text === question));
  assert.ok(extra.some((m) => m.tool === 'read' && !m.error));
  assert.ok(!extra.some((m) => command(m.tool) || m.applied));
  const response = extra.findLast((m) => m.role === 'assistant')?.text;
  assert.ok(response.includes(nonce) && response.includes('复核') && /4|四/.test(response));
  assert.equal(await mainInput.inputValue(), draft);
  assert.equal(
    readFileSync(join(done.workspace, 'weekly.md'), 'utf8'),
    readFileSync(join(out, 'weekly.md'), 'utf8'),
  );
  const newManager = (await view(aid)).messages.slice(manager.messages.length);
  assert.ok(newManager.some((m) => m.tool === 'task_review' && !m.error));
  assert.ok(!newManager.some((m) => m.role === 'user' && m.text === question));
  note('continue-in-side-task', {
    task: done.id,
    session: done.sessionId,
    answer: response,
    tools: extra.map((m) => m.tool).filter(Boolean),
    review: newManager.filter((m) => m.tool).map((m) => m.tool),
    retainedDraft: true,
    peerUnchanged: true,
  });
  await capture('08-reviewed-follow-up');
  await page.getByRole('button', { name: '切换到任务对话 ' + peer.title, exact: true }).click();
  assert.equal(await sideInput.inputValue(), '这里是论文任务的独立草稿。');
  checks.passed = true;
} catch (e) {
  checks.passed = false;
  checks.error = String(e).replaceAll(env.FRIEND_API_KEY, '[redacted]').slice(0, 450);
  console.error(checks.error);
  process.exitCode = 1;
  try {
    await capture('failure');
    const snapshot = await state();
    for (const s of snapshot.sessions) note('diagnostic', compact(await view(s.id)));
  } catch {}
} finally {
  checks.finished = new Date();
  save();
  await app?.close().catch(() => {});
  rmSync(root, { recursive: true, force: true });
}
