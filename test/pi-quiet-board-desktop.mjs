// Local SSE and chooser only. Actual Electron views, IPC, worker tools, journals and SQLite.
// FRIEND_PI_TEST_OUTPUT=/new/slot [FRIEND_TEST_CANDIDATE=/.../Friend-Pi-...] \
//   node test/pi-quiet-board-desktop.mjs [--attachment | --picker | --conflict | --lost-receipt | --revoke]
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { sha256, verifySource } from '../scripts/pi-runtime.mjs';
import { deferred, eventually, fixture, isolatedApp, lastUser, repo, tool, toolNames, toolText, userTexts } from './pi-desktop-fixture.mjs';

const flag = process.argv[2];
assert.ok(process.argv.length <= 3 && [undefined, '--picker', '--attachment', '--conflict', '--lost-receipt', '--revoke'].includes(flag));
const picker = flag === '--picker';
const attachment = flag === '--attachment' || picker;
const conflict = !!flag && !attachment;
const pickProject = '请用乙文件夹中的报表助手，继续原事项。';
const supplyText = '帮我补齐这份文件，顺便告诉我表格里有几笔订单。';
const declineText = '先不要补件，只告诉我表头有哪些。';
const unrelated = '先聊别的，给我一个周末活动的建议。';
const followup = '刚才的统计对应哪个事项？只回复事项名称，不要创建任务。';
async function electronFileDrop(target, paths) {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Input.setInterceptDrags', { enabled: true });
  try {
    await target.scrollIntoViewIfNeeded();
    const box = await target.boundingBox();
    assert.ok(box, '文件拖放目标不可见');
    const event = {
      x: box.x + box.width / 2,
      y: box.y + box.height / 2,
      data: { items: [], files: paths, dragOperationsMask: 1 },
    };
    for (const type of ['dragEnter', 'dragOver', 'drop'])
      await cdp.send('Input.dispatchDragEvent', { type, ...event });
  } finally {
    await cdp.send('Input.setInterceptDrags', { enabled: false }).catch(() => {});
    await cdp.detach();
  }
}


const scenario = 'quiet-' + (flag?.slice(2) ?? 'board');
const out = resolve(process.env.FRIEND_PI_TEST_OUTPUT ?? join(repo, 'output', 'playwright'), scenario);
mkdirSync(dirname(out), { recursive: true, mode: 0o700 });
mkdirSync(out, { mode: 0o700 }); // Never reuse a first-run or retest slot.
const executable = process.env.FRIEND_TEST_CANDIDATE && realpathSync(process.env.FRIEND_TEST_CANDIDATE);
const dist = executable ? resolve(dirname(executable), '../Resources/app/dist-pi') : join(repo, 'dist-pi');
const json = file => JSON.parse(readFileSync(file, 'utf8'));
const digest = file => sha256(readFileSync(file));
const proof = {
  scenario, passed: false, hiddenWindow: true, fixtureModel: true, liveModel: false,
  scriptSha256: digest(import.meta.filename), fixtureSha256: digest(join(import.meta.dirname, 'pi-desktop-fixture.mjs')),
  launches: [], checks: [], counts: [], screens: [], observations: [], actions: [], errors: [], interruptions: [],
};
const persist = () => writeFileSync(join(out, 'result.json'), JSON.stringify(proof, null, 2) + '\n', { mode: 0o600 });
const userGoal = conflict ? '把月报金额改为 42，保留原有页脚。'
  : '请在报表助手项目里读取 orders.csv，分别将金额合计写入 total.txt，将订单笔数写入 count.txt。';
const title = conflict ? '更正月报' : '汇总本周销售';
const other = '核对上周销售';
const orders = 'id,amount\nA1,40\nA2,2\n';
const steps = [
  { title: '计算金额合计', goal: '读取 orders.csv，把金额合计写入 total.txt。', path: 'total.txt', content: '42\n' },
  { title: '核对订单笔数', goal: '读取 orders.csv，把订单笔数写入 count.txt。', path: 'count.txt', content: '2\n' },
];
const original = 'Amount=40\nFooter=unchanged\n';
const mine = 'Amount=43\nFooter=unchanged\n';
const latest = 'Amount=44\nFooter=unchanged\n';
const candidate = 'Amount=42\nFooter=unchanged\n';
const file = 'monthly.txt';
const command = "printf '%s\\n' 'Amount=42' 'Footer=unchanged' > monthly.txt && sleep 5";
const gate = deferred();
const created = new Map();
const reviewed = new Set();
let app, page, endpoint, client, owner, projects, project, itemId;
let stage = '构建身份';
let mayRun = false, mayReview = false;
const snap = () => page.evaluate(() => window.friendPi.snapshot());
const view = id => page.evaluate(sid => window.friendPi.view(sid), id);
const board = action => page.evaluate(arg => window.friendPi.personalTasks(arg), { ownerId: owner, ...action });
const cards = async () => (await board({ op: 'decisions' })).decisions;
const visible = locator => locator.filter({ visible: true });
const button = (name, scope = page) => visible(scope.getByRole('button', { name, exact: true })).first();
const badge = count => button('Personal Agent' + (count ? ' · 待我处理 ' + count : ''));
const rows = () => visible(page.locator('.pi-board-decision'));
const editor = () => visible(page.getByRole('textbox', { name: '输入消息', exact: true })).first();
const until = (read, why) => eventually(async () => {
  assert.deepEqual(endpoint.errors, []);
  assert.deepEqual(proof.errors, []);
  return read();
}, why, 30_000);

async function verifiedBuild() {
  const build = json(join(dist, 'build-info.json'));
  if (executable) {
    assert.match(basename(executable), /^Friend-Pi-[a-z0-9-]+$/i);
    assert.equal(basename(executable), build.productName);
  }
  await verifySource(repo, build);
  for (const [path, hash] of Object.entries(build.files)) assert.equal(digest(join(dist, path)), hash, path);
  return { sourceSha256: build.sourceSha256, commit: build.commit, buildSha256: digest(join(dist, 'build-info.json')) };
}

