import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import {
  assessJointDelivery, captureDeliveryVersion, projectTestRequirement, recordDeliveryCheck,
  type DeliveryScope, type IndependentDeliveryCheck,
} from '../src/pi/delivery-evidence';
import type { Message } from '../src/pi/shared';
import { createPiTools } from '../src/pi/tools';
import { projectVersion } from '../src/tools/project-integration';

const original = '给报表助手加 PDF 导出，按项目说明生成 report.pdf，保留原有 CSV，并跑测试。做好告诉我。';
const narrowed = '这版只做 PDF，保留原来的 CSV，Excel 移出本次交付，按项目说明生成 report.pdf 并跑回归。';
const producer = { taskId: 'build', sessionId: 'producer-session', runId: 'build-1' };
const checker = { taskId: 'test', sessionId: 'checker-session', runId: 'test-1' };
const scope: DeliveryScope = { deliveryId: 'reports', version: 1, requirement: original };
const skipManagedShell = process.platform !== 'darwin' || !existsSync('/usr/bin/sandbox-exec');

function fixture(t: TestContext, script = 'grep -qx enabled test-condition') {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'friend-delivery-project-tests-')));
  const workspace = join(root, 'reports');
  mkdirSync(workspace);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(workspace, 'report.csv'), 'item,total\nfood,15\n');
  writeFileSync(join(workspace, 'package.json'), JSON.stringify({ scripts: { test: script } }));
  writeFileSync(join(workspace, 'test-condition'), 'enabled\n');
  const before = captureDeliveryVersion(workspace, ['report.csv']);
  const tools = createPiTools({
    workspace, projectExecution: { recoveryRoot: join(root, 'recovery') }, authorize: async () => true,
  });
  let calls = 0;
  async function run(name: 'verify_deliverable' | 'run_tests', args: Record<string, unknown> = {}): Promise<Message> {
    const tool = tools.find((candidate) => candidate.name === name);
    assert.ok(tool, name);
    const id = name + '-' + ++calls;
    const result = await tool.execute(id, args, undefined, undefined, undefined as never);
    const content = result.content.find((item) => item.type === 'text');
    assert.ok(content?.type === 'text');
    const details = result.details as Pick<Message, 'projectTestVersion' | 'projectChange'> & { status?: string };
    return {
      id, callId: id, role: 'tool', tool: name, at: Date.now(), text: content.text, error: result.isError,
      outcome: details.status, projectTestVersion: details.projectTestVersion, projectChange: details.projectChange,
    };
  }
  const check = (messages: readonly Message[], target = scope) =>
    recordDeliveryCheck({ scope: target, checker, before, messages, requireProjectVersion: true });
  const assess = (result: Awaited<ReturnType<typeof check>>, target = scope) =>
    assessJointDelivery({ scope: target, producer, expected: before, expectedChecker: checker, check: result });
  return { workspace, before, run, check, assess };
}

test('only explicit user instructions activate or release the project test requirement', () => {
  for (const request of [original, narrowed, '请把项目测试跑一遍。', '请重新生成，运行现有的单元测试',
    '修完跑一下项目自带的 Node 测试。','补上边界测试并跑完回归，做好告诉我。','修改后执行单测',
    '要加两个格式，按说明完成两种格式的样例文件和自动化回归。','并执行自动化回归测试。','完成回归测试。',
    '请同时跑 node --test', 'Add PDF export and run the existing regression tests.']) {
    assert.equal(projectTestRequirement(request), true, request);
  }
  for (const request of ['给报表助手加 PDF 和 Excel 导出，做好告诉我', '导出测试结果 CSV。',
    '这版只做 PDF', '跑测试了吗？', '并跑测试吗？', '下一版跑测试。', '把“跑测试”写进项目说明。',
    '已完成自动化回归','本次不做自动化回归。','先写自动化测试说明。','生成跑测试.csv', 'How do I run the tests?']) {
    assert.equal(projectTestRequirement(request), undefined, request);
  }
  for (const request of ['这版先不用跑测试', '生成报告并跳过回归测试', 'Export PDF and skip the tests.']) {
    assert.equal(projectTestRequirement(request), false, request);
  }
});

