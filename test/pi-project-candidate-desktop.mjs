// Local SSE fixture supplies model replies. The application runs the managed shell,
// retains its real candidate, then reviews it from Work and Personal across a restart.
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { deferred, eventually, fixture, isolatedApp, lastUser, repo, tool, toolNames, toolText } from './pi-desktop-fixture.mjs';

const output = resolve(process.env.FRIEND_PI_TEST_OUTPUT ?? join(repo, 'output', 'playwright'), 'project-candidate');
const resultPath = join(output, 'result.json');
if (existsSync(resultPath)) throw Error('Choose an unused evidence directory.');
mkdirSync(output, { recursive: true });
const proof = {
  sourceSha256: JSON.parse(readFileSync(join(repo, 'dist-pi', 'build-info.json'), 'utf8')).sourceSha256,
  fixtureModel: true, passed: false, checks: [], screens: [], errors: [],
};

const matter = '候选恢复桌面验收';
const title = '更新隔离报表';
const goal = '把报表金额改为 42，并补上候选备注。';
const completion = '候选改动已保留，请从原执行记录核对。';
const overlap = { path: 'reports/monthly.txt', original: 'Amount=40\n', user: 'Amount=43\n', candidate: 'Amount=42\n' };
const disjoint = {
  path: 'reports/notes.txt', original: 'Owner=initial\nKeep\nNote=initial\n',
  user: 'Owner=user\nKeep\nNote=initial\n', candidate: 'Owner=initial\nKeep\nNote=candidate\n',
  merged: 'Owner=user\nKeep\nNote=candidate\n',
};
const inputs = [overlap, disjoint];
const copyPath = 'reports/monthly-candidate.txt';
const command = "printf '%s\\n' 'Amount=42' > reports/monthly.txt && " +
  "printf '%s\\n' 'Owner=initial' 'Keep' 'Note=candidate' > reports/notes.txt && sleep 5";
const allowTool = deferred();
const sha = (text) => createHash('sha256').update(text).digest('hex');

const model = await fixture((body) => {
  const prompt = lastUser(body);
  const last = body.messages.at(-1);
  const marker = '[Friend 任务事件]';
  if (toolNames(body).includes('task_create') || prompt.includes(marker)) {
    if (prompt.includes(marker)) {
      // A saved copy can release the review but cannot prove integration.
      assert.deepEqual(toolNames(body).sort(), ['task_inspect', 'task_review']);
      assert.equal(readFileSync(join(client.workspace,copyPath), 'utf8'), overlap.candidate);
      const events = JSON.parse(prompt.slice(prompt.indexOf(marker) + marker.length).trim());
      const review = events.find(event => event.eventKind === 'review');
      if (!review) return '已核对当前状态。';
      if (last.role !== 'tool') return tool('task_inspect', { taskId: review.taskId }, 'inspect_conflict');
      const inspected = JSON.parse(toolText(body).at(-1));
      if (last.tool_call_id === 'inspect_conflict') {
        assert.equal(inspected.status, 'review');
        assert.equal(inspected.taskId, review.taskId);
        assert.ok(inspected.runId);
        return tool('task_review', {
          taskId: review.taskId, runId: inspected.runId, verdict: 'failed', summary: completion,
        }, 'reject_conflict');
      }
      assert.equal(last.tool_call_id, 'reject_conflict');
      assert.equal(inspected.status, 'failed');
      return '此执行的保留候选需要本人对照。';
    }
    assert.ok(prompt.includes(matter) || prompt.includes(goal), 'unexpected assistant request');
    if (last.role !== 'tool') {
      return tool('task_create', { title, goal, projectIndex: 1, agentMode: 'standard' }, 'create_candidate_work');
    }
    assert.equal(last.tool_call_id, 'create_candidate_work');
    assert.ok(JSON.parse(toolText(body).at(-1)).taskId, 'managed work was not created');
    return '已交给原项目中的执行会话。';
  }
  assert.ok(prompt.includes(goal), 'unexpected worker request');
  if (last.role !== 'tool') {
    return { ...tool('run_shell', { command, timeoutMs: 20_000 }, 'run_candidate_shell'), hold: allowTool.promise };
  }
  assert.equal(last.tool_call_id, 'run_candidate_shell');
  const receipt = JSON.parse(toolText(body).at(-1));
  assert.equal(receipt.exitCode, 0);
  assert.equal(receipt.projectChange?.status, 'conflict');
  assert.match(receipt.projectChange.recoveryRecord, /^[a-f0-9]{64}$/u);
  return completion;
});

