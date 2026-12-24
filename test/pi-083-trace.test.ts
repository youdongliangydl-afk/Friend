import assert from 'node:assert/strict';
import { appendFileSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { TrajectoryReader } from '../src/pi/trajectory';

function fixture(t: TestContext) {
  const base = realpathSync(mkdtempSync(join(process.cwd(), '.pi-trajectory-usage-')));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const file = join(base, 'log_test.jsonl');
  const source = {
    file,
    dataDir: base,
    workspace: base,
    piSessionId: 'test',
    running: [],
    internal: new Set<string>(),
    allowChild: () => false,
  };
  writeFileSync(file, JSON.stringify({ type: 'session', id: 'test', cwd: base }) + '\n');
  const reader = new TrajectoryReader();
  let last: string | null = null;
  let at = 100;
  function message(id: string, data: object) {
    appendFileSync(
      file,
      JSON.stringify({
        id,
        parentId: last,
        timestamp: new Date(at++).toISOString(),
        type: 'message',
        message: { timestamp: at, ...data },
      }) + '\n',
    );
    last = id;
  }
  return { message, trace: () => reader.read(source) };
}

test('assistant steps expose only validated input and cached token counts', (t) => {
  const { message, trace } = fixture(t);
  message('u', {
    role: 'user',
    content: 'go',
    usage: { input: 9, output: 9, cacheRead: 9, cacheWrite: 9 },
  });
  message('a1', {
    role: 'assistant',
    stopReason: 'toolUse',
    content: [{ type: 'toolCall', name: 'read', id: 'c1', arguments: { path: 'x.txt' } }],
    usage: { input: 10, output: 7, cacheRead: 5, cacheWrite: 20, total: 999, raw: 'PRIVATE_USAGE' },
  });
  message('r1', {
    role: 'toolResult',
    toolName: 'read',
    toolCallId: 'c1',
    isError: false,
    content: [],
    usage: { input: 1, output: 1, cacheRead: 1, cacheWrite: 1 },
  });
  message('s', {
    role: 'system',
    content: 'sys',
    usage: { input: 1, output: 1, cacheRead: 1, cacheWrite: 1 },
  });
  message('a2', {
    role: 'assistant',
    stopReason: 'stop',
    content: [{ type: 'text', text: 'done' }],
    usage: { input: 100, output: 1, cacheRead: 0, cacheWrite: 0 },
  });
  const rows = trace();
  const steps = rows.filter((r) => r.kind === 'assistant');
  assert.deepEqual(
    steps.map((r) => r.usage),
    [
      { inputTokens: 35, cachedTokens: 5 },
      { inputTokens: 100, cachedTokens: 0 },
    ],
  );
  assert.ok(rows.filter((r) => r.kind !== 'assistant').every((r) => !('usage' in r)));
  assert.deepEqual(Object.keys(steps[0].usage!), ['inputTokens', 'cachedTokens']);
  assert.doesNotMatch(JSON.stringify(rows), /PRIVATE|cacheWrite|cacheRead|"output"|"total"|"raw"/);
});

test('omits incomplete, forged or zero-input usage', (t) => {
  const { message, trace } = fixture(t);
  const base = { output: 1, cacheRead: 1, cacheWrite: 1 };
  const cases: unknown[] = [
    undefined,
    null,
    {},
    { input: 0, output: 5, cacheRead: 0, cacheWrite: 0 },
    { ...base, input: -1 },
    { ...base, input: 1.5 },
    { ...base, input: '1' },
    { ...base, input: 1, output: 'PRIVATE_OUTPUT' },
    { ...base, input: 1, cacheRead: Number.NaN },
    { ...base, input: 1, cacheWrite: Infinity },
    { output: 1, cacheRead: 1, cacheWrite: 1 },
    { input: Number.MAX_SAFE_INTEGER, output: 1, cacheRead: 0, cacheWrite: 1 },
  ];
  cases.forEach((usage, i) =>
    message('a' + i, {
      role: 'assistant',
      stopReason: 'stop',
      content: [{ type: 'text', text: 'x' }],
      ...(usage !== undefined && { usage }),
    }),
  );
  const steps = trace().filter((r) => r.kind === 'assistant');
  assert.equal(steps.length, cases.length);
  assert.ok(steps.every((r) => !('usage' in r)));
  assert.doesNotMatch(JSON.stringify(steps), /PRIVATE/);
});
