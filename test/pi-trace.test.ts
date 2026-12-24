import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { SessionMessageEntry } from '@earendil-works/pi-coding-agent';
import type { Message, Pending } from '../src/pi/shared';
import { displayMessage } from '../src/pi/engine-history';
import { toolStatus } from '../src/pi/renderer/progress';
import {
  activeTurn,
  traceActivity,
  traceOperations,
  traceOverview,
  traceTarget,
} from '../src/pi/renderer/trace-summary';

const tool = (id: string, name: string, patch: Partial<Message> = {}): Message => ({
  id,
  role: 'tool',
  text: '',
  at: 1,
  callId: id,
  tool: name,
  ...patch,
});

test('trace overview counts calls from receipts, including failed and repeated calls', () => {
  const records = [
    tool('a', 'web_search'),
    tool('b', 'fetch_url'),
    tool('c', 'web_search', { error: true }),
    tool('d', 'my_mcp_tool'),
  ];
  assert.equal(traceOperations(records), '搜索网页 2 次，读取网页 1 次，my_mcp_tool 1 次');
  assert.equal(traceActivity(records, []).failures, 1);
});

test('file overview counts distinct verified files and preserves uncertain operation counts', () => {
  assert.equal(
    traceOverview([
      tool('1', 'read', { file: 'notes.md' }),
      tool('2', 'read', { file: 'notes.md' }),
      tool('3', 'read', { file: 'report.md' }),
      tool('4', 'read', { file: 'missing.md', error: true }),
      tool('5', 'read', { file: 'notes.md', running: true }),
      tool('6', 'read'),
      tool('7', 'write', { file: 'report.md', applied: true }),
      tool('8', 'edit', { file: 'report.md', applied: true }),
      tool('9', 'edit', { file: 'notes.md', applied: false, error: true }),
    ]),
    '查看 2 个文件，读取文件失败 1 次，读取文件进行中 1 次，读取文件 1 次，已编辑 1 个文件，编辑文件失败 1 次',
  );
});

test('overview separates rejected, cancelled, repeated and mixed waiting counts by first appearance', () => {
  const records = [
    tool('a', 'read', { file: 'notes.md' }),
    tool('b', 'read', { file: 'notes.md' }),
    tool('c', 'read', { file: 'missing.md', error: true }),
    tool('d', 'read', { file: 'missing.md', error: true }),
    tool('e', 'read', { file: 'denied.md', error: true, outcome: 'rejected' }),
    tool('f', 'write', { file: 'notes.md', running: true }),
    tool('g', 'read', { running: true }),
    tool('h', 'read', { running: true }),
    tool('i', 'edit', { file: 'notes.md', error: true, outcome: 'cancelled' }),
    tool('j', 'edit', { file: 'notes.md', applied: false, error: true }),
    tool('k', 'write', { file: 'report.md', applied: true }),
    tool('l', 'write', { file: 'report.md', applied: true }),
    tool('m', 'write', { file: 'report.md', error: true }),
    tool('n', 'web_search', { error: true }),
    tool('o', 'web_search', { error: true, outcome: 'rejected' }),
  ];
  assert.equal(
    traceOverview(records),
    '查看 1 个文件，读取文件失败 2 次，读取文件已拒绝 1 次，写入文件进行中 1 次，读取文件进行中 2 次，编辑文件已取消 1 次，编辑文件失败 1 次，已编辑 1 个文件，写入文件失败 1 次，搜索网页失败 1 次，搜索网页已拒绝 1 次',
  );
});

test('overview keeps waiting approvals distinct from active and rejected calls', () => {
  const records = [
    tool('a', 'read', { file: 'notes.md', running: true }),
    tool('b', 'write', { file: 'notes.md', running: true }),
    tool('c', 'write', { file: 'notes.md', running: true }),
    tool('d', 'read', { file: 'notes.md', error: true, outcome: 'rejected' }),
  ];
  const pending: Pending[] = [
    { id: 'request', kind: 'approval', callId: 'b', title: '写入报告', detail: '', target: 'notes.md' },
  ];
  assert.equal(
    traceOverview(records, pending),
    '读取文件进行中 1 次，写入文件等待批准 1 次，写入文件进行中 1 次，读取文件已拒绝 1 次',
  );
});

test('approval wins over concurrent running call, rejection is distinct from failure', () => {
  const records = [
    tool('a', 'read', { running: true }),
    tool('b', 'write', { running: true }),
    tool('c', 'run_shell', { error: true, outcome: 'rejected' }),
  ];
  const pending: Pending[] = [
    { id: 'request', kind: 'approval', callId: 'b', title: '写入报告', detail: '', target: 'report.md' },
  ];
  const activity = traceActivity(records, pending);
  assert.equal(activity.active?.id, 'b');
  assert.equal(activity.waiting, '等待批准');
  assert.equal(activity.failures, 0);
  assert.equal(activity.stop?.id, 'c');
  assert.equal(traceActivity(records, []).active?.id, 'a');
});

