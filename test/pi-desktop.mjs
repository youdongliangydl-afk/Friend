#!/usr/bin/env node
// Run after building dist-pi. Optional argument: absolute path to the packaged Friend executable.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import {
  deferred,
  eventually,
  fixture,
  isolatedApp,
  lastUser,
  model,
  repo,
  tool,
  toolNames,
  toolText,
  userTexts,
} from './pi-desktop-fixture.mjs';

const executable = process.argv[2];
if (process.argv.length > 3) throw new Error('用法：node test/pi-desktop.mjs [App 可执行文件绝对路径]');
const parentOutput = resolve(process.env.FRIEND_PI_TEST_OUTPUT ?? join(repo, 'output/playwright/pi-desktop'));
const output = join(parentOutput, new Date().toISOString().replace(/[:.]/g, '-') + '-' + process.pid);
mkdirSync(output, { recursive: true });
const prefix = 'PI-DESKTOP-';
const prompts = {
  oldDraft: '请创建交接.md。先写完成比例，再写待办。',
  newDraft: '补充要求，待办放在第一行，完成比例放第二行。',
  material: '请按附件核对三条记录，使用两步计划反馈完成情况。',
  simple: `${prefix}A 第一个独立会话，请解释如何核对本地资料。`,
  make: `${prefix}FILE 创建一个独立测试报告，读回文件并核对内容。`,
  edit: `${prefix}EDIT 更新报告的唯一标记，然后汇报。`,
  ask: `${prefix}ASK 信息不完整时先询问我，然后再回答。`,
  work: `${prefix}WORK 开始一个持续工作的流程，允许中途修正。`,
  next: `${prefix}NEXT 本轮结束后执行这条排队要求。`,
  steer: `${prefix}STEER 优先改为只核对最新要求。`,
  stop: `${prefix}STOP 给出分段输出，直到被我停止。`,
  stoppedQueue: `${prefix}STOPPEDQUEUE 这条待处理消息必须可取回。`,
  recovery: `${prefix}RECOVER 停止后重新发送新请求。`,
  second: `${prefix}B 这里是独立的第二个会话。`,
  reopened: `${prefix}REOPEN 关闭并重开应用后继续原会话。`,
  quote: `${prefix}QUOTE 针对引用的原文追问。`,
  side: `${prefix}SIDE 针对第一条回复单独追问。`,
  fork: `${prefix}FORK 从第一条回复另开分支讨论。`,
  plan: `${prefix}PLAN 规划一个简单文件任务，确认计划之后还需要单独批准写入。`,
  goal: `${prefix}GOAL 验证目标流程能够明确汇报完成依据。`,
  team: `${prefix}TEAM 委派一个独立子任务并核对实际结果。`,
  child: `${prefix}CHILD 独立核对任务样本 CEDAR_3921。`,
  scheduleStart: `${prefix}SCHED 为独立会话配置定时并检查终端。`,
  scheduledText: `${prefix}SCHEDULED 这条以后按计划发送。`,
};
const report = 'desktop-report.md';
const firstVersion = '# 独立报告\n\n版本标记 ALDER_6281\n';
const secondVersion = firstVersion.replace('ALDER_6281', 'BETULA_7592');
const firstAnswer = '独立会话 A：先读取资料，再用可验证的结果汇报。';
const gates = { work: deferred(), steer: deferred(), stop: deferred() };
const sha256 = (file) => createHash('sha256').update(readFileSync(file)).digest('hex');
function captureBuild() {
  const directory = executable
    ? resolve(dirname(executable), '../Resources/app/dist-pi')
    : join(repo, 'dist-pi');
  const manifestPath = join(directory, 'build-info.json');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  const hashes = Object.fromEntries(
    Object.keys(manifest.files).map((name) => [name, sha256(join(directory, name))]),
  );
  assert.deepEqual(hashes, manifest.files, '测试构建与自身发布清单不一致');
  return {
    directory,
    manifestSha256: sha256(manifestPath),
    hashes,
    ...(executable && { executableSha256: sha256(executable) }),
  };
}
const outcome = {
  started: new Date().toISOString(),
  output,
  executable: executable ?? 'dist-pi/main.cjs',
  steps: [],
};
let harness;
let endpoint;
let app;
let page;
let stepName = '初始化';
const rendererErrors = [];
const unexpected = [];

function mock(body) {
  const latest = lastUser(body);
  const last = body.messages.at(-1);
  const receipt = last?.role === 'tool' ? last.tool_call_id : undefined;
  const has = (marker) => latest.includes(prefix + marker + ' ');
  if (latest === prompts.oldDraft) {
    return tool('write', { path: '交接.md', content: '2/3\nA2｜搜索联调｜小周' }, 'call_old_draft');
  }
  if (latest === prompts.newDraft) {
    if (receipt === 'call_new_draft') return '已按新稿写入。';
    return tool('write', { path: '交接.md', content: 'A2｜搜索联调｜小周\n2/3' }, 'call_new_draft');
  }
  if (latest.includes(prompts.material)) {
    assert.match(latest, /A2,搜索联调,小周/);
    if (receipt === 'call_mat_plan') return '三项中有两项已完成，剩余 A2。';
    return tool(
      'update_plan',
      {
        steps: [
          { id: 'rows', text: '核对清单', status: 'completed' },
          { id: 'pending', text: '确认未完成项', status: 'completed' },
        ],
      },
      'call_mat_plan',
    );
  }
  if (has('A')) return firstAnswer;
  if (has('FILE')) {
    if (receipt === 'call_desktop_plan')
      return tool('write', { path: report, content: firstVersion }, 'call_desktop_write');
    if (receipt === 'call_desktop_write') {
      assert.match(toolText(body).at(-1), /applied/, '批准后模型实际收到写入回执');
      return tool('read', { path: report }, 'call_desktop_read');
    }
    if (receipt === 'call_desktop_read') {
      assert.match(toolText(body).at(-1), /ALDER_6281/, '实际读取文件原文');
      return '报告已生成并核对，版本标记 ALDER_6281。';
    }
    return tool(
      'update_plan',
      {
        steps: [
          { id: 'create', text: '创建报告', status: 'in_progress' },
          { id: 'verify', text: '核对文件', status: 'pending' },
        ],
      },
      'call_desktop_plan',
    );
  }
  if (has('EDIT')) {
    if (receipt === 'call_desktop_edit') {
      assert.match(toolText(body).at(-1), /applied/);
      return '已更新报告为 BETULA_7592。';
    }
    return tool('edit', { path: report, oldText: 'ALDER_6281', newText: 'BETULA_7592' }, 'call_desktop_edit');
  }
  if (has('ASK')) {
    if (receipt === 'call_desktop_ask') {
      assert.match(toolText(body).at(-1), /中文简报/, '澄清回答进入模型上下文');
      return '澄清完成：将输出中文简报。';
    }
    return tool(
      'ask_user',
      { question: '你希望交付什么格式？', options: ['中文简报', '英文报告'] },
      'call_desktop_ask',
    );
  }
  if (has('WORK')) {
    if (receipt === 'call_desktop_list') return '初始工作完成，未收到更改。';
    return {
      ...tool('list', { path: '.' }, 'call_desktop_list'),
      prefix: '正在处理初始任务，请稍候。',
      hold: gates.work.promise,
    };
  }
  if (has('STEER'))
    return { prefix: '已收到运行中修正。', content: '即时纠偏已应用。', hold: gates.steer.promise };
  if (has('NEXT')) return '下一轮单独执行完毕。';
  if (has('STOP'))
    return {
      prefix: '分段输出开始，等待停止。',
      content: '不应该收到这段最终输出。',
      hold: gates.stop.promise,
    };
  if (has('RECOVER')) return '停止之后新的请求已完成。';
  if (has('B')) return '独立会话 B：本会话独立回答。';
  if (has('REOPEN')) return '应用重新打开后的续聊完成。';
  if (has('QUOTE')) {
    assert.ok(latest.includes(firstAnswer), '实际后续模型输入包含显式引文');
    return '已针对原文继续讨论。';
  }
  if (has('SIDE')) return '侧边对话有了独立结论。';
  if (has('FORK')) return '分支会话独立完成。';
  if (has('PLAN')) {
    if (receipt === 'call_desktop_plan_confirm') {
      assert.match(toolText(body).at(-1), /approved/, '已批准计划才能进入执行模式');
      assert.ok(toolNames(body).includes('write'), '计划确认之后才恢复写能力');
      return tool('write', { path: 'denied-file.txt', content: '不得写入' }, 'call_desktop_denied_write');
    }
    if (receipt === 'call_desktop_denied_write') {
      assert.match(toolText(body).at(-1), /拒绝|rejected/, '具体写入拒绝须反馈给模型');
      return '计划已批准，但具体写入已拒绝，文件未创建。';
    }
    assert.ok(
      toolNames(body).includes('confirm_plan') &&
        !toolNames(body).includes('write') &&
        !toolNames(body).includes('run_shell'),
      '计划模式必须向模型提供只读工具集',
    );
    return tool(
      'confirm_plan',
      { steps: [{ id: 'one', text: '先确认要写入的报告', status: 'pending' }] },
      'call_desktop_plan_confirm',
    );
  }
  if (has('GOAL')) {
    assert.ok(toolNames(body).includes('finish_goal'), '目标模式必须具备完成/阻塞回执工具');
    return '目标已完成第一项检查，仍需继续核验。';
  }
  if (latest.includes('请对照原始目标继续核验交付') && userTexts(body).includes(prompts.goal)) {
    if (receipt === 'call_desktop_goal') {
      assert.match(toolText(body).at(-1), /verified:ALDER_6281/);
      return '目标已核验，依据保留。';
    }
    assert.ok(toolNames(body).includes('finish_goal'), '自动续作保留目标工具');
    return tool(
      'finish_goal',
      { status: 'completed', summary: '已完成指定检查', evidence: 'verified:ALDER_6281' },
      'call_desktop_goal',
    );
  }
  if (has('TEAM')) {
    if (receipt === 'call_desktop_spawn') {
      const child = JSON.parse(toolText(body).at(-1));
      assert.ok(child.id, '任务派发须返回真实子会话标识');
      return tool('wait_agent', { id: child.id, timeoutMs: 30000 }, 'call_desktop_wait_agent');
    }
    if (receipt === 'call_desktop_wait_agent') {
      const child = JSON.parse(toolText(body).at(-1));
      assert.equal(child.status, 'idle');
      assert.match(child.summary, /子任务已独立核对 CEDAR_3921/);
      return '已核对子任务结果 CEDAR_3921。';
    }
    return tool('spawn_agent', { title: '独立子任务核对', prompt: prompts.child }, 'call_desktop_spawn');
  }
  if (has('SCHED')) return '会话已准备进行独立日程和终端检查。';
  if (has('CHILD')) {
    assert.deepEqual(userTexts(body), [prompts.child], '子 Agent 不得复制父会话历史');
    assert.ok(!toolNames(body).includes('spawn_agent'), '子 Agent 不递归派发');
    return '子任务已独立核对 CEDAR_3921。';
  }
  unexpected.push(latest);
  throw new Error('未声明的模型请求：' + latest.slice(0, 200));
}