function reply(body, index) {
  const input = lastUser(body);
  const last = body.messages.at(-1);
  const previous = last.role === 'tool' ? last.tool_call_id : undefined;
  const result = () => JSON.parse(toolText(body).at(-1));
  const tools = toolNames(body);
  const marker = '[Friend 任务事件]';
  const call = (name, args, hold) => {
    const id = name + '_' + index;
    proof.actions.push({ boot: proof.launches.length, name, args, id });
    return { ...tool(name, args, id), hold };
  };
  if (attachment && input.includes(pickProject)) {
    const context = userTexts(body).findLast(t => t.startsWith('Friend 当前记录。'));
    const data = JSON.parse(context.slice(context.indexOf('{')));
    assert.equal(data.selectedMatter.matterId,itemId);
    const row = data.pendingDecisions.find(d => d.action === 'project');
    assert.ok(row);
    if (!previous) return call('task_reply',{index:row.index,choiceId:row.choices.find(c=>c.detail===project).id,quote:pickProject});
    assert.equal(result().status,'resolved');
    return '已确定本次项目目录。';
  }
  if (attachment && input.includes(unrelated)) return '试试去公园散步。';
  if (attachment && input.includes('orders.csv') && input.includes('A1,40') && tools.includes('task_supply_files')) {
    const context = userTexts(body).findLast(t => t.startsWith('Friend 当前记录。'));
    const binding = JSON.parse(context.slice(context.indexOf('{')));
    assert.equal(binding.selectedMatter.matterId, itemId);
    assert.equal(binding.pendingSupply.matterId, itemId);
    assert.equal(binding.pendingDecisions[0].action, 'files');
    if (input.includes(declineText)) return '表头是 id 和 amount，尚未补件。';
    if (!picker) assert.ok(input.includes(supplyText));
    if (!previous) return call('task_supply_files',{});
    assert.match(previous,/^task_supply_files_/);
    assert.equal(result().status,'resolved');
    assert.deepEqual(result().supplied,['orders.csv']);
    return '已补齐 orders.csv，原来的两项工作会继续。文件里有 2 笔订单。';
  }
  if (attachment && input.includes(followup)) {
    const context = userTexts(body).findLast(t => t.startsWith('Friend 当前记录。'));
    const binding = JSON.parse(context.slice(context.indexOf('{')));
    assert.equal(binding.selectedMatter.matterId, itemId);
    proof.followup = { matterId:binding.selectedMatter.matterId, input:followup };
    return title;
  }
  if (input.includes(marker)) {
    assert.ok(mayReview, '决定前不应启动核验');
    const events = JSON.parse(input.slice(input.indexOf(marker) + marker.length).trim());
    const batch = events.filter(e => e.eventKind === 'review');
    assert.ok(batch.length);
    if (conflict) assert.deepEqual([...tools].sort(), ['task_inspect', 'task_review']);
    if (previous) {
      const detail = result();
      assert.ok(batch.some(e => e.taskId === detail.taskId) && created.has(detail.taskId));
      assert.ok(!reviewed.has(detail.taskId));
      if (previous.startsWith('task_inspect_')) {
        assert.equal(detail.status, 'review');
        assert.ok(detail.runId);
        if (!conflict) {
          const step = created.get(detail.taskId);
          assert.ok(detail.deliveryFiles.some(f => f.path === step.path && f.snapshotAvailable));
          assert.equal(readFileSync(join(project, step.path), 'utf8'), step.content);
        }
        return call('task_review', {
          taskId: detail.taskId, runId: detail.runId, verdict: conflict ? 'failed' : 'done',
          summary: conflict ? '副本已保留，原文件未采用候选，原定修改未完成。' : '已核对本次写入和文件内容。',
        });
      }
      assert.match(previous, /^task_review_/);
      assert.equal(detail.status, conflict ? 'failed' : 'done');
      reviewed.add(detail.taskId);
    }
    const next = batch.find(e => !reviewed.has(e.taskId));
    return next ? call('task_inspect', { taskId: next.taskId }) : '核验回执已记录。';
  }
  if (tools.includes('task_create')) {
    assert.ok(input.includes(userGoal));
    if (previous) {
      assert.match(previous, /^task_create_/);
      const task = result();
      assert.ok(task.taskId && task.sessionId && !created.has(task.taskId));
      if (!conflict) assert.deepEqual(task.waitingForInputs, ['orders.csv']);
      created.set(task.taskId, { ...steps[created.size], sessionId: task.sessionId });
    }
    if (conflict) return previous ? '已登记项目。'
      : call('task_create', { title: '更新金额', goal: userGoal, projectIndex: 1, agentMode: 'standard' });
    if (!previous) {
      const context = userTexts(body).findLast(t => t.startsWith('Friend 当前记录。'));
      const binding = JSON.parse(context.slice(context.indexOf('{')));
      assert.equal(binding.selectedMatter.matterId, itemId);
      assert.equal(binding.selectedProject.path, project);
    }
    const step = steps[created.size];
    if (!step) return '已登记两个分工。';
    return call('task_create', { title: step.title, goal: step.goal, outputPaths: [step.path], noTerminal: true },
      previous ? gate.promise : undefined);
  }
  if (conflict) {
    assert.ok(input.includes(userGoal));
    if (!previous) return call('run_shell', { command, timeoutMs: 20_000 }, gate.promise);
    assert.match(previous, /^run_shell_/);
    assert.equal(result().exitCode, 0);
    assert.equal(result().projectChange.status, 'conflict');
    return '候选修改已保留，原文件存在并发编辑。';
  }
  assert.ok(mayRun, '补件确认前不应启动 Work');
  const step = steps.find(s => input.includes(s.goal));
  assert.ok(step, input);
  if (!previous) return call('read', { path: 'orders.csv' });
  if (previous.startsWith('read_')) {
    assert.equal(result().content, orders);
    assert.equal(result().sha256, sha256(orders));
    return call('write', { path: step.path, content: step.content });
  }
  assert.match(previous, /^write_/);
  assert.equal(result().status, 'applied');
  assert.equal(result().sha256, sha256(step.content));
  return '已完成' + step.title + '。';
}