test('targets reflect explicit tool receipt and approval fields only', () => {
  assert.equal(traceTarget(tool('a', 'read', { file: 'docs/note.md' })), 'docs/note.md');
  assert.equal(traceTarget(tool('b', 'web_search', { text: '{"query":"山毛榉","results":[]}' })), '山毛榉');
  assert.equal(
    traceTarget(tool('c', 'fetch_url', { sources: [{ title: '文档', url: 'https://example.com/page' }] })),
    'https://example.com/page',
  );
  assert.equal(traceTarget(tool('d', 'read', { text: 'Unstructured legacy output' })), undefined);
  assert.equal(
    traceTarget(tool('e', 'run_shell', { running: true }), {
      id: 'approval',
      kind: 'approval',
      title: '执行终端命令',
      risk: 'execute',
      detail: 'pwd',
      target: '/tmp/workspace',
    }),
    'pwd',
  );
});

test('turn cursor uses each component local scroll position', () => {
  assert.equal(activeTurn([], 200, false), -1);
  assert.equal(activeTurn([30, 290, 600], 180, false), 0);
  assert.equal(activeTurn([-700, 16, 500], 180, false), 1);
  assert.equal(activeTurn([-900, -200, 380], 180, true), 2);
});

test('failed read target paths flow from native results through history into trace targets', () => {
  const nativeResult = (
    id: string,
    toolName: string,
    details: Record<string, unknown>,
    isError = true,
    text = '工具调用失败',
  ) =>
    ({
      type: 'message',
      id,
      parentId: null,
      timestamp: 1,
      message: {
        role: 'toolResult',
        toolName,
        toolCallId: id,
        content: [{ type: 'text', text }],
        details,
        isError,
        timestamp: 1,
      },
    }) as unknown as SessionMessageEntry;

  const failedRead = displayMessage(
    nativeResult('native-failed-read', 'read', { status: 'error', targetPath: 'notes/missing.md' }),
  );
  assert.ok(failedRead);
  assert.equal(failedRead.tool, 'read');
  assert.equal(failedRead.error, true);
  assert.equal(failedRead.file, undefined);
  assert.equal(failedRead.targetPath, 'notes/missing.md');
  assert.equal(traceTarget(failedRead), 'notes/missing.md');

  const successfulRead = displayMessage(
    nativeResult(
      'native-success',
      'read',
      { status: 'ok', targetPath: 'notes/forged.md' },
      false,
      '读取完成',
    ),
  );
  assert.ok(successfulRead);
  assert.equal(successfulRead.targetPath, undefined);
  assert.equal(traceTarget(successfulRead), undefined);

  for (const toolName of ['write', 'edit', 'run_shell']) {
    const forged = displayMessage(
      nativeResult('native-' + toolName, toolName, { status: 'error', targetPath: 'notes/secret.md' }),
    );
    assert.ok(forged);
    assert.equal(forged.targetPath, undefined, toolName);
    assert.equal(traceTarget(forged), undefined, toolName);
  }

  for (const targetPath of ['/etc/passwd', '../outside.md', 'notes/bad\u0000name.md']) {
    const forged = displayMessage(nativeResult('native-bad-path', 'read', { status: 'error', targetPath }));
    assert.ok(forged);
    assert.equal(traceTarget(forged), undefined, targetPath);
  }

  const malformed = displayMessage(
    nativeResult('native-malformed', 'read', { status: 'error', targetPath: { path: 'notes/x.md' } }),
  );
  assert.ok(malformed);
  assert.equal(malformed.targetPath, undefined);
  assert.equal(traceTarget(malformed), undefined);
});

test('displayMessage carries run_shell receipt metadata but never attaches it to other tools', () => {
  const nativeResult = (toolName: string, details: Record<string, unknown>) =>
    ({
      type: 'message',
      id: 'native-shell',
      parentId: null,
      timestamp: 2_000,
      message: {
        role: 'toolResult',
        toolName,
        toolCallId: 'call-shell',
        content: [{ type: 'text', text: '{}' }],
        details,
        isError: false,
        timestamp: 2_000,
      },
    }) as unknown as SessionMessageEntry;
  const details = {
    status: 'unknown',
    command: 'sleep 5',
    cwd: 'sub',
    timeoutMs: 1000,
    startedAt: 1_000,
    durationMs: 1000,
    termination: 'timeout',
    exitCode: null,
    output: 'partial',
  };
  const shell = displayMessage(nativeResult('run_shell', details));
  assert.ok(shell);
  assert.equal(shell.command, 'sleep 5');
  assert.equal(shell.cwd, 'sub');
  assert.equal(shell.timeoutMs, 1000);
  assert.equal(shell.startedAt, 1000);
  assert.equal(shell.durationMs, 1000);
  assert.equal(shell.termination, 'timeout');
  assert.equal(shell.exitCode, null);
  assert.equal(toolStatus(shell), '超时');
  const read = displayMessage(nativeResult('read', details));
  assert.ok(read);
  assert.equal(read.command, undefined);
  assert.equal(read.termination, undefined);
});
