// Electron, trusted bridge, local model fixture, and a real failing compiler invocation.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  deferred, eventually, fixture, isolatedApp, lastUser, repo, tool, toolNames, toolText,
} from './pi-desktop-fixture.mjs';

const out = join(process.env.FRIEND_PI_TEST_OUTPUT ?? join(repo, 'output', 'playwright'), 'project-followup');
mkdirSync(out, { recursive: true });
const sourcePath = 'src/login.c';
const original = 'int login(void) { return broken_login_symbol; }\n';
const repaired = 'int login(void) { return 3; }\n';
const legacyPrompt = '运行旧只读授权项目的构建。';
const newPrompt = '优化登录页，运行构建并等待。';
const approvalPrompt = '用一次单独的本人许可运行构建。';
const revokedPrompt = '撤权后复跑同一构建。';
const diagnosisMarker = 'Friend 检测到你正在协作的项目有一次构建失败';
const holdSource = deferred();
const endpoint = await fixture((body, index) => {
  const request = lastUser(body);
  const afterTool = body.messages.at(-1)?.role === 'tool';
  if (request.includes(diagnosisMarker)) {
    assert.deepEqual(toolNames(body), ['read'], '诊断只加载受限读取工具');
    if (!afterTool) return tool('read', { path: sourcePath }, 'diagnose_read_' + index);
    const read = JSON.parse(toolText(body).at(-1));
    assert.equal(read.path, sourcePath);
    assert.equal(read.content, original);
    return JSON.stringify({
      reason: '构建失败源于登录函数返回了未声明的标识符。',
      patch: { path: sourcePath, oldText: 'broken_login_symbol', newText: '3' },
    });
  }
  if ([legacyPrompt, newPrompt, approvalPrompt, revokedPrompt].includes(request)) {
    if (!afterTool) return tool('run_shell', { command: 'make build' }, 'build_' + index);
    if (request === newPrompt) return { hold: holdSource.promise, content: '原会话已记录构建失败。' };
    return '原会话保留了失败的工具回执。';
  }
  return '此消息来自隔离测试。';
});

const client = await isolatedApp(endpoint, undefined, { hidden: true });
const result = {
  passed: false, source: undefined, usedRealServices: false, checks: [], screens: [],
  pageErrors: [], evidence: {},
};
let page, app, owner;
let stage = '启动隔离 Electron';
const act = (arg) => page.evaluate((request) => window.friendPi.act(request), arg);
const snapshot = () => page.evaluate(() => window.friendPi.snapshot());
const view = (id) => page.evaluate((sessionId) => window.friendPi.view(sessionId), id);
const followup = () => page.evaluate((ownerId) => window.friendPi.projectFollowup({ op: 'read', ownerId }), owner);
const desk = (id) => page.evaluate((sessionId) => window.friendPi.localDesk({ op: 'read', sessionId }), id);
const diagnosisCount = () => endpoint.requests.filter(({ body }) => lastUser(body).includes(diagnosisMarker)).length;
const mode = (name) => page.getByRole('button', { name, exact: true }).filter({ visible: true }).first();
const aux = (name) => page.locator('details.pi-aux-section').filter({
  has: page.getByText(name, { exact: true }),
}).first();

async function launch() {
  ({ app, page } = await client.launch());
  await page.setViewportSize({ width: 1180, height: 850 });
  page.on('pageerror', (error) => result.pageErrors.push(String(error)));
  await mode('Work Agent').waitFor({ timeout: 25_000 });
  await selectDirectory(client.workspace);
}

async function selectDirectory(workspace) {
  await app.evaluate(({ dialog }, workspace) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [workspace] });
  }, workspace);
}

async function toBoard() {
  await mode('Personal Agent').click();
  const board = page.getByRole('button', { name: '任务面板', exact: true })
    .or(page.getByRole('tab', { name: '任务面板', exact: true })).filter({ visible: true }).first();
  await board.click();
  await page.getByRole('heading', { name: '任务面板', exact: true }).waitFor();
}

async function openAux(name) {
  const section = aux(name);
  await section.waitFor();
  if (!(await section.evaluate((el) => el.open))) await section.locator(':scope > summary').click();
  return section;
}

async function capture(name) {
  await page.screenshot({ path: join(out, name), scale: 'css', animations: 'disabled' });
  result.screens.push(name);
}