let client, page;
const visible = (locator) => locator.filter({ visible: true }).first();
const button = (name) => visible(page.getByRole('button', { name, exact: true }));
const snapshot = () => page.evaluate(() => window.friendPi.snapshot());
const act = (action) => page.evaluate((value) => window.friendPi.act(value), action);
const view = (sessionId) => page.evaluate((id) => window.friendPi.view(id), sessionId);
const waitFor = (read, description) => eventually(async () => {
  if (model.errors.length || proof.errors.length) throw Error([...model.errors, ...proof.errors].join('\n'));
  return read();
}, description, 30_000);

async function capture(name) {
  const file = name + '.png';
  await page.screenshot({ path: join(output, file), animations: 'disabled', scale: 'css' });
  proof.screens.push(file);
}

async function expand(details) {
  if (!await details.evaluate((element) => element.open)) await details.locator(':scope > summary').click();
}

// Compare persisted approvals and commands, including ones that settled
// between snapshots, without reading message bodies or approving any action.
function recordedActions(owner, sessionId) {
  const db = new DatabaseSync(join(client.data, 'friend-pi.sqlite'), { readOnly: true });
  try {
    const rows = sql => db.prepare(sql).all(owner, sessionId);
    return {
      approvals: rows('SELECT id, sid, actor, tool, approved FROM decisions WHERE sid IN (?, ?) ORDER BY id'),
      commands: rows('SELECT id, sid, state FROM commands WHERE sid IN (?, ?) ORDER BY id'),
    };
  } finally {
    db.close();
  }
}