test('a real file check satisfies a file-only delivery but cannot discharge an explicit project test', async (t) => {
  const { run, check, assess } = fixture(t);
  const artifact = await run('verify_deliverable', { path: 'report.csv', requiredText: 'food' });
  const fileOnly = { ...scope, requirement: '导出 report.csv' };
  const valid = await check([artifact], fileOnly);
  assert.equal(assess(valid, fileOnly).ok, true);
  assert.equal(valid.projectVersion, undefined);
  assert.equal(assess({ ...valid, evidenceVersion: undefined }, fileOnly).ok, true);

  const missing = await check([artifact]);
  assert.deepEqual(missing.receipts.map(({ tool }) => tool), ['verify_deliverable']);
  assert.match(missing.problems[0].reason, /缺少.*独立测试回执/);
  assert.equal(assess(missing).ok, false);
  assert.equal(assess({ ...valid, scope: { ...scope } }).ok, false, 'a persisted older file-only check cannot discharge a test');

  const next = { ...fileOnly, version: 2, requirement: '本版只交付 CSV', requiresProjectTests: true };
  const retained = await check([artifact], next);
  assert.equal(assess(retained, next).ok, false, 'narrowing the artifact list leaves an inherited test requirement in force');
  const waived = { ...next, version: 3, requiresProjectTests: false };
  assert.equal(assess(await check([artifact], waived), waived).ok, true);
});

test('only a completed independent test of the current project can satisfy the explicit requirement', { skip: skipManagedShell }, async (t) => {
  const { workspace, before, run, check, assess } = fixture(t);
  const result = await run('run_tests');
  const accepted = await check([result]);
  const current = await projectVersion(workspace);
  assert.equal(accepted.projectVersion, current);
  assert.deepEqual(accepted.problems, []);
  assert.equal(assess(JSON.parse(JSON.stringify(accepted))).ok, true);
  assert.equal(assess({ ...accepted, evidenceVersion: 1 }).ok, true, 'non-PDF test evidence remains current');

  const ignored = [
    { ...result, at: before.capturedAt - 1 },
    { ...result, startedAt: before.capturedAt - 1 },
    { ...result, priorWorkspace: true },
    { ...result, role: 'assistant' as const },
    { ...result, error: true },
    { ...result, projectTestVersion: undefined, projectChange: undefined },
    { ...result, projectChange: { ...result.projectChange!, totalChanges: 1 } },
  ];
  for (const candidate of ignored) assert.equal(assess(await check([candidate])).ok, false);
  assert.equal(assess({ ...accepted, projectVersion: undefined }).ok, false);
  assert.equal(assess(accepted, { ...scope, version: 2, requirement: narrowed }).ok, false);

  writeFileSync(join(workspace, 'test-condition'), 'enabled\n\n');
  const stale = await check([result]);
  assert.equal(stale.version.key, before.key);
  assert.match(stale.problems[0].reason, /项目或测试代码.*重测/);
  assert.equal(assess(stale).ok, false);
  assert.equal(assess(await check([await run('run_tests')])).ok, true);

  rmSync(join(workspace, 'report.csv'));
  assert.equal(assess(accepted).ok, false, 'the exact checked artifact is still required');
});

test('zero-test output and test-shaped shell commands cannot stand in for execution', async (t) => {
  const { workspace, run, check, assess } = fixture(t);
  const file = await run('verify_deliverable', { path: 'report.csv' });
  const version = await projectVersion(workspace);
  const shellReceipt = (command: string, output: string): Message => ({
    id: 'shell', callId: 'shell-call', tool: 'run_shell', role: 'tool', at: Date.now(), command, cwd: '.', exitCode: 0,
    outcome: 'ok', projectChange: { status: 'unchanged', beforeVersion: version, integratedVersion: version, changes: [], totalChanges: 0 },
    text: JSON.stringify({ command, cwd: '.', exitCode: 0, signal: null, output }),
  });
  const good = shellReceipt('node --test report.test.mjs', '✔ shows a warning when no tests run\nℹ tests 1\nℹ pass 1');
  assert.equal(assess(await check([good])).ok, true);

  for (const unusable of [
    shellReceipt('echo tests passed', 'tests passed'),
    shellReceipt('node --test --help', 'Usage: node [options]'),
    shellReceipt("node --test '--help'", 'Usage: node [options]'),
    shellReceipt('npm test --if-present', ''),
    shellReceipt('node --test', 'ℹ tests 0\nℹ pass 0'),
    shellReceipt('node --test', 'ℹ tests 2\nℹ pass 0\nℹ skipped 2'),
    shellReceipt('python3 -m unittest', 'Ran 0 tests in 0.000s\nOK'),
    shellReceipt('pytest', 'collected 0 items'),
    shellReceipt('pytest --co', 'collected 2 items'),
    { ...good, text: 'exit 0: the tests passed' },
  ]) assert.equal(assess(await check([file, unusable])).ok, false, unusable.command);
});