function ledger() {
  const db = new DatabaseSync(join(client.data, 'friend-pi.sqlite'), { readOnly: true, timeout: 3000 });
  try {
    db.exec('BEGIN');
    const read = sql => db.prepare(sql).all().map(row => ({ ...row }));
    return {
      tasks: read('SELECT data FROM assignments ORDER BY rowid').map(({ data }) => {
        const t = JSON.parse(data);
        return { id: t.id, sid: t.sessionId, delegation: t.delegationId, matter: t.matterId, workspace: t.workspace,
          state: t.status, authority: t.authority, runs: t.runs.map(r => r.id), missing: t.inputWait?.names };
      }),
      reports: read('SELECT data FROM pi_personal_delivery_reports ORDER BY rowid').map(({ data }) => ({
        id: JSON.parse(data).id, digest: sha256(data),
      })),
      approvals: read('SELECT id,sid,actor,tool,approved FROM decisions ORDER BY id'),
      effects: read('SELECT sid,operation_id,tool,state FROM pi_tool_effects ORDER BY operation_id'),
      commands: read('SELECT id,sid,state FROM commands ORDER BY id'),
      requests: endpoint.requests.length,
    };
  } finally { db.close(); }
}

function fileState(name) {
  const path = join(project, name);
  const { ino, mtimeNs } = statSync(path, { bigint: true });
  return { name, ino: String(ino), mtimeNs: String(mtimeNs), sha256: digest(path) };
}

async function capture(label) {
  await page.screenshot({ path: join(out, label + '.png'), scale: 'css', animations: 'disabled', timeout: 6000 });
  proof.screens.push(label + '.png');
  const decisions = (await cards()).map(({ token, ...d }) => ({ ...d, tokenHash: sha256(token) }));
  const personal = (await view(owner)).messages.filter(m => m.role === 'assistant' && m.text?.trim())
    .map(m => ({ id: m.id, digest: sha256(m.text), report: m.personalDelivery?.id }));
  proof.observations.push({ label, at: Date.now(), decisions, personal, ...ledger(),
    files: readdirSync(project, { withFileTypes: true }).filter(f => f.isFile()).map(f => fileState(f.name)) });
  persist();
}

async function launch() {
  ({ app, page } = await client.launch());
  page.on('pageerror', e => proof.errors.push(e.message));
  page.on('dialog', x => { proof.interruptions.push(x.type()); void x.dismiss().catch(() => {}); });
  await page.setViewportSize({ width: 1240, height: 900 });
  const identity = await app.evaluate(({ app, BrowserWindow, dialog, Notification }, paths) => {
    globalThis.quietEvents = [];
    app.on('browser-window-created', () => globalThis.quietEvents.push('window'));
    for (const win of BrowserWindow.getAllWindows()) {
      win.on('focus', () => globalThis.quietEvents.push('focus'));
      win.on('show', () => globalThis.quietEvents.push('show'));
      for (const method of ['flashFrame', 'requestAttention']) {
        if (typeof win[method] !== 'function') continue;
        const previous = win[method].bind(win);
        win[method] = (...args) => {
          if (method !== 'flashFrame' || args[0]) globalThis.quietEvents.push(method);
          return previous(...args);
        };
      }
    }
    dialog.showOpenDialog = async (_w, args) => {
      if (args?.title !== '关联本地项目') throw Error('Unexpected chooser');
      return { canceled: false, filePaths: paths };
    };
    dialog.showMessageBox = async () => {
      globalThis.quietEvents.push('message box');
      return { response: -1, checkboxChecked: false };
    };
    if (Notification?.prototype.show) Notification.prototype.show = () => globalThis.quietEvents.push('notification');
    return { pid: process.pid, executable: app.getPath('exe'), profile: app.getPath('userData'), packaged: app.isPackaged,
      windows: BrowserWindow.getAllWindows().map(w => w.isVisible() || w.isFocused()) };
  }, projects);
  assert.equal(identity.profile, client.data);
  assert.equal(identity.packaged, !!executable);
  assert.deepEqual(identity.windows, [false]);
  if (proof.launches.length) {
    assert.notEqual(identity.pid, proof.launches.at(-1).pid);
    assert.equal(identity.executable, proof.launches.at(-1).executable);
  }
  proof.launches.push(identity);
  await button('Work Agent').waitFor();
  await page.evaluate(() => {
    window.quietAlerts = [];
    window.excludedDetailNotices = [];
    const observe = () => {
      const surfaces = '.pi-pending-card,dialog[open],[role=dialog],[role=alertdialog],[role=alert],.pi-toast,.pi-message-error';
      for (const el of document.querySelectorAll(surfaces)) {
        if (!el.getClientRects().length || el.closest('.pi-new-matter')) continue;
        if (el.getAttribute('role') === 'alert' && el.closest('.pi-board-decision,.pi-decision-receipt')) continue;
        const message = el.textContent.trim().slice(0, 150);
        // Returning to a detail after excluding its only execution can legitimately deny
        // that read. Preserve this in-panel access result separately from unsolicited UI.
        if (window.returningAfterExclusion && el.matches('.pi-board .pi-board-detail .pi-board-error[role=alert]') &&
            /^找不到对应事项，请刷新后重试。\s*重新读取$/.test(message)) {
          if (!window.excludedDetailNotices.length)
            window.excludedDetailNotices.push({ at: Date.now(), message, detail: el.closest('.pi-board-detail').innerText });
          continue;
        }
        if (!window.quietAlerts.includes(message)) window.quietAlerts.push(message);
      }
    };
    new MutationObserver(observe).observe(document.body, { subtree: true, childList: true, attributes: true, characterData: true });
    observe();
  });
}

