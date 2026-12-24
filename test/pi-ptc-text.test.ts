import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { withJsonHelpers } from '../src/pi/codemode';

type ReadArgs = { path: string; offset?: number; maxChars?: number; expectedHash?: string };
type SettledResult<T> = { ok: boolean; value?: T; error?: string };

interface MockOptions {
  delayMs?: number;
  ignoreExpectedHash?: boolean;
  fail?: (path: string) => Error | undefined;
  hashAt?: (path: string, call: number) => string | undefined;
  synthetic?: Record<string, { length: number; hash: string }>;
}

const sha = (value: string) => createHash('sha256').update(value).digest('hex');

function mockTools(files: Record<string, string>, options: MockOptions = {}) {
  const state = { calls: [] as ReadArgs[], active: 0, peak: 0 };
  const tools = {
    async read(args: ReadArgs) {
      state.calls.push({ ...args });
      const call = state.calls.length;
      state.active++;
      state.peak = Math.max(state.peak, state.active);
      try {
        const failure = options.fail?.(args.path);
        if (failure) throw failure;
        if (options.delayMs) await new Promise((resolve) => setTimeout(resolve, options.delayMs));
        const synthetic = options.synthetic?.[args.path];
        const full = synthetic ? undefined : files[args.path];
        if (synthetic === undefined && full === undefined) throw new Error('permission denied: ' + args.path);
        const hash = options.hashAt?.(args.path, call) ?? synthetic?.hash ?? sha(full!);
        if (args.expectedHash && !options.ignoreExpectedHash && args.expectedHash !== hash)
          throw new Error('文件已变化，请重新读取。');
        const offset = args.offset ?? 0;
        const maxChars = args.maxChars ?? 40000;
        let content: string;
        let size: number;
        let total: number;
        if (synthetic) {
          total = synthetic.length;
          if (offset > total) throw new Error('读取位置超出文件长度。');
          content = 'x'.repeat(Math.min(maxChars, total - offset));
          size = total;
        } else {
          total = full!.length;
          content = full!.slice(offset, offset + maxChars);
          size = Buffer.byteLength(full!);
        }
        const end = offset + content.length;
        const result = {
          path: args.path,
          sha256: hash,
          size,
          offset,
          content,
          ...(end < total ? { nextOffset: end, truncated: true } : {}),
        };
        return JSON.stringify(result);
      } finally {
        state.active--;
      }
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

test('readText pages large files without truncation and returns raw text rather than parsing JSON', async () => {
  const raw = '第一页-'.repeat(32000) + '{"not":"parsed"}';
  assert.ok(raw.length > 120000);
  const { tools, state } = mockTools({ 'large.txt': raw, 'small.json': '{"a":1}' });
  const text = await run<string>("return await readText('large.txt');", tools);
  assert.equal(typeof text, 'string');
  assert.equal(text, raw);
  assert.deepEqual(
    state.calls.map((call) => [call.path, call.offset, call.maxChars]),
    [
      ['large.txt', 0, 60000],
      ['large.txt', 60000, 60000],
      ['large.txt', 120000, 60000],
    ],
  );
  assert.equal(state.calls[0].expectedHash, undefined);
  for (const call of state.calls.slice(1)) assert.equal(call.expectedHash, sha(raw));
  assert.equal(await run<string>("return await readText('small.json');", tools), '{"a":1}');
});

test('readTextBatch preserves input order, merges duplicate concurrent reads and pages each unique file once', async () => {
  const big = 'B'.repeat(130_000);
  const small = 'A'.repeat(70_000);
  const { tools, state } = mockTools({ 'b.txt': big, 'a.txt': small });
  const result = await run<string[]>("return await readTextBatch(['b.txt','a.txt','b.txt','a.txt']);", tools);
  assert.deepEqual(result, [big, small, big, small]);
  assert.equal(state.calls.length, 5);
  assert.equal(state.calls.filter((call) => call.path === 'b.txt').length, 3);
  assert.equal(state.calls.filter((call) => call.path === 'a.txt').length, 2);
  assert.deepEqual(
    state.calls.filter((call) => call.path === 'b.txt').map((call) => call.offset),
    [0, 60000, 120000],
  );
  assert.deepEqual(
    state.calls.filter((call) => call.path === 'a.txt').map((call) => call.offset),
    [0, 60000],
  );
});

test('readTextBatch caps concurrent tools.read calls at four', async () => {
  const files: Record<string, string> = {};
  for (let i = 0; i < 8; i++) files[`f${i}.txt`] = `file-${i}`;
  const { tools, state } = mockTools(files, { delayMs: 15 });
  const paths = Object.keys(files);
  const result = await run<string[]>('return await readTextBatch(' + JSON.stringify(paths) + ');', tools);
  assert.deepEqual(
    result,
    paths.map((path) => files[path]),
  );
  assert.equal(state.peak, 4);
  assert.equal(state.calls.length, 8);
});

test('concurrent readText calls for the same path share one paged read', async () => {
  const raw = 'Z'.repeat(130_000);
  const { tools, state } = mockTools({ 'z.txt': raw }, { delayMs: 5 });
  const values = await run<string[]>(
    "return await Promise.all([readText('z.txt'), readText('z.txt'), readText('z.txt')]);",
    tools,
  );
  assert.deepEqual(values, [raw, raw, raw]);
  assert.equal(state.calls.length, 3);
  assert.deepEqual(
    state.calls.map((call) => call.offset),
    [0, 60000, 120000],
  );
});

test('individual concurrent readText calls also respect the four-read cap', async () => {
  const files: Record<string, string> = {};
  for (let i = 0; i < 8; i++) files[`g${i}.txt`] = `raw-${i}`;
  const { tools, state } = mockTools(files, { delayMs: 15 });
  const paths = Object.keys(files);
  const values = await run<string[]>(
    'return await Promise.all(' + JSON.stringify(paths) + '.map(path => readText(path)));',
    tools,
  );
  assert.deepEqual(
    values,
    paths.map((path) => files[path]),
  );
  assert.equal(state.peak, 4);
  assert.equal(state.calls.length, 8);
});

test('expectedHash mismatches, mid-read hash changes and malformed pages fail explicitly', async () => {
  const raw = 'H'.repeat(80_000);
  const hash = sha(raw);
  const wrong = '0'.repeat(64);
  {
    const { tools, state } = mockTools({ 'h.txt': raw });
    await assert.rejects(run(`return await readText('h.txt', '${wrong}');`, tools), /文件已变化/);
    assert.equal(state.calls.length, 1);
    assert.equal(state.calls[0].expectedHash, wrong);
  }
  {
    const { tools, state } = mockTools({ 'h.txt': raw }, { ignoreExpectedHash: true });
    await assert.rejects(
      run(`return await readText('h.txt', '${wrong}');`, tools),
      /readText: incomplete or changed file/,
    );
    assert.equal(state.calls.length, 1);
  }
  {
    const { tools } = mockTools({ 'h.txt': raw });
    assert.equal(await run<string>(`return await readText('h.txt', {expectedHash:'${hash}'});`, tools), raw);
  }
  {
    const { tools, state } = mockTools(
      { 'h.txt': raw },
      {
        ignoreExpectedHash: true,
        hashAt: (_path, call) => (call === 1 ? hash : sha('C'.repeat(80_000))),
      },
    );
    await assert.rejects(run("return await readText('h.txt');", tools), /incomplete or changed file/);
    assert.deepEqual(
      state.calls.map((call) => call.offset),
      [0, 60000],
    );
    assert.equal(state.calls[1].expectedHash, hash);
  }
  {
    const { tools } = mockTools({ 'h.txt': raw });
    await assert.rejects(
      run(`return await readText('h.txt', ['${hash}']);`, tools),
      /readText: expectedHash must be 64 lowercase hex characters/,
    );
  }
  {
    // A concurrent caller with a different expectedHash must not poison the successful read.
    const { tools, state } = mockTools({ 'h.txt': raw }, { ignoreExpectedHash: true });
    const settled = await run<{ status: string; value?: string }[]>(
      `return await Promise.allSettled([readText('h.txt','${wrong}'), readText('h.txt','${hash}')]);`,
      tools,
    );
    assert.equal(settled[0].status, 'rejected');
    assert.equal(settled[1].status, 'fulfilled');
    assert.equal(settled[1].value, raw);
    assert.equal(state.calls.length, 3);
  }
  {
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
    await assert.rejects(run("return await readText('x.txt');", truncated), /missing page/);
    await assert.rejects(
      run("return await readTextBatch(['x.txt']);", truncated),
      /readTextBatch: failed to read "x\.txt": readText: missing page/,
    );
    const inconsistent = {
      read: async (args: ReadArgs) =>
        JSON.stringify({
          path: args.path,
          sha256: 'a'.repeat(64),
          size: 2,
          offset: 0,
          content: 'ab',
          nextOffset: 2,
        }),
    };
    await assert.rejects(run("return await readText('x.txt');", inconsistent), /missing page/);
    const malformed = { read: async () => 'not json' };
    await assert.rejects(run("return await readText('x.txt');", malformed), /invalid tools.read response/);
  }
});

test('permission failures reject with path context and a failing batch stops scheduling further reads', async () => {
  {
    const { tools, state } = mockTools(
      {},
      { fail: (path) => (path === '../secret.txt' ? new Error('请使用工作区内的相对路径。') : undefined) },
    );
    await assert.rejects(run("return await readText('../secret.txt');", tools), (error: unknown) => {
      if (!(error instanceof Error)) return false;
      assert.match(error.message, /readText: failed to read/);
      assert.match(error.message, /\.\.\/secret\.txt/);
      assert.match(error.message, /请使用工作区内的相对路径/);
      return true;
    });
    assert.equal(state.calls.length, 1);
  }
  {
    // p0 is missing from the workspace, so the mock rejects it like a denied read.
    const files: Record<string, string> = {};
    for (let i = 1; i < 8; i++) files[`p${i}`] = `value-${i}`;
    const { tools, state } = mockTools(files);
    const paths = Array.from({ length: 8 }, (_, i) => `p${i}`);
    await assert.rejects(
      run('return await readTextBatch(' + JSON.stringify(paths) + ');', tools),
      (error: unknown) => {
        if (!(error instanceof Error)) return false;
        assert.match(error.message, /readTextBatch: failed to read "p0"/);
        assert.match(error.message, /permission denied: p0/);
        return true;
      },
    );
    assert.deepEqual(
      state.calls.map((call) => call.path),
      ['p0', 'p1', 'p2', 'p3'],
    );
  }
});

test('path, page and batch character limits reject explicitly', async () => {
  const many = mockTools({});
  const paths65 = Array.from({ length: 65 }, (_, i) => `f${i}.txt`);
  await assert.rejects(
    run('return await readTextBatch(' + JSON.stringify(paths65) + ');', many.tools),
    /expected up to 64 paths/,
  );
  assert.equal(many.state.calls.length, 0);
  await assert.rejects(run("return await readTextBatch('a.txt');", many.tools), /expected up to 64 paths/);
  await assert.rejects(
    run("return await readTextBatch(['a.txt', 42]);", many.tools),
    /each path must be a non-empty string/,
  );
  assert.equal(many.state.calls.length, 0);

  const files64: Record<string, string> = {};
  for (let i = 0; i < 64; i++) files64[`f${i}.txt`] = `x${i}`;
  const allowed = mockTools(files64);
  const result = await run<string[]>(
    'return await readTextBatch(' + JSON.stringify(Object.keys(files64)) + ');',
    allowed.tools,
  );
  assert.equal(result.length, 64);
  assert.equal(result[63], files64['f63.txt']);
  assert.equal(allowed.state.calls.length, 64);

  const pages = mockTools({}, { synthetic: { 'huge.txt': { length: 65 * 60000, hash: 'd'.repeat(64) } } });
  await assert.rejects(run("return await readText('huge.txt');", pages.tools), /input too large/);
  assert.equal(pages.state.calls.length, 64);

  const batchTotal = mockTools(
    {},
    {
      synthetic: {
        's1.txt': { length: 47 * 60000, hash: 'a'.repeat(64) },
        's2.txt': { length: 47 * 60000, hash: 'b'.repeat(64) },
        's3.txt': { length: 47 * 60000, hash: 'c'.repeat(64) },
      },
    },
  );
  await assert.rejects(
    run("return await readTextBatch(['s1.txt','s2.txt','s3.txt']);", batchTotal.tools),
    /total content exceeds 8 Mi characters/,
  );
  await new Promise<void>((resolve) => setImmediate(resolve));
});

test('readJson and readJsonBatch keep parsing, paging, dedupe and error semantics', async () => {
  const dataA = JSON.stringify({
    items: Array.from({ length: 3000 }, (_, i) => ({ i, pad: 'abcdefghijklmnopqrst' })),
  });
  const dataB = JSON.stringify(
    Array.from({ length: 3000 }, (_, i) => ({ id: `b-${i}`, pad: 'abcdefghijklmnopqrst' })),
  );
  assert.ok(dataA.length > 60000 && dataB.length > 60000);
  {
    const { tools } = mockTools({ 'a.json': dataA });
    assert.deepEqual(await run<unknown>("return await readJson('a.json');", tools), JSON.parse(dataA));
  }
  {
    const { tools, state } = mockTools({ 'a.json': dataA, 'b.json': dataB });
    const values = await run<unknown[]>("return await readJsonBatch(['b.json','a.json','b.json']);", tools);
    assert.deepEqual(values, [JSON.parse(dataB), JSON.parse(dataA), JSON.parse(dataB)]);
    assert.notEqual(values[0], values[2], 'duplicate JSON entries stay independent values');
    const pages = (value: string) => Math.ceil(value.length / 60000);
    assert.equal(state.calls.length, pages(dataA) + pages(dataB));
    assert.equal(state.calls.filter((call) => call.path === 'b.json').length, pages(dataB));
  }
  {
    const { tools } = mockTools(
      { 'a.json': dataA },
      { ignoreExpectedHash: true, hashAt: (_path, call) => (call === 1 ? sha(dataA) : sha('other')) },
    );
    await assert.rejects(run("return await readJson('a.json');", tools), (error: unknown) => {
      if (!(error instanceof Error)) return false;
      assert.equal(error.message, 'readJson: incomplete or changed file');
      return true;
    });
  }
  {
    const { tools, state } = mockTools({});
    const paths65 = Array.from({ length: 65 }, (_, i) => `f${i}.txt`);
    await assert.rejects(
      run('return await readJsonBatch(' + JSON.stringify(paths65) + ');', tools),
      /readJsonBatch: expected up to 64 paths/,
    );
    assert.equal(state.calls.length, 0);
  }
  {
    const { tools } = mockTools({});
    await assert.rejects(
      run("return await readJsonBatch(['missing.json']);", tools),
      /permission denied: missing\.json/,
    );
  }
});

test('helpers are injected only when referenced, never override user functions and add no host APIs', async () => {
  const plain = 'return await tools.read({path: "a.txt"});';
  assert.equal(withJsonHelpers(plain), plain);
  const custom = 'async function readText(path){return "custom:"+path}\nreturn await readText("a.txt");';
  assert.equal(withJsonHelpers(custom), custom);
  const mixed =
    'async function readJson(path){return "custom:"+path}\nreturn [await readJson("a.txt"), await readText("a.txt")];';
  const generated = withJsonHelpers(mixed);
  assert.equal(generated.match(/async function readJson\b/g)?.length, 1);
  assert.ok(generated.includes('async function readText('));
  assert.ok(!generated.includes('async function readJsonBatch'));
  assert.ok(!generated.includes('async function readTextBatch'));

  const batchOnly = withJsonHelpers("return await readTextBatch(['a.txt']);");
  assert.ok(batchOnly.includes('async function readTextBatch('));
  assert.ok(!batchOnly.includes('async function readText('));

  const callback = withJsonHelpers("return await Promise.all(['a.txt'].map(readText));");
  assert.ok(callback.includes('async function readText('));

  const { tools } = mockTools({ 'a.txt': 'raw' });
  assert.deepEqual(await run<[string, string]>(mixed, tools), ['custom:a.txt', 'raw']);
  assert.deepEqual(await run<string[]>("return await Promise.all(['a.txt'].map(readText));", tools), ['raw']);

  const all = withJsonHelpers(
    "return [await readText('a'), await readTextBatch(['a']), await readJson('a'), await readJsonBatch(['a'])];",
  );
  assert.doesNotMatch(
    all,
    /\b(?:process|require|fetch|import|run_shell|edit|write|read_image|spawn_agent|models|setTimeout)\b/,
  );
});

test('readTextBatchSettled returns ordered per-file outcomes and isolates unreadable or changed files', async () => {
  const big = 'B'.repeat(130_000);
  const small = 'S'.repeat(70_000);
  const good = 'G'.repeat(10);
  {
    const { tools, state } = mockTools(
      { 'big.txt': big, 'small.txt': small, 'good.txt': good },
      {
        fail: (path) =>
          path === 'denied.txt' ? new Error('SECRET-DENIED permission denied: denied.txt') : undefined,
      },
    );
    const paths = ['big.txt', 'denied.txt', 'missing.txt', 'small.txt', 'big.txt', 'good.txt'];
    const expectedHashes = [sha(big), null, null, '0'.repeat(64), sha(big), sha(good)];
    const result = await run<SettledResult<string>[]>(
      `return await readTextBatchSettled(${JSON.stringify(paths)}, ${JSON.stringify(expectedHashes)});`,
      tools,
    );
    assert.deepEqual(result, [
      { ok: true, value: big },
      { ok: false, error: '不可读取或版本已变化' },
      { ok: false, error: '不可读取或版本已变化' },
      { ok: false, error: '不可读取或版本已变化' },
      { ok: true, value: big },
      { ok: true, value: good },
    ]);
    const serialized = JSON.stringify(result);
    for (const leaked of ['SECRET', 'permission denied', '文件已变化', 'incomplete or changed'])
      assert.ok(!serialized.includes(leaked), 'settled errors must not echo details: ' + leaked);
    assert.equal(state.calls.filter((call) => call.path === 'big.txt').length, 3);
    assert.deepEqual(
      state.calls.filter((call) => call.path === 'big.txt').map((call) => call.offset),
      [0, 60000, 120000],
    );
    assert.equal(state.calls.filter((call) => call.path === 'small.txt').length, 1);
    assert.equal(state.calls.filter((call) => call.path === 'good.txt').length, 1);
  }
  {
    const raw = 'C'.repeat(130_000);
    const { tools } = mockTools(
      { 'change.txt': raw, 'fine.txt': 'fine' },
      {
        ignoreExpectedHash: true,
        hashAt: (path, call) =>
          path === 'change.txt' ? (call === 1 ? sha(raw) : sha('changed')) : undefined,
      },
    );
    const result = await run<SettledResult<string>[]>(
      "return await readTextBatchSettled(['change.txt','fine.txt']);",
      tools,
    );
    assert.deepEqual(result, [
      { ok: false, error: '不可读取或版本已变化' },
      { ok: true, value: 'fine' },
    ]);
  }
  {
    const files: Record<string, string> = {};
    for (let i = 0; i < 8; i++) files[`c${i}.txt`] = `settled-${i}`;
    const { tools, state } = mockTools(files, { delayMs: 15 });
    const paths = Object.keys(files);
    const result = await run<SettledResult<string>[]>(
      `return await readTextBatchSettled(${JSON.stringify(paths)});`,
      tools,
    );
    assert.deepEqual(
      result,
      paths.map((path) => ({ ok: true, value: files[path] })),
    );
    assert.equal(state.peak, 4);
    assert.equal(state.calls.length, 8);
  }
  {
    const { tools } = mockTools({ 'ok.txt': 'ok' });
    await assert.rejects(
      run("return await readTextBatch(['missing.txt']);", tools),
      /readTextBatch: failed to read/,
    );
    assert.deepEqual(
      await run<SettledResult<string>[]>("return await readTextBatchSettled(['missing.txt']);", tools),
      [{ ok: false, error: '不可读取或版本已变化' }],
    );
  }
});

test('readJsonBatchSettled isolates invalid JSON and unreadable files and returns independent ordered values', async () => {
  const dataA = JSON.stringify({
    items: Array.from({ length: 3000 }, (_, i) => ({ i, pad: 'abcdefghijklmnopqrst' })),
  });
  const dataB = JSON.stringify(
    Array.from({ length: 3000 }, (_, i) => ({ id: `b-${i}`, pad: 'abcdefghijklmnopqrst' })),
  );
  const bad = '{"secret":"SECRET-MARKER", broken';
  const pages = (value: string) => Math.ceil(value.length / 60000);
  assert.ok(dataA.length > 60000 && dataB.length > 60000);
  const { tools, state } = mockTools(
    { 'a.json': dataA, 'b.json': dataB, 'bad.json': bad, 'c.json': '{"x":1}' },
    {
      fail: (path) =>
        path === 'denied.json' ? new Error('SECRET-READ permission denied: denied.json') : undefined,
    },
  );
  const paths = ['b.json', 'bad.json', 'missing.json', 'a.json', 'b.json', 'denied.json', 'c.json'];
  const expectedHashes = [sha(dataB), null, null, sha(dataA), sha(dataB), null, '0'.repeat(64)];
  const result = await run<SettledResult<unknown>[]>(
    `return await readJsonBatchSettled(${JSON.stringify(paths)}, ${JSON.stringify(expectedHashes)});`,
    tools,
  );
  assert.deepEqual(result[0], { ok: true, value: JSON.parse(dataB) });
  assert.deepEqual(result[1], { ok: false, error: 'JSON 格式无效' });
  assert.deepEqual(result[2], { ok: false, error: '不可读取或版本已变化' });
  assert.deepEqual(result[3], { ok: true, value: JSON.parse(dataA) });
  assert.deepEqual(result[4], { ok: true, value: JSON.parse(dataB) });
  assert.deepEqual(result[5], { ok: false, error: '不可读取或版本已变化' });
  assert.deepEqual(result[6], { ok: false, error: '不可读取或版本已变化' });
  assert.notEqual(result[0].value, result[4].value, 'duplicate JSON entries stay independent values');
  const serialized = JSON.stringify(result);
  for (const leaked of ['SECRET', 'permission denied', '文件已变化', 'broken'])
    assert.ok(!serialized.includes(leaked), 'settled JSON errors must not echo details: ' + leaked);
  assert.equal(state.calls.filter((call) => call.path === 'b.json').length, pages(dataB));
  assert.equal(state.calls.filter((call) => call.path === 'a.json').length, pages(dataA));
  assert.equal(state.calls.length, pages(dataA) + pages(dataB) + 4);
  await assert.rejects(run("return await readJsonBatch(['bad.json']);", tools), SyntaxError);
  assert.deepEqual(
    await run<SettledResult<string>[]>("return await readTextBatchSettled(['bad.json']);", tools),
    [{ ok: true, value: bad }],
  );
});

test('settled batch helpers reject invalid global inputs, hashes and oversized totals as a whole', async () => {
  const paths65 = Array.from({ length: 65 }, (_, i) => `f${i}.json`);
  for (const helper of ['readTextBatchSettled', 'readJsonBatchSettled']) {
    const { tools, state } = mockTools({});
    await assert.rejects(
      run(`return await ${helper}(${JSON.stringify(paths65)});`, tools),
      /expected up to 64 paths/,
    );
    assert.equal(state.calls.length, 0);
    await assert.rejects(run(`return await ${helper}('a.json');`, tools), /expected up to 64 paths/);
    await assert.rejects(
      run(`return await ${helper}(['a.json', 42]);`, tools),
      /each path must be a non-empty string/,
    );
    await assert.rejects(
      run(`return await ${helper}(['a.json'], ['${'a'.repeat(64)}', '${'b'.repeat(64)}']);`, tools),
      /expectedHashes must be an array matching paths/,
    );
    await assert.rejects(
      run(`return await ${helper}(['a.json'], ['not-a-hash']);`, tools),
      /expectedHash must be 64 lowercase hex characters/,
    );
    assert.equal(state.calls.length, 0);

    const files: Record<string, string> = {};
    for (let i = 0; i < 64; i++) files[`f${i}.json`] = JSON.stringify({ i });
    const allowed = mockTools(files);
    const result = await run<SettledResult<string>[]>(
      `return await ${helper}(${JSON.stringify(Object.keys(files))});`,
      allowed.tools,
    );
    assert.equal(result.length, 64);
    assert.ok(result.every((item) => item.ok));
    assert.equal(allowed.state.calls.length, 64);
    if (helper === 'readJsonBatchSettled') assert.deepEqual(result[63].value, { i: 63 });
    if (helper === 'readTextBatchSettled') assert.equal(result[63].value, '{"i":63}');
  }
  for (const helper of ['readTextBatchSettled', 'readJsonBatchSettled']) {
    const batchTotal = mockTools(
      {},
      {
        synthetic: {
          's1.json': { length: 47 * 60000, hash: 'a'.repeat(64) },
          's2.json': { length: 47 * 60000, hash: 'b'.repeat(64) },
          's3.json': { length: 47 * 60000, hash: 'c'.repeat(64) },
        },
      },
    );
    await assert.rejects(
      run(`return await ${helper}(['s1.json','s2.json','s3.json']);`, batchTotal.tools),
      /total content exceeds 8 Mi characters/,
    );
  }
});