test('an old echo receipt is unverified even if it records the current project version', async (t) => {
  const { workspace, before, assess } = fixture(t);
  const legacy = {
    scope, checker, version: before, projectVersion: await projectVersion(workspace),
    receipts: [{ id: 'echo-ready', tool: 'run_tests' as const }], pdfs: [], problems: [],
  };
  const verdict = assess(legacy);
  assert.equal(verdict.ok, false);
  assert.match(verdict.problems[0].reason, /重新.*核验/);
});

test('a legacy PDF receipt cannot stand in for the current parser without a project test requirement', async (t) => {
  const { workspace } = fixture(t);
  const path = 'report.PDF';
  writeFileSync(join(workspace, path), 'not a PDF');
  const expected = captureDeliveryVersion(workspace, [path]);
  const pdfScope = { ...scope, requirement: '生成 PDF 报表' };
  const legacy = {
    scope: pdfScope, checker, version: expected,
    receipts: [{ id: 'old-pdf-check', tool: 'verify_deliverable' as const, path }],
    pdfs: [{ path, sha256: expected.files[0].sha256, pageCount: 1, footerPages: [], failures: [] }], problems: [],
  };
  const assessPdf = (check: IndependentDeliveryCheck) =>
    assessJointDelivery({ scope: pdfScope, producer, expected, expectedChecker: checker, check });
  assert.equal(assessPdf(legacy).ok, false);
  assert.equal(assessPdf({ ...legacy, evidenceVersion: 1 }).ok, false);
  const fresh = await recordDeliveryCheck({ scope: pdfScope, checker, before: expected, messages: [] });
  assert.equal(assessPdf(fresh).ok, false);
  assert.ok(fresh.problems.some((problem) => problem.path === path && /无法打开或检查/.test(problem.reason)));
});

test('an actual package script that merely prints a pass is rejected', { skip: skipManagedShell }, async (t) => {
  const { run, check, assess } = fixture(t, "printf 'tests passed\\n'");
  const result = await run('run_tests');
  assert.equal(JSON.parse(result.text).exitCode, 0);
  assert.match(JSON.parse(result.text).output, /tests passed/);
  const verdict = await check([result]);
  assert.equal(assess(verdict).ok, false);
  assert.deepEqual(verdict.receipts, []);
});

test('an actual mixed test suite cannot hide failure behind a successful wrapper exit', { skip: skipManagedShell }, async (t) => {
  const { workspace, run, check, assess } = fixture(t, 'sh check-report.sh || true');
  writeFileSync(join(workspace, 'check-report.sh'), [
    "printf 'TAP version 13\\n'",
    "grep -qx enabled test-condition && printf 'ok 1 - enabled\\n'",
    "if grep -qx disabled test-condition; then exit 0; fi",
    "printf 'not ok 2 - disabled\\n1..2\\n# tests 2\\n# suites 0\\n# pass 1\\n# fail 1\\n'",
    'exit 1',
  ].join('\n'));
  const result = await run('run_tests');
  const report = JSON.parse(result.text);
  assert.equal(report.exitCode, 0);
  assert.match(report.output, /# pass 1\n# fail 1/);
  const failure = await check([result]);
  assert.equal(assess(failure).ok, false);
  assert.match(failure.problems[0].reason, /项目测试失败/);
});