async function noInterruptions() {
  proof.interruptions.push(...await page.evaluate(() => window.quietAlerts), ...await app.evaluate(() => globalThis.quietEvents));
  assert.deepEqual(proof.interruptions, []);
  assert.deepEqual(proof.errors, []);
  assert.deepEqual(endpoint.errors, []);
}

async function expectCount(n, panel = true) {
  await until(async () => (await board({ op: 'decisionCount' })).count === n, '待处理计数应为 ' + n);
  await badge(n).waitFor();
  if (panel) {
    if (n) await page.getByRole('region', { name: '待我处理 ' + n, exact: true }).waitFor();
    await until(async () => (await rows().count()) === n, '面板卡片数和入口不一致');
  }
  const pending = await cards();
  assert.equal(pending.length, n);
  proof.counts.push(n);
  await noInterruptions();
  return pending;
}

async function restart(count) {
  const before = ledger();
  await noInterruptions();
  await client.closeWindow();
  await launch();
  assert.equal(await until(async () => (await snap()).assistantId, '助理未恢复'), owner);
  await badge(count).click();
  await button('任务面板').click();
  const pending = await expectCount(count);
  await delay(800);
  assert.deepEqual(ledger(), before, '重启导致新请求、执行、权限、回执或终报变化');
  return pending;
}

async function createMatter(name, goal) {
  await button('新建事项', page.locator('.pi-board')).click();
  const form = page.getByRole('dialog', { name: '新建事项', exact: true });
  await form.getByLabel('事项名称').fill(name);
  await form.getByLabel('事项目标').fill(goal);
  await button('添加文件夹', form).click();
  for (const path of projects) await form.getByLabel('已关联项目').getByText(path, { exact: true }).waitFor();
  await button('交给助理', form).click();
  await form.waitFor({ state: 'hidden' });
  const matter = await until(async () => (await snap()).matters.find(m => m.title === name), '未保存事项');
  assert.deepEqual(matter.projects, projects);
  return matter.id;
}

async function oldTicket(card, choiceId) {
  await assert.rejects(board({ op: 'resolveDecision', decisionId: card.id, token: card.token,
    response: { kind: 'choice', choiceId } }), /失效|已处理|变化|过期|待核对|已在处理/);
}

async function workDraft() {
  await button('Work Agent').click();
  await editor().fill('这份草稿尚未发出');
  await editor().focus();
}

async function quietOutsidePanel(card, n) {
  assert.equal(await editor().inputValue(), '这份草稿尚未发出');
  assert.ok(await editor().evaluate(el => document.activeElement === el), '后台决定抢了 Work 的输入焦点');
  await capture('work-badge');
  await badge(n).click();
  await button('主对话').click();
  await editor().waitFor();
  assert.equal(await rows().count(), 0);
  assert.equal(await visible(page.getByText(card.title, { exact: true })).count(), 0);
  assert.equal(await visible(page.locator('.pi-message-assistant')).count(), attachment && !picker ? 1 : 0, '决定前出现了额外聊天回复');
  await capture('personal-quiet');
  await button('任务面板').click();
  await expectCount(n);
}

async function receipt(matcher) {
  const box = page.locator('.pi-decision-receipt').filter({ hasText: matcher });
  const notice = box.getByRole('status');
  await notice.waitFor();
  proof.checks.push((await notice.innerText()).trim());
  await button('关闭提示', box).click();
}

async function reportOnce() {
  const report = await until(async () => {
    const personal = await view(owner);
    if (personal.session.status !== 'idle') return;
    const answers = personal.messages.filter(m => m.role === 'assistant' && m.text?.trim() && (!attachment || m.personalDelivery));
    assert.ok(answers.length <= 1, 'Personal 出现额外过程回复');
    return answers[0]?.personalDelivery && answers[0];
  }, '未生成唯一终报');
  const state = ledger();
  assert.equal(state.reports.length, 1);
  assert.equal(report.id, state.reports[0].id);
  assert.equal(report.personalDelivery.id, report.id);
  assert.equal(report.personalDelivery.items.length, created.size);
  assert.equal(state.tasks.length, created.size);
  for (const task of state.tasks) {
    assert.equal(task.matter, itemId);
    assert.equal(task.workspace, project);
    assert.equal(task.sid, created.get(task.id).sessionId);
    assert.equal(task.delegation, report.personalDelivery.delegationId);
    assert.equal(task.runs.length, 1);
    assert.equal(task.state, conflict ? 'failed' : 'done');
    const item = report.personalDelivery.items.find(i => i.taskId === task.id);
    assert.equal(item.runId, task.runs[0]);
    assert.equal(item.sessionId, task.sid);
    assert.equal(item.status ?? 'done', task.state);
    if (!conflict) assert.ok(item.files.some(f => f.path === created.get(task.id).path && f.version));
  }
  const expected = conflict ? ['run_shell'] : ['read', 'write'];
  for (const task of state.tasks) {
    const history = (await view(task.sid)).messages.filter(m => m.role === 'tool');
    assert.deepEqual(history.map(m => m.tool), expected);
    const effect = conflict ? 'run_shell' : 'write';
    assert.deepEqual(state.approvals.filter(d => d.sid === task.sid && d.approved).map(d => d.tool), [effect]);
    assert.equal(state.effects.filter(e => e.sid === task.sid && e.tool === effect).length, 1);
  }
  assert.deepEqual([...created.keys()].sort(), [...reviewed].sort());
  for (const name of ['task_create', 'task_inspect', 'task_review', ...expected])
    assert.equal(proof.actions.filter(a => a.name === name).length, created.size, '工具调用次数 ' + name);
  const show = async () => {
    await button('主对话').click();
    const entry = visible(page.locator(attachment ? '.pi-message-assistant[data-message-id="' + report.id + '"]' : '.pi-message-assistant'));
    await entry.first().waitFor();
    assert.equal(await entry.count(), 1);
    assert.equal(await entry.getAttribute('data-message-id'), report.id);
    const messages = (await view(owner)).messages.filter(m => m.personalDelivery);
    assert.deepEqual(messages.map(m => [m.id, sha256(m.text)]), [[report.id, sha256(report.text)]]);
  };
  await show();
  await capture('report');
  await restart(0);
  await show();
  await capture('report-restored');
  proof.checks.push('同一委派只生成一份终报，重启后正文、执行轮、工具回执和请求数保持不变');
}

