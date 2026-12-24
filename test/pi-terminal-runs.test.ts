import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Message, Pending } from '../src/pi/shared';
import { shellOutputTail, terminalRunViews } from '../src/pi/renderer/terminal-runs';
import { toolStatus } from '../src/pi/renderer/progress';

const shell = (patch: Partial<Message> = {}): Message => ({
  id: 'shell-1',
  role: 'tool',
  tool: 'run_shell',
  callId: 'call-1',
  text: '',
  at: 1_000,
  ...patch,
});

test('terminal run views expose command, elapsed time, status and completed output tail', () => {
  const running = shell({ running: true, command: 'sleep 60', cwd: 'sub', timeoutMs: 60000, startedAt: 1_000 });
  const [active] = terminalRunViews([running], [], 11_000);
  assert.equal(active.command, 'sleep 60');
  assert.equal(active.cwd, 'sub');
  assert.equal(active.status, '进行中');
  assert.equal(active.elapsedMs, 10_000);
  assert.equal(active.outputTail, undefined);

  const timeout = shell({
    id: 'shell-2',
    callId: 'call-2',
    text: JSON.stringify({ output: 'partial output', durationMs: 1000, termination: 'timeout' }),
    error: true,
    outcome: 'unknown',
    termination: 'timeout',
    durationMs: 1000,
    startedAt: 1000,
    at: 2000,
    command: 'sleep 5',
  });
  const [timedOut] = terminalRunViews([timeout], [], 0);
  assert.equal(timedOut.status, '超时');
  assert.equal(timedOut.elapsedMs, 1000);
  assert.equal(timedOut.outputTail, 'partial output');
  assert.equal(toolStatus(timeout), '超时');
});

test('terminal run views use pending detail as a command fallback and keep the tail bounded', () => {
  const pending: Pending[] = [
    { id: 'p', kind: 'approval', callId: 'call-1', title: '执行终端命令', detail: 'npm test' },
  ];
  const [view] = terminalRunViews([shell({ running: true, startedAt: 1000, at: 1000 })], pending, 1000);
  assert.equal(view.command, 'npm test');

  const completed = shell({
    startedAt: 1000,
    at: 3000,
    timeoutMs: 60000,
    command: 'echo done',
    text: JSON.stringify({ output: 'done' }),
  });
  const [finished] = terminalRunViews([completed], []);
  assert.equal(finished.elapsedMs, 2000);
  assert.equal(finished.outputTail, 'done');
  assert.equal(terminalRunViews([shell({ command: 'echo no-start' })], []).length, 0);

  const long = 'x'.repeat(5000) + 'END';
  const tail = shellOutputTail(JSON.stringify({ output: long }));
  assert.equal(tail?.length, 4001);
  assert.ok(tail?.startsWith('…') && tail.endsWith('END'));
  assert.equal(shellOutputTail('not json'), undefined);
});