// Use the same receipt from Work. The board reads through its real IPC.
async function checkPersonalCandidate({ owner, projectId, assignment, receipt, recovery, workVersion }) {
  const { sessionId, matterId: itemId } = assignment;
  const board = (request) => page.evaluate(arg => window.friendPi.personalTasks(arg), { ownerId: owner, ...request });
  const candidate = (request) => page.evaluate(arg => window.friendPi.projectCandidate(arg), request);
  const destination = 'reports/monthly-personal.txt';
  const file = path => join(client.workspace, path);
  const unchanged = [overlap.path, disjoint.path, copyPath].map(path => {
    const { dev, ino, mtimeNs } = statSync(file(path), { bigint: true });
    return { path, dev, ino, mtimeNs };
  });
  const checkFiles = () => {
    for (const { path, dev, ino, mtimeNs } of unchanged) {
      const stat = statSync(file(path), { bigint: true });
      assert.deepEqual([stat.dev, stat.ino, stat.mtimeNs], [dev, ino, mtimeNs], 'unexpected rewrite of ' + path);
    }
    assert.equal(existsSync(file('monthly-personal.txt')), false);
    assert.equal(readFileSync(file(overlap.path), 'utf8'), overlap.user);
    assert.equal(readFileSync(file(disjoint.path), 'utf8'), disjoint.merged);
    assert.equal(readFileSync(file(copyPath), 'utf8'), overlap.candidate);
    assert.equal(existsSync(file(destination)), false, 'a settled decision must not allow a second copy');
    assert.deepEqual(readdirSync(file('reports')).sort(), ['monthly-candidate.txt', 'monthly.txt', 'notes.txt']);
    assert.equal(existsSync(file('test-was-executed.txt')), false);
    assert.equal(sha(readFileSync(join(recovery, 'journal.json'))), receipt.projectChange.recoveryRecord);
    for (const item of inputs) assert.equal(readFileSync(join(recovery, 'draft', item.path), 'utf8'), item.candidate);
  };
  async function readState() {
    const [detail, decisions, work, personal, state] = await Promise.all([
      board({ op: 'detail', itemId }), board({ op: 'decisionCount' }), view(sessionId), view(owner), snapshot(),
    ]);
    const execution = detail.executions.find(row => row.taskId === assignment.id && row.sessionId === sessionId);
    assert.ok(execution?.workToken, 'candidate must be associated with an openable Work execution');
    const source = work.messages.find(m => m.id === receipt.id);
    assert.equal(source?.projectChange?.recoveryRecord, receipt.projectChange.recoveryRecord);
    assert.deepEqual(execution.candidates, [{
      messageId: source.id, state: 'conflict', count: 2, at: source.at,
    }], 'detail should contain only the source reference, status, count and time');
    const detailText = JSON.stringify(detail);
    assert.ok(!detailText.includes(recovery), 'absolute recovery path leaked into task detail');
    for (const item of inputs) {
      assert.ok(!detailText.includes(item.candidate.trim().split('\n').at(-1)), 'candidate text leaked into detail');
    }
    const task = state.tasks.find(row => row.id === assignment.id);
    assert.equal(task.sessionId, sessionId);
    assert.equal(work.session.status, 'idle');
    assert.deepEqual(work.pending, []);
    assert.deepEqual(work.queue, []);
    const messages = v => v.messages.map(m => [m.id, m.role, m.tool, sha(m.text)]);
    return {
      ...recordedActions(owner, sessionId),
      decisions: decisions.count, requests: model.requests.length, permission: work.session.permission,
      taskCount: state.tasks.length, status: task.status, runId: task.currentRunId,
      runs: task.runs.map(run => [run.id, run.status]), reports: detail.reports ?? [],
      work: messages(work), personal: messages(personal), title: detail.item.title, executionTitle: execution.title,
    };
  }

  checkFiles();
  const before = await readState();
  assert.equal(before.decisions, 0);
  assert.ok(before.commands.some(row => row.sid === sessionId && row.state === 'consumed'));
  assert.equal(before.status, 'failed');
  assert.deepEqual(before.reports.map(r => [r.id, r.outcome]), [[proof.receipt.reportId, 'failed']]);
  assert.equal(before.runId, proof.receipt.failedRunId);
  assert.ok(before.personal.some(([id, , , digest]) => id === proof.receipt.reportId && digest === proof.receipt.reportTextSha256),
    'the failed report should survive Work review and restart');
  await assert.rejects(() => candidate({ op: 'inspect', sessionId: projectId, messageId: receipt.id }),
    /授权|失效/u, 'a different session in the same directory must not open this receipt');
  await assert.rejects(() => candidate({ op: 'inspect', sessionId, messageId: receipt.id, path: overlap.path }),
    /原执行记录|文件/u, 'inspection must derive its paths from the original receipt');
  page.on('dialog', dialog => {
    proof.errors.push('Unexpected dialog during Personal review: ' + dialog.type());
    void dialog.dismiss().catch(error => proof.errors.push(String(error)));
  });
  await button('Personal Agent').click();
  await button('任务面板').click();
  const detail = page.getByRole('region', { name: '任务详情', exact: true });
  const trigger = detail.locator('summary').filter({ hasText: /^保留的项目改动$/u });
  const progress = detail.locator('section[aria-label="候选处理进度"]');
  async function openDetail() {
    await button('查看任务详情：' + before.title).click();
    await trigger.waitFor();
    assert.equal(await trigger.evaluate(el => el.closest('details').open), false);
    assert.equal(await progress.count(), 0, 'no comparison should be mounted before expansion');
    assert.ok(!(await detail.textContent()).includes(recovery));
    await trigger.click();
    const reference = detail.getByRole('group', { name: '回执 1 · ' + before.executionTitle, exact: true });
    await reference.getByText(/写回冲突 · 2 项改动/u).waitFor();
    assert.equal(await progress.count(), 0);
    await reference.getByRole('button', { name: '核对处理进度', exact: true }).click();
    await progress.getByText('1 项待核对', { exact: true }).waitFor();
    assert.equal(await progress.getByRole('button', { name: /追加到草稿/u }).count(), 0);
    assert.match(await progress.textContent(), /选择「在 Work 打开」进行复验/);
    assert.doesNotMatch(await progress.textContent(), /在本会话用 run_tests/);
    assert.equal(await progress.getByRole('button', { name: /继续审阅/u }).count(), 1);
    assert.ok((await progress.textContent()).includes(copyPath));
    return progress.locator('code[title]').first().getAttribute('title');
  }
  assert.equal(await openDetail(), workVersion);
  assert.deepEqual(await readState(), before);
  await progress.scrollIntoViewIfNeeded();
  await capture('05-Personal候选进度');
  await progress.getByRole('button', { name: '继续审阅 ' + overlap.path, exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '审阅保留的文件改动', exact: true });
  const action = name => dialog.getByRole('button', { name, exact: true });
  async function checkReview() {
    await dialog.getByText(/检测到冲突/u).waitFor();
    assert.equal(await dialog.locator('pre[aria-label="当前项目文件内容"]').textContent(), overlap.user);
    assert.equal(await dialog.locator('pre[aria-label="保留候选内容"]').textContent(), overlap.candidate);
    assert.equal(await action('预览合并…').count(), 0);
    checkFiles();
  }
  await checkReview();
  await capture('06-Personal冲突对照');
  const disposition = dialog.getByRole('status').filter({ hasText: '此项已处理' });
  await disposition.getByText(copyPath, { exact: true }).waitFor();
  assert.equal(await action('另存副本…').count(), 0);
  await action('关闭候选对照').click();
  await dialog.waitFor({ state: 'detached' });
  const request = { sessionId, messageId: receipt.id, path: overlap.path };
  const review = await candidate({ ...request, op: 'review' });
  assert.deepEqual(review.disposition, { action: 'copy', path: copyPath });
  await assert.rejects(() => candidate({ ...request, op: 'apply', action: 'save-copy', destination,
    revision: review.revision }), /失效/u, 'a read-only preview must not grant another save');
  await detail.getByRole('button', { name: '返回任务面板', exact: true }).click();
  await detail.waitFor({ state: 'detached' });
  assert.equal(await openDetail(), workVersion);
  await progress.getByText(copyPath, { exact: true }).waitFor();
  await progress.scrollIntoViewIfNeeded();
  await capture('07-Personal处置后复读');
  checkFiles();
  const after = await readState();
  assert.deepEqual(after, before, 'review must not dispatch, change approvals, resolve decisions or replace history');
  proof.personal = { itemId, sessionId, messageId: receipt.id, workVersion, destination: copyPath,
    sha256: sha(readFileSync(file(copyPath))), requests: after.requests, decisions: after.decisions,
    runId: after.runId, reports: after.reports.length, approvals: after.approvals.length, commands: after.commands.length,
    actionDelta: { approvals: after.approvals.length - before.approvals.length,
      commands: after.commands.length - before.commands.length, requests: after.requests - before.requests } };
  proof.checks.push('Personal 仅按原回执展示已处理候选和副本路径。错会话、只读对照均不能触发写入，重读后原件、副本、合并结果、决定、会话与执行轮保持不变');
}