async function checkProjects() {
  stage = '两个独立决定';
  itemId = await createMatter(title, userGoal);
  await expectCount(1);
  const rejectedId = await createMatter(other, '请在报表助手项目里写入 memo.txt，内容为「上周」。');
  const pair = await expectCount(2);
  assert.deepEqual(pair.map(c => c.matterId).sort(), [itemId, rejectedId].sort());
  for (const card of pair) {
    assert.equal(card.kind, 'project');
    assert.equal(card.blockedSteps.length, 1);
    const row = rows().filter({ hasText: card.blockedSteps[0].title });
    assert.ok(await button('提交决定', row).isDisabled());
    assert.deepEqual(card.choices.map(c => c.detail).sort(), [...projects].sort());
    for (const choice of card.choices) {
      const option = row.locator('label').filter({ hasText: choice.detail });
      assert.ok(choice.effect && (await option.innerText()).includes(choice.effect));
    }
  }
  assert.equal(endpoint.requests.length, 0);
  assert.equal(ledger().tasks.length, 0);
  await capture('project-two');
  const reject = rows().filter({ hasText: other });
  await reject.getByRole('radio', { name: '拒绝', exact: true }).check();
  await button('提交决定', reject).click();
  await receipt(/取消/);
  const [selected] = await expectCount(1);
  assert.equal(selected.token, pair.find(c => c.matterId === itemId).token);
  await oldTicket(pair.find(c => c.matterId === rejectedId), '1');
  assert.equal(endpoint.requests.length, 0);
  const row = rows().filter({ hasText: title });
  if (attachment && !picker) {
    await button('主对话').click();
    await page.locator('.pa-matter__open').filter({hasText:title}).click();
    await editor().fill(pickProject);
    await button('发送').click();
    await until(async()=>proof.actions.some(a=>a.name==='task_reply') && (await cards()).every(d=>d.kind!=='project'),
      '主对话未能确认目录');
    await capture('project-reply');
  } else {
    await row.locator('label').filter({ hasText: project }).getByRole('radio').check();
    await button('提交决定', row).click();
    await receipt(/目录/);
  }
  await oldTicket(selected, '1');
  proof.checks.push('两个独立事项显示两个选择，取消其一不派工，另一项仅绑定所选同名目录');

  stage = '同一补件阻塞两个步骤';
  await workDraft();
  await until(async () => created.size === 1 && (await cards()).some(c => c.kind === 'missing'), '首个补件未登记');
  const [first] = await expectCount(1, false);
  assert.deepEqual(first.blockedSteps.map(s => s.title), [steps[0].title]);
  gate.resolve();
  await until(async () => created.size === 2 && (await view(owner)).session.status === 'idle', '两项委派未登记');
  const [both] = await expectCount(1, false);
  assert.equal(both.kind, 'missing');
  assert.deepEqual(both.paths, ['orders.csv']);
  assert.deepEqual(both.blockedSteps.map(s => s.title).sort(), steps.map(s => s.title).sort());
  assert.notEqual(first.token, both.token);
  await oldTicket(first, 'ready');
  await quietOutsidePanel(both, 1);
  const impact = rows().locator('.pi-decision-steps').filter({ hasText: '受阻步骤' });
  for (const step of steps) assert.ok((await impact.innerText()).includes(step.title));
  assert.deepEqual(ledger().tasks.map(t => [t.state, t.runs.length]), [['waiting', 0], ['waiting', 0]]);
  await capture('missing-two-steps');
  proof.checks.push('同份缺件增加第二个受阻步骤时，计数保持 1，旧选择失效，Work 草稿和焦点保留');

  stage = '重启与补件复查';
  const [restored] = await restart(1);
  assert.deepEqual(restored.blockedSteps.map(s => s.title).sort(), steps.map(s => s.title).sort());
  assert.notEqual(restored.token, both.token);
  await oldTicket(both, 'ready');
  const ready = button(restored.choices.find(c => c.id === 'ready').label, rows());
  await ready.click();
  await rows().getByRole('alert').filter({ hasText: /未找到.*orders\.csv/ }).waitFor();
  await capture('missing-not-ready');
  assert.equal((await expectCount(1))[0].token, restored.token);
  assert.ok(ledger().tasks.every(t => !t.runs.length));
  assert.deepEqual(readdirSync(project), []);
  let source;
  if (attachment) {
    stage = '主会话拖放补件';
    await button('主对话').click();
    await page.locator('.pa-status-supplement').waitFor();
    await editor().fill(unrelated);
    await button('发送').click();
    await page.getByText('试试去公园散步。',{exact:true}).first().waitFor();
    assert.equal((await cards())[0].token,restored.token);
    if (!picker) await editor().fill(declineText);
    await page.locator('.pa-matter__open').filter({ hasText:title }).click();
    await page.locator('.pi-task-reference').filter({ hasText:title }).waitFor();
    assert.equal(await editor().inputValue(), picker ? '' : declineText);
    await capture('quoted-before-drop');
    const external = join(client.root, 'orders.csv');
    writeFileSync(external,orders,{ flag:'wx' });
    if (picker) {
      await app.evaluate(({dialog}, path) => {
        dialog.showOpenDialog = async () => ({filePaths:[path],canceled:false});
      }, external);
      await button('从对话补件').click();
    } else await electronFileDrop(editor(),[external]);
    await page.locator('.pa-supply').filter({hasText:'可能在补'}).waitFor();
    if (!picker) {
      await button('发送').click();
      await page.getByText('表头是 id 和 amount，尚未补件。',{exact:true}).first().waitFor();
      assert.equal((await cards())[0].token,restored.token);
      assert.deepEqual(readdirSync(project),[]);
      assert.ok(ledger().tasks.every(t=>!t.runs.length));
      await capture('chat-no-supply');
      await page.locator('.pi-task-reference[data-following]').filter({hasText:title}).waitFor();
      await editor().fill(supplyText);
      await electronFileDrop(editor(),[external]);
      await page.locator('.pa-supply').filter({hasText:'可能在补'}).waitFor();
    }
    assert.deepEqual(readdirSync(project),[]);
    await capture('drop-before-send');
    mayRun = mayReview = true;
    await button('发送').click();
    await until(async () => existsSync(join(project,'orders.csv')), '未在原项目补件');
    source = fileState('orders.csv');
    assert.equal(readFileSync(external,'utf8'), orders);
    assert.equal(source.sha256,sha256(orders));
    await page.getByText('已补齐 orders.csv，原来的两项工作会继续。文件里有 2 笔订单。',{exact:true}).first().waitFor();
    assert.equal(await editor().inputValue(),'');
    assert.equal(proof.actions.filter(a=>a.name==='task_supply_files').length,1);
    await capture('drop-sent');
    await button('任务面板').click();
  } else {
    writeFileSync(join(project, 'orders.csv'), orders, { flag: 'wx' });
    source = fileState('orders.csv');
    mayRun = mayReview = true;
    await ready.dblclick();
    await receipt(/资料齐全/);
  }
  await expectCount(0);
  await oldTicket(restored, 'ready');
  await reportOnce();
  assert.deepEqual(fileState('orders.csv'), source);
  assert.deepEqual(readdirSync(project).sort(), ['count.txt', 'orders.csv', 'total.txt']);
  for (const step of steps) assert.equal(readFileSync(join(project, step.path), 'utf8'), step.content);
  assert.deepEqual(readdirSync(projects[0]), []);
  if (attachment) {
    stage = '引用进入模型输入';
    await editor().fill(followup);
    await page.locator('.pa-matter__open').filter({hasText:title}).click();
    await page.locator('.pi-task-reference').filter({hasText:title}).waitFor();
    assert.equal(await editor().inputValue(),followup);
    await capture('report-quoted');
    const history = page.locator('.pa-report');
    assert.equal(await history.count(), 1);
    const reportId = (await view(owner)).messages.find(m => m.personalDelivery).id;
    assert.equal(await history.getAttribute('data-report-id'), reportId);
    await history.click();
    await page.locator('.pi-report-location').waitFor();
    assert.equal(await editor().inputValue(),followup);
    await button('退出汇报定位').click();
    await button('移除事项引用').click();
    await button('返回事项').click();
    await page.locator('.pa-matter__open').filter({hasText:other}).click();
    await page.locator('.pi-task-reference').filter({hasText:other}).waitFor();
    await button('返回事项').click();
    await page.locator('.pa-matter__open').filter({hasText:title}).click();
    await page.locator('.pi-task-reference').filter({hasText:title}).waitFor();
    assert.equal(await editor().inputValue(),followup);
    await button('发送').click();
    await until(async () => proof.followup && (await view(owner)).session.status === 'idle','模型输入缺少正确引用');
    const message = (await view(owner)).messages.findLast(m => m.role === 'user');
    assert.equal(message.taskReference?.kind,'matter');
    assert.equal(message.taskReference.id,itemId);
    assert.ok(message.text.includes(followup));
    await page.locator('.pi-task-reference[data-following]').filter({hasText:title}).waitFor();
    await capture('quote-sent');
    await button('返回事项').click();
    await page.locator('.pi-task-reference').waitFor({state:'hidden'});
    assert.equal(ledger().tasks.length,2);
    proof.checks.push((picker ? '选择附件且不输入文字' : '拖放附件并同步发送留言') + '，原两项只执行一次，再发时引用进入模型输入和用户记录');
  } else proof.checks.push('缺件未补时不启动。补齐后双击只续做原分工各一次，实际读取同一份资料，未选目录仍为空');
}

