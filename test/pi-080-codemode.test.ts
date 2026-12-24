import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { withJsonHelpers } from '../src/pi/codemode';

type ReadArgs = { path: string; offset?: number; maxChars?: number; expectedHash?: string };
type Settled = {
  ok: boolean;
  value?: unknown;
  error?: string;
  type?: string;
  index?: number;
  hint?: string;
};

const sha = (value: string) => createHash('sha256').update(value).digest('hex');

function mockTools(
  files: Record<string, string>,
  options: {
    fail?: (path: string) => Error | undefined;
    ignoreExpectedHash?: boolean;
    hashAt?: (path: string, call: number) => string | undefined;
  } = {},
) {
  const state = { calls: [] as ReadArgs[] };
  const tools = {
    async read(args: ReadArgs) {
      state.calls.push({ ...args });
      const failure = options.fail?.(args.path);
      if (failure) throw failure;
      const full = files[args.path];
      if (full === undefined) throw new Error('permission denied: ' + args.path);
      const hash = options.hashAt?.(args.path, state.calls.length) ?? sha(full);
      if (args.expectedHash && !options.ignoreExpectedHash && args.expectedHash !== hash)
        throw new Error('文件已变化，请重新读取。');
      const offset = args.offset ?? 0;
      const maxChars = args.maxChars ?? 40000;
      const content = full.slice(offset, offset + maxChars);
      const end = offset + content.length;
      return JSON.stringify({
        path: args.path,
        sha256: hash,
        size: Buffer.byteLength(full),
        offset,
        content,
        ...(end < full.length ? { nextOffset: end, truncated: true } : {}),
      });
    },
    list: async () => JSON.stringify({ entries: [] }),
    grep: async () => JSON.stringify({ matches: [] }),
  };
  return { tools, state };
}

async function run<T>(code: string, tools: unknown): Promise<T> {
  const program = withJsonHelpers(code);
  const evaluate = new Function('tools', 'return (async () => {\n' + program + '\n})();') as unknown as (
    value: unknown,
  ) => Promise<T>;
  return await evaluate(tools);
}

async function rejected(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  assert.fail('expected rejection');
}

test('invalid JSON diagnostics report type and input index without leaking content', async () => {
  const secret = 'SECRET-JSON-BODY-19531';
  const bad = '{"secret":"' + secret + '", broken';
  const { tools } = mockTools({ 'a.json': '{"ok":1}', 'bad.json': bad });

  const single = await rejected(run("return await readJson('bad.json');", tools));
  assert.ok(single instanceof SyntaxError);
  assert.match(single.message, /readJson: invalid JSON/);
  assert.match(single.message, /type=invalid_json/);
  assert.match(single.message, /index=0/);
  assert.match(single.message, /JSON 格式无效/);
  assert.ok(!single.message.includes(secret));
  assert.ok(!single.message.includes('broken'));

  const batch = await rejected(run("return await readJsonBatch(['a.json','bad.json']);", tools));
  assert.ok(batch instanceof SyntaxError);
  assert.match(batch.message, /readJsonBatch: invalid JSON/);
  assert.match(batch.message, /type=invalid_json/);
  assert.match(batch.message, /index=1/);
  assert.ok(!batch.message.includes(secret));
  assert.ok(!batch.message.includes('broken'));
});

test('read failures carry safe hints and redact absolute paths', async () => {
  const { tools } = mockTools(
    { 'ok.txt': 'fine', 'ok.json': '{"ok":1}' },
    {
      fail: (path) =>
        path === 'denied.txt' || path === 'denied.json'
          ? new Error('SECRET-DENIED permission denied: /private/workspace/denied')
          : undefined,
    },
  );
  const cases: [string, RegExp, number][] = [
    ["return await readText('denied.txt');", /readText: failed to read "denied\.txt"/, 0],
    [
      "return await readTextBatch(['ok.txt','denied.txt']);",
      /readTextBatch: failed to read "denied\.txt"/,
      1,
    ],
    ["return await readJson('denied.json');", /readJson: failed to read "denied\.json"/, 0],
    [
      "return await readJsonBatch(['ok.json','denied.json']);",
      /readJsonBatch: failed to read "denied\.json"/,
      1,
    ],
  ];
  for (const [code, prefix, index] of cases) {
    const error = await rejected(run(code, tools));
    assert.ok(error instanceof Error);
    assert.match(error.message, prefix);
    assert.match(error.message, /type=read_failed/);
    assert.ok(error.message.includes('index=' + index));
    assert.match(error.message, /hint=不可读取该输入/);
    assert.ok(!error.message.includes('SECRET-DENIED'));
    assert.ok(!error.message.includes('/private/workspace/denied'));
  }

  const absolute = await rejected(run("return await readJson('/etc/private/secret.json');", tools));
  assert.ok(absolute instanceof Error);
  assert.match(absolute.message, /<path>/);
  assert.ok(!absolute.message.includes('/etc/private'));
});