async function build(sessionId, text, exitCode, approve = false) {
  await act({ type: 'send', id: sessionId, text, mode: 'steer' });
  if (approve) {
    const request = await eventually(async () => (await view(sessionId)).pending.find(
      (item) => item.kind === 'approval' && item.tool === 'run_shell',
    ), '缺少逐次 shell 审批');
    assert.equal(request.detail, 'make build');
    await act({ type: 'answer', id: sessionId, requestId: request.id, value: true });
  }
  return eventually(async () => {
    const sessionView = await view(sessionId);
    const after = sessionView.messages.findLast((message) => message.role === 'user' && message.text === text);
    return after && sessionView.messages.findLast((message) => (
      message.role === 'tool' && !message.running && message.tool === 'run_shell' &&
      message.command === 'make build' && message.exitCode === exitCode && message.at >= after.at
    ));
  }, '原会话缺少实际构建回执 ' + text, 20_000);
}

function initializeProject(workspace) {
  // Only this disposable fixture has a clean baseline. No project from the user's profile is loaded.
  mkdirSync(join(workspace, 'src'), { recursive: true });
  writeFileSync(join(workspace, sourcePath), original);
  writeFileSync(join(workspace, 'Makefile'), '.PHONY: build\nbuild:\n\t/usr/bin/cc -std=c11 -Werror -c src/login.c -o login.o\n');
  const git = (...args) => execFileSync('/usr/bin/git', ['-C', workspace, ...args], {
    encoding: 'utf8',
    stdio: 'pipe',
    env: { PATH: '/usr/bin:/bin', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' },
  });
  git('init', '-q');
  git('add', '--', sourcePath, 'Makefile');
  git('-c', 'user.name=Friend Test', '-c', 'user.email=fixture@invalid.test', 'commit', '-q', '-m', 'fixture baseline');
}

try {
  result.source = JSON.parse(readFileSync(join(repo, 'dist-pi', 'build-info.json'), 'utf8')).sourceSha256;
  initializeProject(client.workspace);
  await launch();
  owner = (await act({ type: 'assistant' })).id;
  assert.ok(owner);

  stage = '旧只读项目保持只读';
  await mode('Work Agent').click();
  const legacy = (await act({ type: 'new', choose: true, fromWork: true, title: '旧只读构建' })).id;
  assert.ok(legacy);
  await act({ type: 'update', id: legacy, patch: { permission: 'allPermissions' } });
  await toBoard();
  const scope = await openAux('可见范围');
  const legacyRow = scope.locator('ul.pi-aux-targets > li').filter({ hasText: '旧只读构建' });
  const observe = legacyRow.getByRole('switch', { name: '允许助理只读查看本项目状态' });
  assert.equal(await observe.isChecked(),false);
  await observe.click();
  await eventually(() => observe.isChecked(), '只读授权未完成');
  await eventually(async () => (await desk(legacy)).projectAllowed, '只读状态未生效');
  const grantPanel = await openAux('项目主动跟进');
  const grant = grantPanel.getByRole('switch', { name: '允许主动跟进 ' + client.workspace, exact: true });
  await grant.waitFor();
  await grantPanel.getByText(/make build、npm run build 或 npm run check/).waitFor();
  assert.equal(await grant.isChecked(), false);
  assert.deepEqual((await followup()).projects, []);
  await capture('01-read-only.png');
  await mode('Work Agent').click();
  const legacyFailure = await build(legacy, legacyPrompt, 2);
  await eventually(async () => (await view(legacy)).session.status === 'idle', '历史会话未结束');
  assert.equal(diagnosisCount(), 0);
  assert.deepEqual((await followup()).cases, []);
  result.evidence.legacy = { session: legacy, failureReceipt: legacyFailure.id, exitCode: legacyFailure.exitCode };
  result.checks.push('只读项目的真实编译失败不触发排查');

  stage = '明确开启并仅纳管新 Work 会话';
  await toBoard();
  await openAux('项目主动跟进');
  await grant.click();
  await eventually(() => grant.isChecked(), '授权状态未回显');
  await eventually(async () => (await followup()).projects.includes(client.workspace), '主动授权没有生效');
  assert.equal((await followup()).sources.some((item) => item.id === legacy), false);
  await mode('Work Agent').click();
  const work = (await act({ type: 'new', workspace: client.workspace, fromWork: true, title: '优化登录页' })).id;
  assert.ok(work);
  await act({ type: 'update', id: work, patch: { permission: 'allPermissions' } });
  assert.ok((await followup()).sources.some((item) => item.id === work && !item.paused));

  stage = '忙碌的原会话与独立只读排查并行';
  const failure = await build(work, newPrompt, 2);
  const pending = await eventually(async () => (await followup()).cases.find(
    (item) => item.sourceId === work && item.status === 'waiting' && item.diagnosticReplyId,
  ), '只读排查未实际完成，或原会话未被保留', 30_000);
  assert.equal(pending.failureId, failure.id);
  assert.ok(pending.diagnosticId && pending.diagnosticId !== work);
  assert.equal((await view(work)).session.status, 'running');
  assert.equal(readFileSync(join(client.workspace, sourcePath), 'utf8'), original);
  assert.equal((await snapshot()).tasks.length, 0);
  assert.equal(diagnosisCount(), 2, '诊断使用一条会话和两次模型调用');
  assert.equal((await snapshot()).sessions.some((s) => s.id === pending.diagnosticId), false);
  await toBoard();
  await openAux('项目主动跟进');
  await page.getByText('优化登录页 · 等待项目空闲', { exact: true }).click();
  await capture('02-diagnosis-waiting.png');
  result.checks.push('原会话仍运行，另开一条只读排查并保留失败、读取及诊断事实');

  stage = '原会话释放后无人参与地修复并隔离复验';
  const originalMessages = (await view(work)).messages.filter((m) => m.role === 'user').map((m) => m.id);
  const originalRequestCount = endpoint.requests.filter(({ body }) => lastUser(body) === newPrompt).length;
  holdSource.resolve();
  const verified = await eventually(async () => (await followup()).cases.find(
    (item) => item.id === pending.id && item.status === 'verified' && item.isolatedVerification?.status === 'verified',
  ), '未完成无人参与的隔离构建复验', 30_000);
  assert.equal(verified.repair.mode, 'automatic');
  assert.equal(readFileSync(join(client.workspace, sourcePath), 'utf8'), repaired);
  assert.equal(verified.repair.afterHash, createHash('sha256').update(repaired).digest('hex'));
  const main = await view(work);
  assert.equal(main.session.permission, 'allPermissions');
  assert.deepEqual(main.messages.filter((m) => m.role === 'user').map((m) => m.id), originalMessages);
  assert.equal(main.messages.filter((m) => m.tool === 'run_shell').length, 1);
  assert.equal(endpoint.requests.filter(({ body }) => lastUser(body) === newPrompt).length, originalRequestCount);
  assert.equal(diagnosisCount(), 2);
  assert.equal(verified.verificationId, verified.isolatedVerification.id);
  assert.equal(verified.isolatedVerification.exitCode, 0);
  const verificationRoot = join(client.data, 'project-verification');
  const artifact = readFileSync(join(verificationRoot, verified.isolatedVerification.retainedId, 'draft', 'login.o'));
  assert.ok(artifact.length > 0);
  assert.equal(existsSync(join(client.workspace, 'login.o')), false);
  result.evidence.active = {
    session: work, failureReceipt: failure.id, diagnosticSession: pending.diagnosticId,
    diagnosticReply: pending.diagnosticReplyId, repair: verified.repair, verification: verified.isolatedVerification,
    isolatedArtifactHash: createHash('sha256').update(artifact).digest('hex'), sourceUserInputs: originalMessages.length,
  };
  const follow = aux('项目主动跟进');
  if (await follow.evaluate((el)=>el.open)) await follow.locator(':scope > summary').click();
  const publicSteps = page.getByRole('region',{name:'来自 Work 的构建跟进'});
  const verifiedRow=publicSteps.locator('details').filter({hasText:'优化登录页 · 隔离构建复验通过'}).first();
  await verifiedRow.waitFor();
  if (!await verifiedRow.evaluate((el)=>el.open)) await verifiedRow.locator('summary').click();
  await publicSteps.getByText(/复验退出码 0/).waitFor();
  assert.equal(await follow.evaluate((el)=>el.open),false);
  await capture('03-followup-verified.png');
  result.checks.push('原会话无需追加发言；仅在隔离副本完成编译并保留产物，回执匹配修复后的完整项目版本');

  stage = '一次性命令批准不可用于自动复验';
  const limitedProject = join(client.root, 'approve-once');
  initializeProject(limitedProject);
  await selectDirectory(limitedProject);
  await mode('Work Agent').click();
  const seedSession = (await act({ type: 'new', choose: true, fromWork: true, title: '逐次审批项目' })).id;
  assert.ok(seedSession);
  await toBoard();
  const limitedPanel = await openAux('项目主动跟进');
  const limitedGrant = limitedPanel.getByRole('switch', { name: '允许主动跟进 ' + limitedProject, exact: true });
  assert.equal(await limitedGrant.isChecked(),false);
  await limitedGrant.click();
  await eventually(() => limitedGrant.isChecked(),'单次授权项目没有确认跟进范围');
  await eventually(async () => (await followup()).projects.includes(limitedProject), '候选项目授权未生效');
  await mode('Work Agent').click();
  const limited = (await act({ type: 'new', workspace: limitedProject, fromWork: true, title: '需逐次批准构建' })).id;
  assert.ok(limited);
  await act({ type: 'update', id: limited, patch: { permission: 'auto' } });
  const limitedFailure = await build(limited, approvalPrompt, 2, true);
  const pendingManual = await eventually(async () => (await followup()).cases.find(
    (item) => item.sourceId === limited && item.status === 'applied',
  ), '缺少权限不足时的待验收状态', 25_000);
  assert.equal(pendingManual.failureId, limitedFailure.id);
  assert.equal(pendingManual.isolatedVerification, undefined);
  assert.equal(readFileSync(join(limitedProject, sourcePath), 'utf8'), repaired);
  assert.deepEqual(readdirSync(verificationRoot), [verified.isolatedVerification.retainedId]);
  await toBoard();
  await openAux('项目主动跟进');
  await page.getByText('需逐次批准构建 · 已修改，待构建复验', { exact: true }).waitFor();
  const manualRow = publicSteps.locator('details').filter({ hasText: '需逐次批准构建 · 已修改，待构建复验' });
  await manualRow.locator('summary').click();
  await manualRow.getByRole('button', { name: '核对文件版本' }).click();
  await manualRow.getByRole('status').filter({ hasText: '与拟改版本一致' }).waitFor();
  assert.equal((await followup()).cases.find((row) => row.id === pendingManual.id).verificationId, undefined);
  assert.deepEqual(readdirSync(verificationRoot), [verified.isolatedVerification.retainedId]);
  await capture('04-followup-permission.png');
  await manualRow.getByRole('button', { name: '在 Work 打开原会话' }).click();
  await page.locator(`[data-session-id="${limited}"] button[aria-current="true"]`).waitFor();
  assert.equal((await view(limited)).messages.filter((m) => m.role === 'user').length, 1);
  assert.equal((await view(limited)).messages.filter((m) => m.tool === 'run_shell').length, 1);
  result.checks.push('面板核对仅检查文件，原会话入口不发送消息或复用单次构建授权');
  result.evidence.singleApproval = { session: limited, failureReceipt: limitedFailure.id, state: pendingManual.status };
  result.checks.push('单次人工构建批准仅能运行原命令一次，编辑权限仍可完成修复');

  stage = '重启保留证据，撤权阻断旧流程';
  await client.closeWindow();
  await launch();
  assert.equal((await snapshot()).assistantId, owner);
  assert.equal((await followup()).cases.find((item) => item.id === pending.id)?.verificationId, verified.verificationId);
  await toBoard();
  await openAux('项目主动跟进');
  const latestGrant = aux('项目主动跟进').getByRole('switch', {name: '允许主动跟进 ' + client.workspace, exact:true});
  await latestGrant.waitFor();
  assert.equal(await latestGrant.isChecked(),true);
  await latestGrant.click();
  await eventually(async () => !(await latestGrant.isChecked()), '撤权状态未回显');
  await eventually(async () => !(await followup()).projects.includes(client.workspace), '撤权没有生效');
  await mode('Work Agent').click();
  writeFileSync(join(client.workspace, sourcePath), original);
  await build(work, revokedPrompt, 2);
  await eventually(async () => (await view(work)).session.status === 'idle', '撤权对照构建未结束');
  assert.ok((await followup()).cases.every((item) => item.workspace !== client.workspace));
  assert.equal(diagnosisCount(), 4);
  await toBoard();
  await openAux('项目主动跟进');
  await capture('05-followup-revoked.png');
  result.checks.push('重启保持已验证事实与授权，撤权后不再读取旧案件或重复派工');

  assert.deepEqual(result.pageErrors, []);
  assert.deepEqual(endpoint.errors, []);
  result.passed = true;
} catch (error) {
  result.failedAt = stage;
  result.error = String(error?.stack ?? error).slice(0, 3000);
  if (page && !page.isClosed()) await capture('failure.png').catch(() => {});
  process.exitCode = 1;
} finally {
  holdSource.resolve();
  await client.close().catch(() => {});
  await endpoint.close().catch(() => {});
  writeFileSync(join(out, 'result.json'), JSON.stringify(result, null, 2) + '\n');
  console.log(JSON.stringify(result));
}