// Drop exactly the final save-copy journal write in the isolated process, after the
// app has written and re-read the copy. Never alter the source tree or a stored receipt.
async function loseFinalReceipt(recovery, destination) {
  await app.evaluate(({ app }, cfg) => {
    if (process.env.FRIEND_ISOLATED_TEST !== '1' || app.getPath('userData') !== cfg.profile ||
        !process.argv.includes('--friend-hidden-test') || !cfg.recovery.startsWith(cfg.profile + '/project-recovery/'))
      throw Error('Only an isolated test profile may inject a receipt fault');
    const fs = process.getBuiltinModule('node:fs');
    const write = fs.writeFileSync;
    globalThis.quietFault = { hit: false, restore: () => { fs.writeFileSync = write; } };
    fs.writeFileSync = function (path, value, ...args) {
      if (typeof path === 'string' && path.startsWith(cfg.recovery + '/review-') &&
          path.endsWith('/journal.next') && typeof value === 'string') {
        const record = JSON.parse(value);
        if (record.status === 'applied' && record.action === 'save-copy' && record.path === cfg.destination) {
          globalThis.quietFault.restore();
          globalThis.quietFault.hit = true;
          throw Error('Controlled missing final copy receipt');
        }
      }
      return write.call(this, path, value, ...args);
    };
  }, { profile: client.data, recovery, destination });
}