test('version changes report diagnostics while readJson keeps its stable message', async () => {
  const raw = 'H'.repeat(80_000);
  const wrong = '0'.repeat(64);
  {
    const { tools } = mockTools({ 'h.txt': raw });
    const error = await rejected(run(`return await readText('h.txt', '${wrong}');`, tools));
    assert.ok(error instanceof Error);
    assert.match(error.message, /type=version_changed/);
    assert.match(error.message, /index=0/);
    assert.match(error.message, /文件已变化/);
  }
  {
    const { tools } = mockTools({ 'a.txt': 'A', 'b.txt': 'B' });
    const error = await rejected(
      run(`return await readTextBatch(['a.txt','b.txt'], ['${sha('A')}','${wrong}']);`, tools),
    );
    assert.ok(error instanceof Error);
    assert.match(error.message, /readTextBatch: failed to read "b\.txt"/);
    assert.match(error.message, /type=version_changed/);
    assert.match(error.message, /index=1/);
  }
  {
    const data = JSON.stringify({
      items: Array.from({ length: 3000 }, (_, i) => ({ i, pad: 'abcdefghijklmnopqrst' })),
    });
    assert.ok(data.length > 60_000);
    const { tools } = mockTools(
      { 'a.json': data },
      { ignoreExpectedHash: true, hashAt: (_path, call) => (call === 1 ? sha(data) : sha('other')) },
    );
    const error = await rejected(run("return await readJson('a.json');", tools));
    assert.ok(error instanceof Error);
    assert.equal(error.message, 'readJson: incomplete or changed file');
    assert.equal((error as { type?: string }).type, 'version_changed');
    assert.equal((error as { index?: number }).index, 0);
  }
});

test('settled batch failures expose indexed diagnostics without changing stable errors or leaking', async () => {
  const secret = 'SECRET-SETTLED-BODY-7742';
  const { tools } = mockTools(
    { 'ok.json': '{"value":1}', 'bad.json': '{"secret":"' + secret + '", broken' },
    {
      fail: (path) =>
        path === 'denied.json'
          ? new Error('SECRET-DENIED permission denied: /private/denied.json')
          : undefined,
    },
  );
  const result = await run<Settled[]>(
    "return await readJsonBatchSettled(['ok.json','bad.json','denied.json','bad.json']);",
    tools,
  );
  assert.deepEqual(
    [...result],
    [
      { ok: true, value: { value: 1 } },
      { ok: false, error: 'JSON 格式无效' },
      { ok: false, error: '不可读取或版本已变化' },
      { ok: false, error: 'JSON 格式无效' },
    ],
  );
  assert.equal(result[1].type, 'invalid_json');
  assert.equal(result[1].index, 1);
  assert.equal(result[1].hint, 'JSON 格式无效');
  assert.equal(result[2].type, 'read_failed');
  assert.equal(result[2].index, 2);
  assert.equal(result[2].hint, '不可读取该输入');
  assert.equal(result[3].type, 'invalid_json');
  assert.equal(result[3].index, 3);

  const serialized = JSON.stringify(result);
  for (const leaked of [secret, 'SECRET-DENIED', '/private/denied', 'broken', 'permission denied'])
    assert.ok(!serialized.includes(leaked), 'settled diagnostics must not echo details: ' + leaked);
  const parsed = JSON.parse(serialized) as Settled[];
  assert.equal(parsed[1].type, 'invalid_json');
  assert.equal(parsed[1].index, 1);
  assert.equal(parsed[1].hint, 'JSON 格式无效');
  assert.equal(parsed[2].type, 'read_failed');
  assert.equal(parsed[2].index, 2);
  assert.equal(parsed[2].hint, '不可读取该输入');

  const changed = mockTools({ 'c.txt': 'C', 'd.txt': 'D' });
  const rows = await run<Settled[]>(
    `return await readTextBatchSettled(['c.txt','d.txt'], ['${sha('C')}','${'0'.repeat(64)}']);`,
    changed.tools,
  );
  assert.deepEqual(
    [...rows],
    [
      { ok: true, value: 'C' },
      { ok: false, error: '不可读取或版本已变化' },
    ],
  );
  assert.equal(rows[1].type, 'version_changed');
  assert.equal(rows[1].index, 1);
  assert.equal(rows[1].hint, '不可读取或版本已变化');
  const rowJson = JSON.stringify(rows);
  assert.ok(!rowJson.includes('文件已变化'));
  assert.ok(!rowJson.includes('incomplete or changed'));
});

test('malformed read responses, incomplete pages and invalid batch inputs keep typed diagnostics', async () => {
  const malformed = { read: async () => 'not json' };
  const bad = await rejected(run("return await readText('x.txt');", malformed));
  assert.ok(bad instanceof Error);
  assert.match(bad.message, /readText: invalid tools\.read response/);
  assert.match(bad.message, /type=invalid_response/);
  assert.match(bad.message, /index=0/);
  assert.match(bad.message, /读取响应无效/);

  const truncated = {
    read: async (args: ReadArgs) =>
      JSON.stringify({
        path: args.path,
        sha256: 'a'.repeat(64),
        size: 2,
        offset: 0,
        content: 'ab',
        truncated: true,
      }),
  };
  const missing = await rejected(run("return await readJsonBatch(['x.json']);", truncated));
  assert.ok(missing instanceof Error);
  assert.match(missing.message, /readJsonBatch: failed to read "x\.json": readJson: missing page/);
  assert.match(missing.message, /type=missing_page/);
  assert.match(missing.message, /index=0/);
  assert.match(missing.message, /分页不完整/);

  const empty = mockTools({});
  const invalid = await rejected(run("return await readTextBatch(['a.txt', 42]);", empty.tools));
  assert.ok(invalid instanceof Error);
  assert.match(invalid.message, /each path must be a non-empty string/);
  assert.match(invalid.message, /type=invalid_input/);
  assert.match(invalid.message, /index=1/);
  assert.match(invalid.message, /输入路径必须是非空字符串/);
});
