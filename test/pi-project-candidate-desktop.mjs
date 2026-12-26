// Local SSE fixture supplies model replies. The application runs the managed shell,
// retains its real conflicting candidate, and handles both confirmed writes.
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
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
  if (toolNames(body).includes('task_create')) {
    if (prompt.includes('[Friend 任务事件]')) return '此执行的保留候选需要本人对照。';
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
  proof.receipt = { sessionId, messageId: receipt.id, recoveryRecord: receipt.projectChange.recoveryRecord };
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
  await dialog.getByRole('textbox', { name: '副本文件名', exact: true }).fill('monthly-candidate.txt');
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