async function checkConflict() {
  stage = '受管命令与并发原件修改';
  itemId = await createMatter(title, userGoal);
  const assignment = await until(async () => (await snap()).tasks.find(t => t.matterId === itemId), '执行会话未建立');
  assert.equal(assignment.workspace, project);
  await workDraft();
  const root = join(client.data, 'project-recovery', assignment.sessionId);
  gate.resolve();
  const recovery = await until(() => existsSync(root) && readdirSync(root).filter(d => d.startsWith('change-'))
    .map(d => join(root, d)).find(d => {
      const draft = join(d, 'draft', file);
      return existsSync(draft) && readFileSync(draft, 'utf8') === candidate;
    }), '受管命令未写入隔离候选');
  const source = join(project, file);
  assert.equal(readFileSync(source, 'utf8'), original);
  writeFileSync(source, mine);
  const [pending] = await expectCount(1, false);
  assert.equal(pending.kind, 'conflict');
  assert.equal(pending.matterId, itemId);
  assert.equal(pending.compare.sessionId, assignment.sessionId);
  assert.equal(pending.compare.path, file);
  assert.equal(pending.compare.current.text, mine);
  assert.equal(pending.compare.candidate.text, candidate);
  assert.equal(pending.compare.reason, 'overlap');
  assert.deepEqual(pending.choices.map(c => c.id).sort(), ['copy', 'keep', 'stop']);
  const record = digest(join(recovery, 'journal.json'));
  const message = (await view(assignment.sessionId)).messages.find(m => m.id === pending.compare.messageId);
  assert.equal(message.projectChange.recoveryRecord, record);
  assert.equal(message.projectChange.status, 'conflict');
  assert.ok(!JSON.stringify(pending).includes(recovery));
  assert.equal(ledger().effects.filter(e => e.sid === assignment.sessionId && e.tool === 'run_shell').length, 1);
  assert.deepEqual(ledger().reports, []);
  await quietOutsidePanel(pending, 1);
  const compare = rows().locator('.pi-decision-compare');
  const excerpt = () => rows().getByRole('group', { name: '差异节选' });
  await excerpt().getByText('Amount=43', { exact: true }).waitFor();
  await excerpt().getByText('Amount=42', { exact: true }).waitFor();
  await compare.locator('summary').click();
  assert.equal(await compare.locator('pre[aria-label="当前文件全文"]').textContent(), mine);
  assert.equal(await compare.locator('pre[aria-label="我保留的版本全文"]').textContent(), candidate);
  await capture('overlap');
  proof.checks.push('同一行并发修改，原件与候选分别保留，面板节选和全文与磁盘一致，未提前结案');

  stage = '冲突重启与旧选择';
  const [restored] = await restart(1);
  assert.notEqual(restored.token, pending.token);
  await oldTicket(pending, 'copy');
  const selectCopy = () => rows().getByRole('radio', {
    name: pending.choices.find(c => c.id === 'copy').label, exact: true,
  });
  const submit = button('提交决定', rows());
  const expected = 'monthly.friend-' + record.slice(0, 8) + '.txt';
  assert.equal(restored.compare.destination, expected);
  assert.ok((await rows().innerText()).includes(expected));
  await selectCopy().check();
  writeFileSync(source, latest);
  const saved = fileState(file);
  // Refresh may invalidate the selected radio before the click is delivered.
  // In either ordering the retained IPC ticket must also fail.
  if (await submit.isEnabled()) await submit.click({ timeout: 1500 }).catch(async e => {
    if (!await rows().locator('.pi-decision-updated').isVisible()) throw e;
  });
  await oldTicket(restored, 'copy');
  await rows().locator('.pi-decision-updated').waitFor();
  await excerpt().getByText('Amount=44', { exact: true }).waitFor();
  assert.ok(await submit.isDisabled());
  assert.equal(await selectCopy().isChecked(), false);
  assert.deepEqual(readdirSync(project), [file]);
  const [fresh] = await expectCount(1);
  assert.notEqual(fresh.token, restored.token);
  assert.notEqual(fresh.compare.revision, restored.compare.revision);
  assert.equal(fresh.compare.current.text, latest);
  await capture('refreshed');
  proof.checks.push('重启前的决定不可重放，原件再改后清空上次选择，新的对照展示本人最后一次修改');

  const before = ledger();
  if (flag === '--revoke') {
    stage = '撤回执行会话的参与权限';
    await button('查看任务详情：' + title).click();
    await button('在 Work 打开：' + assignment.title).click();
    await visible(page.locator('[data-visible-session="' + assignment.sessionId + '"]')).first().waitFor();
    await button('当前会话操作').click();
    await button('排除本会话').click();
    await until(async () => !(await snap()).tasks.some(t => t.id === assignment.id), '排除后仍可见');
    await oldTicket(fresh, 'copy');
    await expectCount(0, false);
    await page.evaluate(() => { window.returningAfterExclusion = true; });
    await badge(0).click();
    await button('任务面板').click();
    await button('新建事项', page.locator('.pi-board')).waitFor();
    proof.excludedDetailNotices = await page.evaluate(() => {
      window.returningAfterExclusion = false;
      return window.excludedDetailNotices;
    });
    assert.doesNotMatch(JSON.stringify(proof.excludedDetailNotices), /Amount=|monthly\.txt|更新金额/);
    await assert.rejects(board({ op: 'detail', itemId }), /找不到|不可见/);
    await restart(0);
    await oldTicket(fresh, 'copy');
    await capture('excluded');
    assert.deepEqual(readdirSync(project), [file]);
    for (const k of ['requests', 'effects', 'reports', 'approvals']) assert.deepEqual(ledger()[k], before[k]);
    proof.checks.push('排除原会话后旧决定、重启均未触发副本写入或核验');
  } else {
    stage = flag === '--lost-receipt' ? '丢失副本终态回执' : '另存副本与只读续核';
    if (flag === '--lost-receipt') await loseFinalReceipt(recovery, expected);
    else mayReview = true;
    await selectCopy().check();
    await submit.click();
    await until(() => existsSync(join(project, expected)), '没有看到实际副本');
    assert.equal(readFileSync(join(project, expected), 'utf8'), candidate);
    const copy = fileState(expected);
    const reviews = () => readdirSync(recovery).filter(name => /^review-[0-9a-f]{64}$/.test(name));
    assert.equal(reviews().length, 1);
    const journal = join(recovery, reviews()[0], 'journal.json');
    if (flag === '--lost-receipt') {
      assert.equal(await app.evaluate(() => globalThis.quietFault.hit), true, '回执断点未命中');
      const checkOnly = async () => {
        await until(async () => (await cards())[0]?.state === 'uncertain', '缺少保守核对状态');
        const [uncertain] = await expectCount(1);
        assert.equal(uncertain.state, 'uncertain');
        const check = button('核对结果', rows());
        await check.waitFor();
        assert.equal(await rows().getByRole('radio').count(), 0);
        assert.equal(await button('提交决定', rows()).count(), 0);
        await check.click();
        await rows().getByRole('status').filter({ hasText: /待核实|未确认/ }).waitFor();
        await until(async () => (await cards())[0]?.state === 'uncertain', '核对后不应推断成功');
        assert.equal(json(journal).status, 'applying');
        assert.deepEqual(ledger(), before);
      };
      await checkOnly();
      await capture('receipt-unknown');
      await restart(1);
      await checkOnly();
      await capture('unknown-restored');
      proof.checks.push('另存后丢失最终回执，只提供只读核对。重启核对仍为未知，未补写或发起模型核验');
    } else {
      await receipt(/已另存/);
      await expectCount(0);
      assert.equal(json(journal).status, 'applied');
      await reportOnce();
      proof.checks.push('副本实际存在，后续只提供检查和裁决工具，原件未采纳候选时仅发布未完成终报');
    }
    await oldTicket(fresh, 'copy');
    assert.deepEqual(fileState(expected), copy);
    assert.deepEqual(readdirSync(project).sort(), [file, expected].sort());
    assert.equal(reviews().length, 1);
    proof.copy = { ...copy, journal: json(journal) };
    assert.equal(proof.copy.journal.receipt, record);
    assert.equal(proof.copy.journal.after, copy.sha256);
  }
  assert.deepEqual(fileState(file), saved);
  assert.equal(digest(join(recovery, 'journal.json')), record);
  assert.equal(readFileSync(join(recovery, 'draft', file), 'utf8'), candidate);
}