const button = (name) => page.getByRole('button', { name, exact: true });
const input = () => page.getByRole('textbox', { name: '输入消息', exact: true });
const panel = () => page.locator('aside[aria-label="工作台"]');
const overview = () => page.locator('aside[aria-label="工作台概览"]');
const chat = () => page.locator('.pi-chat-area');
const assistantMessage = (text) =>
  chat().locator('.pi-message-assistant .pi-message-body').filter({ hasText: text });
const row = (id) => page.locator(`[data-session-id="${id}"]`);
const snapshot = () => page.evaluate(() => window.friendPi.snapshot());
const view = (id) => page.evaluate((id) => window.friendPi.view(id), id);
const req = (prompt, extra = () => true) =>
  endpoint.waitFor((body) => lastUser(body).includes(prompt) && extra(body), '模型未收到请求：' + prompt);
const completed = (id) =>
  eventually(
    async () =>
      ['idle', 'failed', 'interrupted'].includes((await view(id)).session.status) && (await view(id)),
    '会话未结束：' + id,
  );
async function waitAnswer(id, text) {
  await assistantMessage(text).last().waitFor();
  const settled = await completed(id);
  assert.equal(settled.session.status, 'idle', settled.session.error);
  assert.ok(
    settled.messages.some((m) => m.role === 'assistant' && m.text.includes(text)),
    '持久会话含指定答复',
  );
  return settled;
}
async function capture(name) {
  await page.mouse.move(10, 10);
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({ path: join(output, name + '.png'), animations: 'disabled', scale: 'css' });
}
async function applyFonts(desktop) {
  await page.evaluate((desktop) => window.friendPi.act({ type: 'settings', patch: { desktop } }), desktop);
  await page.evaluate(() => document.fonts.ready);
}
async function fontStyle(locator) {
  return locator.evaluate((node) => {
    const { fontFamily, fontSize } = getComputedStyle(node);
    return { fontFamily, fontSize };
  });
}
async function checkCodeFont(code, name) {
  await applyFonts({ bodyFont: 'charter', codeFont: 'jetbrains', codeSize: 16 });
  await eventually(async () => {
    const { fontFamily, fontSize } = await fontStyle(code);
    return fontFamily.includes('JetBrains Mono') && fontSize === '16px';
  }, '代码字体未实际应用');
  const prose = chat().locator('.pi-message-body').last();
  const body = await fontStyle((await prose.count()) ? prose : page.locator('body'));
  assert.match(body.fontFamily, /Charter/, '普通正文未实际使用 Charter');
  await capture(name);
  await applyFonts({ bodyFont: 'system', codeFont: 'system', codeSize: 13 });
  await eventually(async () => {
    const { fontFamily, fontSize } = await fontStyle(code);
    return !fontFamily.includes('JetBrains Mono') && fontSize === '13px';
  }, '代码字体和字号未恢复默认');
}
async function step(name, run) {
  stepName = name;
  const started = Date.now();
  console.log(`RUN  ${name}`);
  try {
    await run();
    outcome.steps.push({ name, status: 'PASS', durationMs: Date.now() - started });
    console.log(`PASS ${name}`);
  } catch (error) {
    outcome.steps.push({
      name,
      status: 'FAIL',
      durationMs: Date.now() - started,
      error: String(error?.stack ?? error),
    });
    throw error;
  }
}
async function resize(width, height) {
  await app.evaluate(
    ({ BrowserWindow }, size) => BrowserWindow.getAllWindows()[0].setContentSize(...size),
    [width, height],
  );
  await page.waitForFunction(
    ([w, h]) => Math.abs(innerWidth - w) <= 1 && Math.abs(innerHeight - h) <= 1,
    [width, height],
  );
  await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
}
async function openApp() {
  assert.deepEqual(captureBuild(), outcome.build, '执行期间候选构建发生变化');
  ({ app, page } = await harness.launch());
  page.on('pageerror', (error) => rendererErrors.push(error.message));
  await page.getByRole('button', { name: '新建会话', exact: true }).waitFor();
  await input().waitFor();
  const config = await snapshot();
  assert.ok(
    config.settings.profiles.some((p) => p.model === model && p.active),
    '隔离模型应是活动模型',
  );
}
async function newChat() {
  const before = new Set((await snapshot()).sessions.map((item) => item.id));
  await button('新建会话').click();
  const session = await eventually(
    async () => (await snapshot()).sessions.find((item) => !before.has(item.id) && item.kind === 'chat'),
    '新建会话未持久化',
  );
  await row(session.id).locator('button[aria-current="true"]').waitFor();
  await input().waitFor();
  return session;
}
async function chooseSession(id) {
  await row(id).locator('button').first().click();
  await row(id).locator('button[aria-current="true"]').waitFor();
  await input().waitFor();
}
async function showWorkspaceTab(label) {
  await button('添加标签页').click();
  await page.getByRole('menuitem', { name: label, exact: true }).click();
}
async function openWorkbench() {
  if (!(await panel().isVisible()) && !(await overview().isVisible())) {
    await page.locator('.pi-titlebar').getByRole('button', { name: '工作台', exact: true }).click();
  }
  if (await overview().isVisible())
    await overview()
      .getByRole('button', { name: /^工作台/ })
      .click();
  await panel().waitFor();
}
async function send(text, mode = '发送') {
  await input().fill(text);
  await button(mode).click();
}
function safeFile(session, path) {
  const relativeWorkspace = relative(harness.root, session.workspace);
  assert.ok(
    relativeWorkspace &&
      relativeWorkspace !== '..' &&
      !relativeWorkspace.startsWith('../') &&
      !isAbsolute(relativeWorkspace),
    '工作目录须位于隔离测试目录',
  );
  return join(session.workspace, path);
}
let a;
let b;
try {
  outcome.build = captureBuild();
  outcome.tests = {
    desktop: sha256(join(repo, 'test/pi-desktop.mjs')),
    fixture: sha256(join(repo, 'test/pi-desktop-fixture.mjs')),
  };
  endpoint = await fixture(mock);
  harness = await isolatedApp(endpoint, executable);
  const settingsDir = join(harness.data, 'pi-settings');
  mkdirSync(settingsDir, { recursive: true });
  writeFileSync(join(settingsDir, 'preferences.json'), JSON.stringify({ desktop: { startupView: 'last' } }),
    { mode: 0o600, flag: 'wx' });
  await step('00 附件快照与两步完成状态', async () => {
    await openApp();
    await resize(1360, 850);
    await page.emulateMedia({ colorScheme: 'light' });
    const session = await newChat();
    const original = 'A1,原型评审,已完成\nA2,搜索联调,小周\nA3,界面走查,已完成';
    const filename = safeFile(session, '验收清单.csv');
    writeFileSync(filename, original);
    await input().fill('@验收');
    await page.getByRole('option', { name: '验收清单.csv' }).click();
    assert.equal(await input().inputValue(), '');
    await send(prompts.material);
    await waitAnswer(session.id, '剩余 A2');
    await eventually(
      async () => (await view(session.id)).session.title.startsWith('概括'),
      'Pi 没有更新首轮标题',
    );
    assert.ok(endpoint.titles.length);
    assert.ok(
      !JSON.stringify(endpoint.titles[0].body).includes('A2,搜索联调,小周'),
      '生成标题不发送附件正文',
    );
    writeFileSync(filename, '文件已被修改');
    const bubble = chat().locator('.pi-message-user');
    assert.equal(await bubble.locator('.pi-user-text').innerText(), prompts.material);
    assert.equal(await bubble.locator('.pi-sent-chip').count(), 1);
    if (!(await overview().isVisible()))
      await page.locator('.pi-titlebar').getByRole('button', { name: '工作台' }).click();
    await overview().getByText('进度 · 2/2').waitFor();
    assert.equal(await overview().locator('li[data-state="completed"]').count(), 2);
    await capture('00-attachment-progress');
    await bubble.getByRole('button', { name: '验收清单.csv' }).click();
    assert.equal(
      await page.getByRole('dialog', { name: '验收清单.csv' }).locator('pre').textContent(),
      original,
    );
    await capture('00-snapshot');
    await button('关闭附件').click();
  });
  await step('00B 审批中纠偏，只能批准新稿，单击查看交付与变更', async () => {
    const s = await newChat();
    await send(prompts.oldDraft);
    const first = page.locator('[data-request-id]');
    await first.waitFor();
    const oldId = await first.getAttribute('data-request-id');
    assert.doesNotMatch(await first.innerText(), /\/dev\/null|@@ -/);
    await capture('00B-draft');
    await input().fill(prompts.newDraft);
    await input().press('Enter');
    await button('批准新稿').waitFor();
    assert.notEqual(await first.getAttribute('data-request-id'), oldId);
    assert.equal(existsSync(safeFile(s, '交接.md')), false);
    assert.equal((await view(s.id)).messages.filter((m) => m.outcome === 'superseded').length, 1);
    assert.match(await first.locator('.pi-line-diff').innerText(), /A2.*小周\s+2\s+\+ 2\/3/);
    await checkCodeFont(first.locator('.pi-line-diff'), '00B-steered-font');
    await capture('00B-steered');
    await button('批准新稿').click();
    await waitAnswer(s.id, '已按新稿写入');
    await eventually(
      async () => (await view(s.id)).session.title.startsWith('概括'),
      '首轮纠偏后未生成短标题',
    );
    assert.equal(endpoint.titles.filter((r) => lastUser(r.body) === prompts.oldDraft).length, 1);
    assert.equal(endpoint.titles.filter((r) => lastUser(r.body) === prompts.newDraft).length, 0);
    assert.equal(readFileSync(safeFile(s, '交接.md'), 'utf8'), 'A2｜搜索联调｜小周\n2/3');
    assert.equal(await chat().locator('.pi-tool-error-count').count(), 0);
    const delivered = chat().locator('.pi-file-card').filter({ hasText: '交接.md' });
    assert.equal(await delivered.count(), 1, '撤回的提案不能变成交付');
    await delivered.click();
    await panel().locator('.pwb-code').filter({ hasText: 'A2' }).waitFor();
    const versionRow = panel().locator('.pwb-version');
    assert.equal(await versionRow.locator('option:checked').innerText(), '最新交付 · 第 1 版');
    assert.match(await versionRow.locator('time').innerText(), /\d{2}:\d{2}/);
    assert.ok(await versionRow.evaluate((node) => node.scrollWidth <= node.clientWidth + 1));
    await panel().getByText('查看本轮变更', { exact: true }).click();
    await panel().locator('.pi-line-diff').filter({ hasText: '小周' }).waitFor();
    await capture('00B-delivery');
    await button('关闭工作台').click();
  });
  await step('01 首次启动、临时会话和真实 SSE 普通问答', async () => {
    a = await newChat();
    assert.equal(relative(join(harness.data, 'workspaces'), a.workspace), a.id, '临时会话应生成独立工作区');
    await page.getByRole('heading', { name: '今天想完成什么？' }).waitFor();
    assert.equal(await panel().isVisible(), false, '新建普通会话默认不打开工作台');
    assert.equal(await overview().isVisible(), false, '新建普通会话默认不打开工作台概览');
    const welcomePosition = await input().evaluate((element) => {
      const chat = element.closest('.pi-chat-area').getBoundingClientRect();
      const box = element.getBoundingClientRect();
      return (box.top + box.height / 2 - chat.top) / chat.height;
    });
    assert.ok(welcomePosition > 0.32 && welcomePosition < 0.68, '新会话输入应在正文区域中央');
    await capture('01-new-light');
    await send(prompts.simple);
    const request = await req(prompts.simple);
    assert.equal(userTexts(request.body).length, 1);
    const result = await waitAnswer(a.id, firstAnswer);
    assert.equal(result.messages.filter((m) => m.role === 'user').length, 1);
    await page.getByRole('heading', { name: '今天想完成什么？' }).waitFor({ state: 'hidden' });
    const conversationPosition = await input().evaluate((element) => {
      const chat = element.closest('.pi-chat-area').getBoundingClientRect();
      const box = element.getBoundingClientRect();
      return (box.top + box.height / 2 - chat.top) / chat.height;
    });
    assert.ok(conversationPosition > 0.7, '发送首条后输入应落到底部');
    await capture('02-simple-answer');
  });
  await step('02 真实审批、计划、生成和读取文件，工作台展示', async () => {
    const file = safeFile(a, report);
    await send(prompts.make);
    const approval = page.locator('[data-request-id]').filter({ hasText: report });
    await approval.waitFor();
    assert.equal(existsSync(file), false, '批准前工作区没有报告');
    await capture('03-approval');
    await approval.getByRole('button', { name: '批准本次', exact: true }).click();
    const done = await waitAnswer(a.id, '报告已生成并核对，版本标记 ALDER_6281。');
    assert.equal(readFileSync(file, 'utf8'), firstVersion);
    assert.ok(done.messages.some((m) => m.tool === 'read' && m.text.includes('ALDER_6281')));
    await openWorkbench();
    await panel().waitFor();
    await showWorkspaceTab('进度');
    await panel().getByText('创建报告', { exact: false }).first().waitFor();
    await capture('04-workbench-activity');
    await showWorkspaceTab('交付');
    await panel()
      .getByRole('button', { name: new RegExp(report.replace('.', '\\.')) })
      .click();
    await panel().getByText('ALDER_6281', { exact: false }).first().waitFor();
    await capture('05-workbench-delivery');
    await button('关闭工作台').click();
  });
  await step('03 同名文件第二版本、变更面板和恢复旧版预览', async () => {
    await send(prompts.edit);
    const approval = page.locator('[data-request-id]').filter({ hasText: report });
    await approval.waitFor();
    assert.equal(readFileSync(safeFile(a, report), 'utf8'), firstVersion);
    await approval.getByRole('button', { name: '批准本次写入', exact: true }).click();
    await waitAnswer(a.id, '已更新报告为 BETULA_7592。');
    assert.equal(readFileSync(safeFile(a, report), 'utf8'), secondVersion);
    await openWorkbench();
    await showWorkspaceTab('变更');
    const versions = panel().locator('.pwb-card').filter({ hasText: report });
    await versions.first().waitFor();
    assert.equal(await versions.count(), 2, '两个有证据的同名文件版本');
    await versions
      .last()
      .getByRole('button', { name: /查看此版本/ })
      .click();
    await panel().locator('.pwb-code').filter({ hasText: 'ALDER_6281' }).waitFor();
    assert.equal(await panel().locator('.pwb-version option:checked').innerText(), '历史交付 · 第 1 版');
    await capture('06-old-file-version');
    await panel().getByRole('button', { name: '源码', exact: true }).click();
    assert.equal(await panel().locator('pre.pwb-code').textContent(), firstVersion);
    await checkCodeFont(panel().locator('pre.pwb-code'), '07-source-font');
    for (let i = 0; i < 3; i++) {
      await button('切换到变更').click();
      await panel().locator('.pwb-card').first().waitFor();
      if (i === 0) await panel().getByRole('button', { name: '收起全部' }).click();
      else await panel().getByRole('button', { name: '展开全部' }).waitFor();
      assert.equal(await panel().locator('.pwb-card .pi-line-diff').count(), 0);
      if (i === 2) await panel().getByRole('button', { name: '展开全部' }).click();
      await page
        .locator('.friend-tabs')
        .getByRole('button', { name: /切换到.*v1$/ })
        .click();
      await panel().locator('pre.pwb-code').filter({ hasText: 'ALDER_6281' }).waitFor();
    }
    await button('放大工作台').click();
    await button('还原工作台').waitFor();
    assert.ok((await panel().boundingBox()).width > 700);
    await button('还原工作台').click();
    await panel().getByRole('button', { name: '预览', exact: true }).click();
    await panel().getByLabel('版本').selectOption('');
    await panel().locator('.pwb-version time').waitFor({ state: 'detached' });
    await panel().locator('.pwb-code').filter({ hasText: 'BETULA_7592' }).waitFor();
    await capture('07-current-file-version');
    await button('关闭工作台').click();
  });
  await step('04 模型澄清、用户答复并强校验实际模型输入', async () => {
    await send(prompts.ask);
    const question = page.locator('[data-request-id]').filter({ hasText: '你希望交付什么格式？' });
    await question.waitFor();
    assert.equal((await view(a.id)).session.status, 'waiting');
    await capture('08-clarification');
    await question.getByRole('button', { name: '中文简报', exact: true }).click();
    await req(prompts.ask, (body) => toolText(body).some((t) => t.includes('中文简报')));
    await waitAnswer(a.id, '澄清完成：将输出中文简报。');
  });
  await step('05 运行中即时纠偏与下一轮队列实际请求顺序', async () => {
    await send(prompts.work);
    const work = await req(prompts.work);
    await chat().getByText('正在处理初始任务，请稍候。', { exact: true }).waitFor();
    await button('终止当前执行').waitFor();
    await eventually(async () => (await snapshot()).settings.defaultMode === 'steer', '测试需要默认即时纠偏');
    await input().fill(prompts.next);
    await input().press('Alt+Enter');
    await page.locator('.pi-queued-item').filter({ hasText: prompts.next }).waitFor();
    assert.ok(
      (await view(a.id)).queue.some((item) => item.text === prompts.next && item.mode === 'followUp'),
    );
    await send(prompts.steer);
    await page.locator('.pi-queued-item').filter({ hasText: prompts.steer }).waitFor();
    await capture('09-queued-and-steer');
    assert.equal(
      endpoint.requests.filter((r) => lastUser(r.body).includes(prompts.next)).length,
      0,
      '下一轮消息尚未入模',
    );
    gates.work.resolve();
    const correction = await req(prompts.steer);
    assert.ok(
      userTexts(correction.body).some((text) => text.includes(prompts.work)),
      '纠偏实际带入当前任务历史',
    );
    assert.ok(
      correction.body.messages.some(
        (m) => m.role === 'assistant' && m.tool_calls?.some((t) => t.id === 'call_desktop_list'),
      ),
      '纠偏保留在途工具调用上下文',
    );
    assert.ok(work.finishedAt && work.finishedAt <= correction.receivedAt);
    assert.equal(
      endpoint.requests.filter((r) => lastUser(r.body).includes(prompts.next)).length,
      0,
      '即时纠偏结束以前禁止下一轮抢跑',
    );
    gates.steer.resolve();
    const next = await req(prompts.next);
    assert.ok(
      correction.finishedAt && correction.finishedAt <= next.receivedAt,
      '下一轮请求在纠偏执行结束后启动',
    );
    assert.ok(
      next.body.messages.some(
        (m) =>
          m.role === 'assistant' && typeof m.content === 'string' && m.content.includes('即时纠偏已应用。'),
      ),
    );
    await waitAnswer(a.id, '下一轮单独执行完毕。');
    assert.equal((await view(a.id)).queue.length, 0);
    assert.equal(endpoint.requests.filter((r) => lastUser(r.body).includes(prompts.steer)).length, 1);
    assert.equal(endpoint.requests.filter((r) => lastUser(r.body).includes(prompts.next)).length, 1);
    await capture('10-steer-and-next-complete');
  });
  await step('06 停止流式任务，中断后恢复发送', async () => {
    await send(prompts.stop);
    const stopped = await req(prompts.stop);
    await chat().getByText('分段输出开始，等待停止。', { exact: true }).waitFor();
    await input().fill(prompts.stoppedQueue);
    await input().press('Alt+Enter');
    const waiting = page.locator('.pi-queued-item').filter({ hasText: prompts.stoppedQueue });
    await waiting.waitFor();
    await capture('11-before-stop');
    await button('终止当前执行').click();
    await eventually(() => stopped.abortedAt, '实际 SSE 连接未取消');
    const finished = await completed(a.id);
    assert.equal(finished.session.status, 'interrupted');
    assert.ok(!finished.messages.some((m) => m.text.includes('不应该收到这段最终输出。')));
    gates.stop.resolve();
    await eventually(
      async () =>
        (await view(a.id)).queue.some(
          (item) => item.text === prompts.stoppedQueue && item.status === 'uncertain',
        ),
      '停止后尚未消费消息未保留为待核对',
    );
    await waiting.getByRole('button', { name: '取回', exact: true }).click();
    await eventually(
      async () => (await input().inputValue()) === prompts.stoppedQueue,
      '待核对消息未取回至草稿',
    );
    assert.equal(
      endpoint.requests.filter((record) => userTexts(record.body).includes(prompts.stoppedQueue)).length,
      0,
      '未消费队列不得实际送入模型',
    );
    assert.equal((await view(a.id)).queue.length, 0);
    await send(prompts.recovery);
    await req(prompts.recovery);
    await waitAnswer(a.id, '停止之后新的请求已完成。');
  });
  await step('07 普通会话切换、独立模型上下文、各自草稿恢复', async () => {
    const draftA = '会话 A 的未发送草稿';
    const draftB = '会话 B 的未发送草稿';
    await input().fill(draftA);
    await eventually(async () => (await view(a.id)).session.draft === draftA, '会话 A 草稿未保存');
    b = await newChat();
    assert.equal(relative(join(harness.data, 'workspaces'), b.workspace), b.id, '第二临时会话须有自己的目录');
    assert.notEqual(a.workspace, b.workspace);
    assert.equal(existsSync(safeFile(b, report)), false, '第二临时会话不共享第一会话的交付物');
    assert.equal(await input().inputValue(), '');
    await send(prompts.second);
    const request = await req(prompts.second);
    assert.deepEqual(userTexts(request.body), [prompts.second], '第二会话不得包含其他会话对话或草稿');
    await waitAnswer(b.id, '独立会话 B：本会话独立回答。');
    await input().fill(draftB);
    await eventually(async () => (await view(b.id)).session.draft === draftB, '会话 B 草稿未保存');
    await chooseSession(a.id);
    await eventually(async () => (await input().inputValue()) === draftA, '切回会话 A 未恢复草稿');
    await assistantMessage(firstAnswer).first().waitFor();
    await chooseSession(b.id);
    await eventually(async () => (await input().inputValue()) === draftB, '切回会话 B 未恢复草稿');
    await chooseSession(a.id);
    await eventually(async () => (await input().inputValue()) === draftA, '草稿发生串线');
    await capture('12-drafts-and-switching');
  });
  await step('08 窄窗右栏与主题显示、工作台收起及输入可用', async () => {
    const draft = await input().inputValue();
    await resize(850, 700);
    await openWorkbench();
    await panel().waitFor();
    const bounds = await panel().evaluate((element) => ({
      rect: element.getBoundingClientRect().toJSON(),
      width: innerWidth,
      height: innerHeight,
    }));
    assert.ok(
      bounds.rect.left >= 0 &&
        bounds.rect.right <= bounds.width + 1 &&
        bounds.rect.bottom <= bounds.height + 1,
      '窄屏工作台越界',
    );
    await capture('13-narrow-light');
    await page.emulateMedia({ colorScheme: 'dark' });
    const scheme = await page.evaluate(() => getComputedStyle(document.documentElement).colorScheme);
    assert.match(scheme, /dark/, '系统深色主题的 CSS 应生效');
    await capture('14-narrow-dark');
    await button('关闭工作台').click();
    await panel().waitFor({ state: 'hidden' });
    assert.equal(await input().inputValue(), draft);
    assert.ok(await input().isEnabled());
    await page.emulateMedia({ colorScheme: 'light' });
    await resize(1360, 850);
  });
  await step('09 归档、过滤、恢复原会话', async () => {
    await row(b.id).hover();
    await row(b.id).hover();
    await row(b.id).getByRole('button', { name: '归档', exact: true }).click();
    await eventually(async () => (await view(b.id)).session.archived, '归档状态未持久化');
    await row(b.id).waitFor({ state: 'hidden' });
    await button('查看归档').click();
    await row(b.id).waitFor();
    await row(b.id).hover();
    await row(b.id).hover();
    await row(b.id).getByRole('button', { name: '恢复会话', exact: true }).click();
    await eventually(async () => !(await view(b.id)).session.archived, '原会话未恢复');
    await button('回到会话').click();
    await row(b.id).waitFor();
    await capture('15-history-restored');
  });
  await step('10 关闭并同配置重开、继续原会话', async () => {
    await harness.closeWindow();
    await openApp();
    await chooseSession(a.id);
    await assistantMessage(firstAnswer).first().waitFor();
    assert.equal(await input().inputValue(), '会话 A 的未发送草稿');
    await send(prompts.reopened);
    const request = await req(prompts.reopened);
    assert.ok(userTexts(request.body).includes(prompts.simple), '重开后原会话真实进模型');
    assert.ok(!userTexts(request.body).includes(prompts.second), '重开后不得串入第二会话');
    await waitAnswer(a.id, '应用重新打开后的续聊完成。');
    await capture('16-reopened-session');
  });
  await step('11 显式引用、侧边对话和历史消息分支的上下文边界', async () => {
    const firstMessage = chat()
      .locator('article.pi-message-assistant')
      .filter({ hasText: firstAnswer })
      .first();
    await firstMessage.hover();
    await firstMessage.getByRole('button', { name: '引用', exact: true }).click();
    await page.locator('.pi-quote-preview').filter({ hasText: firstAnswer }).waitFor();
    assert.equal(await input().inputValue(), '');
    await input().fill(prompts.quote);
    await button('发送').click();
    const quoteRequest = await req(prompts.quote);
    assert.ok(lastUser(quoteRequest.body).includes(firstAnswer));
    await waitAnswer(a.id, '已针对原文继续讨论。');
    const original = await view(a.id);
    const userMessage = chat().locator('article.pi-message-user').filter({ hasText: prompts.quote }).last();
    const earlierUser = chat().locator('article.pi-message-user').filter({ hasText: prompts.simple }).first();
    const actionsOf = (message) => message.locator('.pi-message-actions');
    const actionButtons = (message) =>
      actionsOf(message)
        .locator('button')
        .evaluateAll((nodes) =>
          nodes.map((node) => ({
            label: node.getAttribute('aria-label') ?? '',
            title: node.getAttribute('title') ?? '',
          })),
        );
    const checkActions = async (message, groupLabel) => {
      const scope = actionsOf(message);
      await scope.waitFor();
      assert.equal(await scope.getAttribute('role'), 'group', '操作条应使用分组语义');
      assert.equal(await scope.getAttribute('aria-label'), groupLabel, '操作条分组名称不符');
      const buttons = await actionButtons(message);
      for (const item of buttons) {
        assert.ok(item.label, '图标按钮缺少 aria-label');
        assert.ok(item.title, '图标按钮缺少 title');
      }
      return buttons.map((item) => item.label);
    };
    const barShown = (message) =>
      actionsOf(message).evaluate((node) => {
        const visible = (element) => {
          for (let current = element; current; current = current.parentElement) {
            const style = getComputedStyle(current);
            if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0)
              return false;
          }
          const rect = element.getBoundingClientRect();
          return rect.width > 0 && rect.height > 0;
        };
        return { shown: visible(node), focusWithin: node.matches(':focus-within') };
      });
    const userLabels = await checkActions(userMessage, '用户消息操作');
    assert.deepEqual(
      userLabels,
      ['从此处回退', '编辑', '复制', '引用', '分支', '侧聊'],
      '用户消息操作条顺序不符',
    );
    const assistantLabels = await checkActions(firstMessage, '回复操作');
    assert.equal(assistantLabels.length, 7, '助手消息操作条按钮数量不符');
    assert.equal(assistantLabels[0], '复制');
    assert.ok(
      assistantLabels[1] && assistantLabels[2] && assistantLabels[1] !== assistantLabels[2],
      '复制之后应为赞、踩反馈按钮',
    );
    assert.deepEqual(assistantLabels.slice(3), ['反馈', '复制为新会话', '引用', '侧聊'], '助手消息操作条顺序不符');
    const earlierLabels = (await actionButtons(earlierUser)).map((item) => item.label);
    assert.ok(!earlierLabels.includes('编辑'), '仅最后一条用户消息可编辑');
    assert.ok(
      earlierLabels.includes('从此处回退') && earlierLabels.includes('分支'),
      '较早用户消息应保留回退与分支',
    );
    await page.mouse.move(10, 10);
    await page.evaluate(() => document.activeElement instanceof HTMLElement && document.activeElement.blur());
    await eventually(async () => !(await barShown(userMessage)).shown, '操作条未在非交互时收起');
    await userMessage.hover();
    await eventually(async () => (await barShown(userMessage)).shown, '用户消息操作条未在悬停时显示');
    await page.screenshot({
      path: join(output, '18a-user-message-actions.png'),
      animations: 'disabled',
      scale: 'css',
    });
    await firstMessage.hover();
    await eventually(async () => (await barShown(firstMessage)).shown, '回复操作条未在悬停时显示');
    await page.screenshot({
      path: join(output, '18b-assistant-message-actions.png'),
      animations: 'disabled',
      scale: 'css',
    });
    await page.mouse.move(10, 10);
    await eventually(async () => !(await barShown(firstMessage)).shown, '移出后回复操作条应收起');
    await actionsOf(firstMessage)
      .locator('button')
      .first()
      .evaluate((node) => node.focus());
    await eventually(async () => {
      const state = await barShown(firstMessage);
      return state.focusWithin && state.shown;
    }, '键盘焦点进入时回复操作条未显示');
    await page.screenshot({
      path: join(output, '18c-keyboard-focus-actions.png'),
      animations: 'disabled',
      scale: 'css',
    });
    await page.evaluate(() => document.activeElement instanceof HTMLElement && document.activeElement.blur());
    await page.evaluate(() => {
      const probe = {
        writes: [],
        reject: false,
        hadOwn: Object.prototype.hasOwnProperty.call(navigator, 'clipboard'),
        own: Object.getOwnPropertyDescriptor(navigator, 'clipboard'),
      };
      window.__friendActionClipboard = probe;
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
    try {
      const takeWrites = () => page.evaluate(() => window.__friendActionClipboard.writes.splice(0));
      const waitWrite = async (description) => {
        let copiedText;
        await eventually(async () => {
          const writes = await takeWrites();
          if (!writes.length) return false;
          assert.equal(writes.length, 1, description + '产生多余写入');
          copiedText = writes[0];
          return true;
        }, description + '未写入页面隔离剪贴板');
        return copiedText;
      };
      const feedback = (message, pattern) =>
        eventually(
          () =>
            actionsOf(message).evaluate((node, source) => {
              const matcher = new RegExp(source);
              const visible = (element) => {
                for (let current = element; current; current = current.parentElement) {
                  const style = getComputedStyle(current);
                  if (
                    style.display === 'none' ||
                    style.visibility === 'hidden' ||
                    Number(style.opacity) === 0
                  )
                    return false;
                }
                const rect = element.getBoundingClientRect();
                return rect.width > 0 && rect.height > 0;
              };
              const candidates = node.querySelectorAll(
                '[aria-label],[title],[role="status"],[role="alert"],[aria-live],button,span,small',
              );
              for (const element of candidates) {
                if (!visible(element)) continue;
                const values = [element.getAttribute('aria-label'), element.getAttribute('title')];
                const leaves =
                  !element.children.length ||
                  [...element.children].every((child) => child.getAttribute('aria-hidden') === 'true');
                if (leaves) values.push(element.innerText);
                for (const value of values) {
                  if (value && matcher.test(value)) return value.trim();
                }
              }
              return false;
            }, pattern.source),
          '缺少可见的“' + pattern.source + '”提示',
        );
      await userMessage.hover();
      await userMessage.getByRole('button', { name: '复制', exact: true }).click();
      assert.equal(await waitWrite('用户消息复制'), prompts.quote, '用户消息复制内容不符');
      await page.mouse.move(10, 10);
      assert.match(await feedback(userMessage, /已复制/), /已复制/);
      await firstMessage.hover();
      await firstMessage.getByRole('button', { name: '复制', exact: true }).click();
      assert.equal(await waitWrite('助手消息复制'), firstAnswer, '助手消息复制内容不符');
      await page.mouse.move(10, 10);
      assert.match(await feedback(firstMessage, /已复制/), /已复制/);
      await page.evaluate(() => {
        window.__friendActionClipboard.reject = true;
      });
      await firstMessage.hover();
      await firstMessage.getByRole('button', { name: '复制', exact: true }).click();
      await page.mouse.move(10, 10);
      assert.match(await feedback(firstMessage, /复制失败/), /复制失败/);
      assert.deepEqual(await takeWrites(), [], '写入被拒绝时不应记录剪贴板文本');
    } finally {
      await page.evaluate(() => {
        const probe = window.__friendActionClipboard;
        if (!probe) return;
        if (probe.hadOwn) Object.defineProperty(navigator, 'clipboard', probe.own);
        else delete navigator.clipboard;
        delete window.__friendActionClipboard;
      });
    }
    await resize(740, 700);
    await page.mouse.move(10, 10);
    await userMessage.hover();
    const narrow = await actionsOf(userMessage).evaluate((node) => {
      const style = getComputedStyle(node);
      const area = node.closest('.pi-chat-area').getBoundingClientRect();
      const rect = node.getBoundingClientRect();
      const buttons = [...node.querySelectorAll('button')].map((button) => button.getBoundingClientRect());
      return {
        display: style.display,
        flexWrap: style.flexWrap,
        scrollWidth: node.scrollWidth,
        clientWidth: node.clientWidth,
        contained: rect.left >= area.left - 1 && rect.right <= area.right + 1,
        buttonsContained: buttons.every((box) => box.left >= area.left - 1 && box.right <= area.right + 1),
      };
    });
    assert.match(narrow.display, /flex/, '操作条应使用弹性布局');
    assert.equal(narrow.flexWrap, 'wrap', '窄栏操作条应允许自动换行');
    assert.ok(narrow.scrollWidth <= narrow.clientWidth + 1, '窄栏操作条横向溢出');
    assert.ok(narrow.contained && narrow.buttonsContained, '窄栏操作按钮超出消息区域');
    await page.mouse.move(10, 10);
    await resize(1360, 850);
    await firstMessage.hover();
    const beforeSide = new Set((await snapshot()).sessions.map((item) => item.id));
    await firstMessage.getByRole('button', { name: '侧聊', exact: true }).click();
    const side = await eventually(
      async () => (await snapshot()).sessions.find((item) => !beforeSide.has(item.id)),
      '未创建侧边独立会话',
    );
    const sideChat = page.locator('.pi-side-chat');
    await sideChat.getByRole('textbox', { name: '输入消息' }).fill(prompts.side);
    await sideChat.getByRole('button', { name: '发送', exact: true }).click();
    const sideRequest = await req(prompts.side);
    assert.ok(userTexts(sideRequest.body).includes(prompts.simple), '侧边对话继承原消息以前的真实上下文');
    assert.ok(!userTexts(sideRequest.body).includes(prompts.make), '侧边对话隔离边界以后的主线要求');
    await sideChat.locator('.pi-message-assistant').filter({ hasText: '侧边对话有了独立结论。' }).waitFor();
    assert.equal((await completed(side.id)).session.status, 'idle');
    assert.deepEqual((await view(a.id)).messages, original.messages, '侧边对话不得写入主会话');
    await capture('17-side-conversation');
    await button('关闭侧聊').click();
    if (await panel().isVisible()) await button('关闭工作台').click();
    const beforeFork = new Set((await snapshot()).sessions.map((item) => item.id));
    await firstMessage.hover();
    await firstMessage.getByRole('button', { name: '复制为新会话', exact: true }).click();
    const branch = await eventually(
      async () => (await snapshot()).sessions.find((item) => !beforeFork.has(item.id)),
      '未创建普通分支',
    );
    await row(branch.id).locator('button[aria-current="true"]').waitFor();
    await send(prompts.fork);
    const forkRequest = await req(prompts.fork);
    assert.ok(userTexts(forkRequest.body).includes(prompts.simple));
    assert.ok(!userTexts(forkRequest.body).includes(prompts.make));
    await waitAnswer(branch.id, '分支会话独立完成。');
    assert.deepEqual((await view(a.id)).messages, original.messages, '分叉不得修改原会话');
    await chooseSession(a.id);
    await assistantMessage('应用重新打开后的续聊完成。').last().waitFor();
    await capture('18-branch-return');
  });
  await step('12 规划模式确认、具体操作审批与目标模式', async () => {
    const planSession = await newChat();
    await button('添加附件与工作模式').click();
    await page.getByRole('group', { name: '添加附件与工作模式', exact: true }).getByRole('button', { name: '规划模式', exact: true }).click();
    await eventually(async () => (await view(planSession.id)).session.workMode === 'plan', '未进入规划模式');
    await send(prompts.plan);
    const card = page.locator('[data-work-plan][data-request-id]');
    const preview = card.getByRole('button', { name: '查看完整计划', exact: true });
    await preview.waitFor();
    assert.equal(await card.getByRole('button').count(), 1, '计划预览卡只提供全文入口');
    const [plan] = (await view(planSession.id)).pending;
    assert.equal(plan.tool, 'confirm_plan');
    assert.equal(await card.getAttribute('data-request-id'), plan.id);
    assert.equal(await preview.getAttribute('data-plan-id'), plan.planDocument.id);
    await capture('19-plan-confirm');
    const file = safeFile(planSession, 'denied-file.txt');
    assert.equal(existsSync(file), false);
    await preview.click();
    const document = page.locator('.work-plan-document[data-plan-view="' + plan.planDocument.id + '"]');
    const controls = document.locator('footer[data-request-id="' + plan.id + '"]');
    await controls.waitFor();
    assert.match(await document.innerText(), /先确认要写入的报告/);
    assert.deepEqual(await controls.getByRole('button').allTextContents(), ['修改计划', '拒绝', '按计划执行']);
    assert.equal((await view(planSession.id)).pending[0].id, plan.id, '查看全文不能批准计划');
    await capture('19b-plan-document');
    await controls.getByRole('button', { name: '按计划执行', exact: true }).click();
    const approval = page.locator('[data-write-review][data-request-id]').filter({ hasText: 'denied-file.txt' });
    await approval.waitFor();
    assert.notEqual(await approval.getAttribute('data-request-id'), plan.id);
    assert.match(await approval.innerText(), /不得写入/);
    assert.equal(existsSync(file), false, '批准计划本身不允许直接写入');
    await approval.getByRole('button', { name: '拒绝', exact: true }).click();
    await waitAnswer(planSession.id, '计划已批准，但具体写入已拒绝，文件未创建。');
    assert.equal(existsSync(file), false);
    assert.equal((await view(planSession.id)).session.workMode, 'normal');
    await button('添加附件与工作模式').click();
    await page.getByRole('group', { name: '添加附件与工作模式', exact: true }).getByRole('button', { name: '目标模式', exact: true }).click();
    await eventually(async () => (await view(planSession.id)).session.workMode === 'goal', '未进入目标模式');
    await send(prompts.goal);
    const goal = await waitAnswer(planSession.id, '目标已核验，依据保留。');
    assert.ok(
      goal.messages.some(
        (message) =>
          message.role === 'tool' &&
          message.tool === 'finish_goal' &&
          message.text.includes('verified:ALDER_6281'),
      ),
    );
    const continuation = endpoint.requests.filter(
      (record) =>
        lastUser(record.body).includes('请对照原始目标继续核验交付') &&
        userTexts(record.body).includes(prompts.goal),
    );
    assert.equal(continuation.length, 2, '模型第一次只输出中间结果时应自动续作一个工具往返');
    await capture('20-goal-result');
  });
  await step('13 回退展示影响清单、恢复文件旧版和原消息草稿', async () => {
    const session = await newChat();
    await send(prompts.make);
    await page
      .locator('[data-request-id]')
      .filter({ hasText: report })
      .getByRole('button', { name: '批准本次', exact: true })
      .click();
    await waitAnswer(session.id, '报告已生成并核对，版本标记 ALDER_6281。');
    await send(prompts.edit);
    await page
      .locator('[data-request-id]')
      .filter({ hasText: report })
      .getByRole('button', { name: '批准本次写入', exact: true })
      .click();
    await waitAnswer(session.id, '已更新报告为 BETULA_7592。');
    const file = safeFile(session, report);
    assert.equal(readFileSync(file, 'utf8'), secondVersion);
    const editMessage = chat().locator('article.pi-message-user').filter({ hasText: prompts.edit });
    await editMessage.hover();
    await editMessage.getByRole('button', { name: '从此处回退', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: '从此处回退', exact: true });
    await dialog.getByText(report, { exact: true }).waitFor();
    assert.equal(await dialog.locator('.pi-rewind-action').innerText(), '恢复');
    assert.equal(readFileSync(file, 'utf8'), secondVersion, '确认前只预览，不改文件');
    await capture('21-rewind-preview');
    const before = new Set((await snapshot()).sessions.map((item) => item.id));
    await dialog.getByRole('button', { name: '确认回退', exact: true }).click();
    const restored = await eventually(
      async () => (await snapshot()).sessions.find((item) => !before.has(item.id) && !item.archived),
      '回退后没有恢复会话',
    );
    await row(restored.id).locator('button[aria-current="true"]').waitFor();
    await eventually(async () => (await view(session.id)).session.archived, '回退后原会话应已归档');
    assert.equal(readFileSync(file, 'utf8'), firstVersion);
    await eventually(async () => (await input().inputValue()) === prompts.edit, '回退消息没有恢复为草稿');
    const after = await view(restored.id);
    assert.ok(after.messages.some((message) => message.text.includes('报告已生成并核对')));
    assert.ok(
      !after.messages.some((message) => message.role === 'user' && message.text.includes(prompts.edit)),
    );
    await capture('22-rewind-restored');
  });
  await step('14 委派子 Agent、独立上下文、收集真实结果', async () => {
    const parent = await newChat();
    const before = new Set((await snapshot()).sessions.map((item) => item.id));
    await send(prompts.team);
    const childRequest = await req(prompts.child);
    assert.deepEqual(userTexts(childRequest.body), [prompts.child]);
    const final = await waitAnswer(parent.id, '已核对子任务结果 CEDAR_3921。');
    assert.ok(
      final.messages.some(
        (message) => message.tool === 'wait_agent' && message.text.includes('子任务已独立核对 CEDAR_3921'),
      ),
    );
    const child = await eventually(
      async () =>
        (await snapshot()).sessions.find((item) => !before.has(item.id) && item.parentId === parent.id),
      '子任务未产生独立会话',
    );
    const childView = await view(child.id);
    assert.equal(childView.session.status, 'idle');
    assert.ok(
      childView.messages.some(
        (message) => message.role === 'assistant' && message.text.includes('子任务已独立核对 CEDAR_3921'),
      ),
    );
    await openWorkbench();
    await showWorkspaceTab('进度');
    await capture('23-delegation-workbench');
    const back = button('切换到概览');
    await back.waitFor();
    await back.click();
    await overview()
      .getByRole('button', { name: /独立子任务核对/ })
      .waitFor();
    await capture('24-workbench-overview');
    const subagents = overview().getByRole('button', { name: 'Subagents', exact: true });
    assert.equal(await subagents.count(), 1, '有子任务时概览应显示唯一 Subagents 折叠按钮');
    assert.equal(await subagents.getAttribute('aria-expanded'), 'true', 'Subagents 默认展开');
    const delegated = overview().getByRole('button', { name: /独立子任务核对/ });
    await delegated.waitFor();
    await subagents.click();
    assert.equal(await subagents.getAttribute('aria-expanded'), 'false');
    await delegated.waitFor({ state: 'hidden' });
    await subagents.click();
    assert.equal(await subagents.getAttribute('aria-expanded'), 'true');
    await delegated.waitFor();
    const unread = row(child.id).locator('.pi-unread');
    await unread.waitFor();
    await input().fill('保留在主会话的草稿');
    await overview()
      .getByRole('button', { name: /独立子任务核对/ })
      .click();
    await row(parent.id).locator('button[aria-current="true"]').waitFor();
    await page
      .locator('.pi-side-chat .pi-message-assistant')
      .filter({ hasText: '子任务已独立核对 CEDAR_3921。' })
      .waitFor();
    await page.bringToFront();
    await page.locator('.pi-side-chat textarea').first().focus();
    await unread.waitFor({ state: 'detached' });
    await capture('24b-child-panel');
    await button('关闭子任务').click();
    assert.equal(await unread.count(), 0, '关闭侧看后已读标记应保留');
    assert.equal(await input().inputValue(), '保留在主会话的草稿');
    await page.locator('.pi-delegated-main').click();
    await button('在主区域打开子任务').click();
    await row(child.id).locator('button[aria-current="true"]').waitFor();
    await assistantMessage('子任务已独立核对 CEDAR_3921。').waitFor();
    await chooseSession(parent.id);
    await page.getByRole('textbox', { name: /侧栏输入消息/ }).waitFor();
    assert.equal(await input().inputValue(), '保留在主会话的草稿');
  });
  await step('15 普通会话独立日程与真实终端命令', async () => {
    const session = await newChat();
    await send(prompts.scheduleStart);
    await waitAnswer(session.id, '会话已准备进行独立日程和终端检查。');
    const requestsBefore = endpoint.requests.length;
    await page.locator('.pi-session-row.is-active > button').first().click({ button: 'right' });
    await page.locator('.pi-row-popover').getByRole('button', { name: '设置定时任务', exact: true }).click();
    const schedule = () => page.getByRole('dialog', { name: '会话定时任务', exact: true });
    await schedule().getByLabel('发送内容').fill(prompts.scheduledText);
    await schedule().getByLabel('执行时间').fill('23:59');
    await schedule().getByRole('button', { name: '启用日程', exact: true }).click();
    const rule = await eventually(
      async () =>
        (await snapshot()).chatSchedules?.find((item) => item.sessionId === session.id && item.enabled),
      '普通会话日程未启用',
    );
    assert.equal(rule.config.prompt, prompts.scheduledText);
    assert.deepEqual(rule.config.rule, { kind: 'daily', time: '23:59' });
    assert.ok(rule.next > Date.now(), '未来日程尚未到执行时间');
    const widths = await schedule()
      .locator('.pi-chat-schedule-body')
      .evaluate((el) => ({ scroll: el.scrollWidth, client: el.clientWidth }));
    assert.ok(widths.scroll <= widths.client + 1, '日程弹窗横向溢出：' + JSON.stringify(widths));
    await capture('25-chat-schedule-created');
    await resize(740, 620);
    const narrow = await schedule()
      .locator('.pi-chat-schedule-body')
      .evaluate((el) => ({ scroll: el.scrollWidth, client: el.clientWidth }));
    assert.ok(narrow.scroll <= narrow.client + 1, '窄窗日程弹窗横向溢出：' + JSON.stringify(narrow));
    await capture('25a-chat-schedule-narrow');
    await resize(1360, 850);
    await schedule().getByRole('button', { name: '暂停日程', exact: true }).click();
    await eventually(
      async () =>
        (await snapshot()).chatSchedules.some((item) => item.sessionId === session.id && item.paused),
      '普通日程暂停未持久化',
    );
    await schedule().getByRole('button', { name: '恢复日程', exact: true }).click();
    await eventually(
      async () =>
        (await snapshot()).chatSchedules.some(
          (item) => item.sessionId === session.id && item.enabled && !item.paused,
        ),
      '普通日程恢复未生效',
    );
    assert.equal(endpoint.requests.length, requestsBefore, '设置未来日程不应立即调用模型');
    await schedule().getByRole('button', { name: '完成', exact: true }).click();
    await button('定时').click();
    const list = page.getByRole('dialog', { name: '定时任务', exact: true });
    await list.getByText((await view(session.id)).session.title, { exact: true }).click();
    await schedule().getByRole('button', { name: '删除日程', exact: true }).click();
    await schedule().getByRole('button', { name: '确认删除', exact: true }).click();
    await eventually(
      async () => !(await snapshot()).chatSchedules.some((item) => item.sessionId === session.id),
      '普通日程未删除',
    );
    await page.locator('.pi-titlebar').getByRole('button', { name: '终端', exact: true }).click();
    const terminal = page.locator('section[aria-label="会话终端"]');
    await terminal.getByText('已连接', { exact: true }).waitFor();
    await terminal.locator('.xterm-helper-textarea').focus();
    await page.keyboard.type('pwd > terminal-cwd.txt; printf PI_TERMINAL_OK > terminal-marker.txt');
    await page.keyboard.press('Enter');
    const marker = safeFile(session, 'terminal-marker.txt');
    const cwd = safeFile(session, 'terminal-cwd.txt');
    // The shell creates the redirect target before printf writes the marker.
    await eventually(
      () => existsSync(cwd) && existsSync(marker) && readFileSync(marker, 'utf8').length > 0,
      '真实终端未完成测试文件写入',
    );
    assert.equal(readFileSync(marker, 'utf8'), 'PI_TERMINAL_OK');
    assert.equal(readFileSync(cwd, 'utf8').trim(), session.workspace, '终端启动目录必须属于当前会话');
    await page.keyboard.type('export PI_RESTORE=unchanged');
    await page.keyboard.press('Enter');
    await page.keyboard.press('Meta+j');
    await terminal.waitFor({ state: 'hidden' });
    await page.keyboard.press('Meta+j');
    await terminal.getByText('已连接', { exact: true }).waitFor();
    await terminal.locator('.xterm-helper-textarea').focus();
    await page.keyboard.type('printf "%s" "$PI_RESTORE" > restored.txt');
    await page.keyboard.press('Enter');
    await eventually(
      () =>
        existsSync(safeFile(session, 'restored.txt')) &&
        readFileSync(safeFile(session, 'restored.txt'), 'utf8') === 'unchanged',
      '隐藏后应保留原 PTY 的变量和进程',
    );
    await capture('26-real-terminal');
    await checkCodeFont(terminal.locator('.xterm-rows'), '26-terminal-font');
    await terminal.getByRole('button', { name: '关闭终端', exact: true }).click();
    await terminal.waitFor({ state: 'hidden' });
    assert.ok(await input().isEnabled());
  });
  assert.deepEqual(endpoint.errors, [], '回环模型错误');
  assert.deepEqual(unexpected, [], '未知模型请求');
  assert.deepEqual(endpoint.blocked, [], '隔离测试未预期的网络访问');
  assert.deepEqual(captureBuild(), outcome.build, '验收结束时构建哈希保持一致');
  assert.deepEqual(rendererErrors, [], '渲染进程未捕获异常');
  outcome.status = 'PASS';
} catch (error) {
  outcome.status = 'FAIL';
  outcome.error = String(error?.stack ?? error);
  outcome.failedStep = stepName;
  if (page && !page.isClosed()) {
    await capture('failure').catch(() => {});
    outcome.visible = await page
      .locator('body')
      .innerText()
      .catch(() => '');
    outcome.snapshot = await snapshot().catch(() => undefined);
  }
  console.error(`FAIL ${stepName}\n${outcome.error}`);
  process.exitCode = 1;
} finally {
  for (const gate of Object.values(gates)) gate.resolve();
  try {
    await harness?.close();
  } catch (error) {
    outcome.cleanupError = String(error);
    process.exitCode = 1;
  }
  await endpoint?.close();
  outcome.finished = new Date().toISOString();
  outcome.requestCount = endpoint?.requests.length ?? 0;
  outcome.fixtureErrors = endpoint?.errors ?? [];
  outcome.blocked = endpoint?.blocked ?? [];
  outcome.rendererErrors = rendererErrors;
  outcome.profileIsolation = harness && {
    root: harness.root,
    data: harness.data,
    retained: process.env.FRIEND_PI_TEST_KEEP_PROFILE === '1',
  };
  writeFileSync(join(output, 'statistics.json'), JSON.stringify(outcome, null, 2) + '\n');
  writeFileSync(join(output, 'requests.json'), JSON.stringify(endpoint?.requests ?? [], null, 2) + '\n');
  console.log(`桌面验收证据目录：${output}`);
}