try {
  client = await isolatedApp(model, process.env.FRIEND_TEST_CANDIDATE, { hidden: true });
  mkdirSync(join(client.workspace, 'reports'));
  writeFileSync(join(client.workspace, 'package.json'), JSON.stringify({
    scripts: { test: 'printf unexpected > test-was-executed.txt' },
  }));
  for (const item of inputs) writeFileSync(join(client.workspace, item.path), item.original);

  const launched = await client.launch();
  page = launched.page;
  page.on('pageerror', (error) => proof.errors.push(error.message));
  await page.setViewportSize({ width: 1150, height: 800 });
  await launched.app.evaluate(({ dialog }, workspace) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [workspace] });
  }, client.workspace);

  await button('Work Agent').click();
  const project = await act({ type: 'new', choose: true, fromWork: true, title: '隔离报表项目' });
  assert.ok(project.id);
  assert.equal((await view(project.id)).session.workspace, client.workspace);
  await button('Personal Agent').click();
  await button('主对话').click();
  const owner = await waitFor(async () => (await snapshot()).assistantId, 'Personal assistant did not open');
  await act({ type: 'createMatter', id: owner, requestId: randomUUID(), title: matter, goal,
    projects: [client.workspace], files: [], dispatch: true });

  const assignment = await waitFor(async () => (await snapshot()).tasks.find((entry) => entry.title === title),
    'authorized project delegation is missing');
  assert.equal(assignment.workspace, client.workspace);
  const sessionId = assignment.sessionId;
  // The fixture still holds the worker tool response. An active execution
  // cannot offer a receipt or a write, even though the task is already listed.
  const activeExecution = await waitFor(async () => {
    const detail = await page.evaluate(arg => window.friendPi.personalTasks(arg),
      { op: 'detail', ownerId: owner, itemId: assignment.matterId });
    return detail.executions.find(row => row.sessionId === sessionId);
  }, 'running execution was not listed in the original matter');
  assert.equal(Object.hasOwn(activeExecution, 'candidates'), false);
  const recoveryRoot = join(client.data, 'project-recovery', sessionId);
  const recoveryPromise = waitFor(() => {
    if (!existsSync(recoveryRoot)) return;
    return readdirSync(recoveryRoot).filter((name) => name.startsWith('change-')).map((name) => join(recoveryRoot, name))
      .find((directory) => inputs.every((item) => {
        const stagedFile = join(directory, 'draft', item.path);
        return existsSync(stagedFile) && readFileSync(stagedFile, 'utf8') === item.candidate;
      }));
  }, 'the real managed shell did not write both candidate files into its draft');
  allowTool.resolve();
  const recovery = await recoveryPromise;
  // Simulate another editor saving to the real project while the draft command is still alive.
  for (const item of inputs) {
    const file = join(client.workspace, item.path);
    assert.equal(readFileSync(file, 'utf8'), item.original);
    writeFileSync(file, item.user);
  }

  const receipt = await waitFor(async () => {
    const current = await view(sessionId);
    if (current.session.status !== 'idle' || current.pending.length) return;
    return current.messages.find((message) => message.tool === 'run_shell' && message.projectChange?.recoveryRecord);
  }, 'the original Work session did not settle with a recoverable project receipt');
  assert.equal(receipt.projectChange.status, 'conflict');
  assert.equal(receipt.projectChange.recovery, recovery);
  assert.match(receipt.projectChange.recoveryRecord, /^[a-f0-9]{64}$/u);
  for (const item of inputs) {
    assert.equal(readFileSync(join(client.workspace, item.path), 'utf8'), item.user);
    assert.equal(readFileSync(join(recovery, 'draft', item.path), 'utf8'), item.candidate);
  }
  const board = request => page.evaluate(arg => window.friendPi.personalTasks(arg), { ownerId: owner, ...request });
  const decision = await waitFor(async () => {
    const { decisions } = await board({ op: 'decisions' });
    return decisions.find(d => d.kind === 'conflict' && d.compare?.messageId === receipt.id);
  }, 'missing conflict decision for the overlapping edit');
  assert.equal(decision.compare.path, overlap.path);
  assert.deepEqual(await board({ op: 'decisionCount' }), { count: 1 });
  assert.equal((await view(owner)).messages.filter(m => m.personalDelivery).length, 0);
  proof.checks.push('真实受管命令保留两份候选，原项目保留并发用户写入');

  await button('Work Agent').click();
  await visible(page.locator(`[data-session-id="${sessionId}"] > button[aria-current]`)).click();
  const chat = visible(page.locator(`[data-visible-session="${sessionId}"]`));
  const card = `.pi-tool-card[data-message-id="${receipt.id}"]`;
  const trace = chat.locator('.pi-execution-trace').filter({ has: page.locator(card) });
  await expand(trace.locator('.pi-tool-trace-collapse'));
  const step = trace.locator(card).locator(':scope > details');
  await expand(step);
  const dialog = page.getByRole('dialog', { name: '审阅保留的文件改动', exact: true });
  const action = (name) => dialog.getByRole('button', { name, exact: true });
  async function openCandidate(item) {
    const file = step.locator('section[aria-label="项目改动对照"] > details').filter({ hasText: item.path });
    await expand(file);
    const open = file.getByRole('button', { name: '对照候选', exact: true });
    await open.focus();
    await open.click();
    const current = dialog.locator('pre[aria-label="当前项目文件内容"]');
    const candidate = dialog.locator('pre[aria-label="保留候选内容"]');
    await current.waitFor();
    assert.equal(await current.textContent(), item.user);
    assert.equal(await candidate.textContent(), item.candidate);
    return open;
  }

  const conflictButton = await openCandidate(overlap);
  await dialog.getByText(/检测到冲突/).waitFor();
  assert.equal(await action('预览合并…').count(), 0);
  assert.equal(await action('确认保存副本').count(), 0);
  assert.equal(existsSync(join(client.workspace, copyPath)), false);
  await capture('01-真实冲突对照');
  await action('另存副本…').click();
  const name = dialog.getByRole('textbox', { name: '副本文件名', exact: true });
  await name.fill('../monthly-personal.txt');
  assert.ok(await action('确认保存副本').isDisabled());
  await name.fill('notes.txt');
  await action('确认保存副本').click();
  const error = dialog.getByRole('alert');
  await error.filter({ hasText: /已存在/u }).waitFor();
  assert.ok(!(await error.textContent()).includes(recovery));
  for (const item of inputs) assert.equal(readFileSync(join(client.workspace, item.path), 'utf8'), item.user);
  await capture('01b-同名保护');
  await action('重新读取对照').click();
  await dialog.getByText(/检测到冲突/).waitFor();
  await action('另存副本…').click();
  await name.fill('monthly-candidate.txt');
  assert.equal(existsSync(join(client.workspace, copyPath)), false);
  await action('确认保存副本').click();
  await dialog.getByText('副本已保存并回读', { exact: true }).waitFor();
  assert.equal(await dialog.getByText(sha(overlap.candidate), { exact: true }).count(), 1);
  assert.equal(readFileSync(join(client.workspace, copyPath), 'utf8'), overlap.candidate);
  assert.equal(readFileSync(join(client.workspace, overlap.path), 'utf8'), overlap.user);
  await capture('02-副本回读');
  await action('完成').click();
  await dialog.waitFor({ state: 'detached' });
  await waitFor(() => conflictButton.evaluate((element) => element === document.activeElement), 'focus did not return to the Work action');
  proof.checks.push('冲突只能明确确认后另存，新副本的实际内容与回读哈希一致');

  await waitFor(async () => (await board({ op: 'decisionCount' })).count === 0,
    'Work copy did not release its Personal decision');
  await assert.rejects(board({ op: 'resolveDecision', decisionId: decision.id, token: decision.token,
    response: { kind: 'choice', choiceId: 'copy' } }), /失效|已处理/u);
  const failedMessage = await waitFor(async () => {
    const current = (await snapshot()).tasks.find(row => row.id === assignment.id);
    if (current?.status !== 'failed') return;
    const personal = await view(owner);
    if (personal.session.status !== 'idle') return;
    const reports = personal.messages.filter(m => m.personalDelivery);
    assert.ok(reports.length <= 1);
    return reports[0];
  }, 'conflict did not settle with a failed delivery report');
  const failed = failedMessage.personalDelivery;
  assert.equal(failedMessage.id, failed.id);
  assert.match(failedMessage.text, /本次交付未完成/u);
  assert.equal(failed.items.length, 1);
  assert.equal(failed.items[0].taskId, assignment.id);
  assert.equal(failed.items[0].status, 'failed');
  proof.receipt = { sessionId, messageId: receipt.id, recoveryRecord: receipt.projectChange.recoveryRecord,
    reportId: failed.id, reportTextSha256: sha(failedMessage.text), failedRunId: failed.items[0].runId };
  assert.equal((await snapshot()).tasks.find(t => t.id === assignment.id).runs.length, 1);
  proof.checks.push('Work 确认副本后旧决定失效。只读核验仅发布一次未完成终报，未重派工');

  await openCandidate(disjoint);
  await action('预览合并…').click();
  assert.equal(await dialog.locator('pre[aria-label="将写入的合并结果"]').textContent(), disjoint.merged);
  assert.equal(readFileSync(join(client.workspace, disjoint.path), 'utf8'), disjoint.user);
  await action('确认合并').click();
  await dialog.getByText('文件已合并并回读', { exact: true }).waitFor();
  assert.equal(await dialog.getByText(sha(disjoint.merged), { exact: true }).count(), 1);
  assert.equal(readFileSync(join(client.workspace, disjoint.path), 'utf8'), disjoint.merged);
  assert.equal(readFileSync(join(recovery, 'draft', disjoint.path), 'utf8'), disjoint.candidate);
  assert.equal(readFileSync(join(client.workspace, overlap.path), 'utf8'), overlap.user);
  await capture('03-独立改动合并回读');
  proof.checks.push('独立改动的合并预览与真实写入一致，原始保留候选可追溯');
  await action('完成').click();
  const progress = step.locator('section[aria-label="候选处理进度"]');
  await progress.getByText('1 项待核对', { exact: true }).waitFor();
  assert.match(await progress.textContent(), /冲突待处理[\s\S]*monthly-candidate\.txt[\s\S]*已包含候选改动/);
  const version = await progress.locator('code[title]').first().getAttribute('title');
  assert.match(version, /^[a-f0-9]{64}$/);
  await client.closeWindow();
  ({ page } = await client.launch());
  page.on('pageerror', error => proof.errors.push(error.message));
  await button('Work Agent').click();
  await visible(page.locator(`[data-session-id="${sessionId}"] > button[aria-current]`)).click();
  const restored = visible(page.locator(`[data-visible-session="${sessionId}"]`));
  await restored.getByRole('button', { name: /定位保留候选/ }).click();
  const recovered = restored.locator(card);
  await recovered.getByRole('button', { name: '核对处理进度' }).click();
  const summary = recovered.locator('section[aria-label="候选处理进度"]');
  await summary.getByText('1 项待核对', { exact: true }).waitFor();
  assert.equal(await summary.locator('code[title]').first().getAttribute('title'), version);
  assert.equal(await summary.getByRole('button', { name: /继续审阅/ }).count(), 1);
  await summary.getByRole('button', { name: '继续审阅 ' + overlap.path }).click();
  const reopened = page.getByRole('dialog', { name: '审阅保留的文件改动' });
  await reopened.getByText(/检测到冲突/).waitFor();
  await reopened.getByRole('status').getByText(copyPath, { exact: true }).waitFor();
  assert.equal(await reopened.getByRole('button', { name: '另存副本…' }).count(), 0);
  assert.equal(await reopened.locator('pre[aria-label="当前项目文件内容"]').textContent(), overlap.user);
  await reopened.getByRole('button', { name: '关闭候选对照' }).click();
  const editor = visible(page.getByRole('textbox', { name: '输入消息', exact: true }));
  await editor.fill('原有草稿');
  const requests = model.requests.length;
  await summary.getByRole('button', { name: '将复验请求追加到草稿' }).click();
  await waitFor(async () => (await editor.inputValue()).includes(version), 'version missing from verification draft');
  assert.match(await editor.inputValue(), /^原有草稿\n[\s\S]*run_tests/);
  assert.equal(model.requests.length, requests);
  assert.equal(existsSync(join(client.workspace, 'test-was-executed.txt')), false);
  assert.equal(readFileSync(join(client.workspace, overlap.path), 'utf8'), overlap.user);
  assert.equal(readFileSync(join(client.workspace, disjoint.path), 'utf8'), disjoint.merged);
  await capture('04-重启定位与复验草稿');
  proof.checks.push('重启回到原记录，副本仍待核对，合并文件已包含改动。复验只追加草稿，不执行脚本');
  await checkPersonalCandidate({ owner, projectId: project.id, assignment, receipt, recovery, workVersion: version });
  assert.deepEqual(model.errors, []);
  assert.deepEqual(proof.errors, []);
  proof.passed = true;
} catch (error) {
  process.exitCode = 1;
  proof.error = String(error.stack ?? error).slice(0, 1500);
  if (page && !page.isClosed()) await capture('failure').catch(() => {});
} finally {
  allowTool.resolve();
  await client?.close().catch(() => {});
  await model.close();
  writeFileSync(resultPath, JSON.stringify(proof, null, 2) + '\n');
  console.log(JSON.stringify({ passed: proof.passed, checks: proof.checks, error: proof.error, errors: proof.errors }));
}