try {
  const build = await verifiedBuild();
  Object.assign(proof, build);
  endpoint = await fixture(reply);
  client = await isolatedApp(endpoint, executable, { hidden: true });
  projects = (conflict ? ['甲'] : ['甲', '乙']).map(parent => join(client.root, parent, '报表助手'));
  for (const path of projects) mkdirSync(path, { recursive: true });
  project = projects.at(-1);
  if (conflict) writeFileSync(join(project, file), original, { flag: 'wx' });
  stage = '隔离启动';
  await launch();
  await badge(0).click();
  await button('任务面板').click();
  owner = await until(async () => (await snap()).assistantId, 'Personal 未就绪');
  if (conflict) await checkConflict();
  else await checkProjects();
  await noInterruptions();
  assert.deepEqual(await verifiedBuild(), build);
  assert.equal(digest(join(import.meta.dirname, 'pi-desktop-fixture.mjs')), proof.fixtureSha256);
  assert.equal(digest(import.meta.filename), proof.scriptSha256);
  proof.passed = true;
} catch (error) {
  proof.failedAt = stage;
  proof.error = String(error.stack ?? error).slice(0, 2600);
  console.error(stage, proof.error);
  if (owner && page && !page.isClosed()) await capture('diagnostic').catch(e => proof.errors.push(String(e)));
} finally {
  gate.resolve();
  if (flag === '--lost-receipt' && app && page && !page.isClosed()) await app.evaluate(() => globalThis.quietFault?.restore()).catch(() => {});
  await client?.close().catch(e => proof.errors.push(String(e)));
  await endpoint?.close().catch(e => proof.errors.push(String(e)));
  if (endpoint) {
    proof.requests = endpoint.requests.map(({ receivedAt, finishedAt, abortedAt, body }) => ({
      receivedAt, finishedAt, abortedAt, tools: toolNames(body), input: lastUser(body),
      previous: body.messages.at(-1)?.tool_call_id, result: body.messages.at(-1)?.role === 'tool' ? toolText(body).at(-1) : undefined,
    }));
    proof.auxiliary = { titles: endpoint.titles.length, suggestions: endpoint.suggestions.length,
      reviews: endpoint.reviews.length, visualReviews: endpoint.visualReviews.length };
    proof.errors.push(...endpoint.errors);
  }
  if (proof.errors.length || proof.interruptions.length) proof.passed = false;
  if (!proof.passed) process.exitCode = 1;
  persist();
  console.log(JSON.stringify({ scenario, passed: proof.passed, counts: proof.counts, requests: proof.requests?.length, error: proof.error }));
}
