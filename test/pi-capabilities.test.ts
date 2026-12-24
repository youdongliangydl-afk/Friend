import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { capabilityJson, executeCapability } from '../src/pi/capability-runtime';
import { CapabilityStore, capabilityTools } from '../src/pi/capability-store';

function setup(t: TestContext, validator?: (panel: unknown) => unknown) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  return { db, store: new CapabilityStore(db, validator) };
}

const id = 'double';
function definition(multiplier = 2) {
  return {
    id,
    name: '乘法',
    description: 'Multiply the input',
    code: 'return input * ' + multiplier + ';',
    tests: [1, 2].map((input) => ({ input, expected: input * multiplier })),
  };
}

test('fixed remote entry points and closed argument schemas', () => {
  assert.deepEqual(
    capabilityTools.map((tool) => tool.name),
    ['list_capabilities', 'inspect_capability', 'run_capability', 'define_capability', 'manage_capability'],
  );
  for (const tool of capabilityTools) {
    assert.equal(tool.schema.additionalProperties, false);
    assert.equal(tool.schema.type, 'object');
  }
});

test('SQLite persistence across store instances, without leaking code into list', async (t) => {
  const { db, store } = setup(t);
  assert.deepEqual(store.list(), []);
  const result = await store.define({ ...definition(), expectedVersion: 0 });
  assert.equal(result.version, 1);
  assert.equal(result.enabled, true);
  assert.equal(result.testCount, 2);
  const reopened = new CapabilityStore(db);
  assert.deepEqual(reopened.list(), result.versions);
  assert.deepEqual(reopened.inspect(id), result);
  assert.deepEqual(await reopened.run({ id, input: 8, version: 1 }), { id, version: 1, output: 16 });
  assert.ok(!('code' in reopened.list()[0]));
});

test('time-of-check mutation cannot replace tested input or source', async (t) => {
  const { store } = setup(t);
  const args = definition();
  const request = store.define(args);
  args.code = 'return 999';
  args.tests[1].expected = 999;
  const result = await request;
  assert.deepEqual(result.tests, definition().tests);
  assert.equal(result.code, definition().code);
  result.tests.length = 0;
  assert.equal(store.inspect(id).tests.length, 2);
});

test('invalid definitions cannot bypass mandatory distinct tests or schema', async (t) => {
  const { store } = setup(t);
  const sample = { input: { x: 1, y: 2 }, expected: 3 };
  for (const patch of [
    { id: '../a' },
    { id: 'a'.repeat(65) },
    { id: 'Class' },
    { name: '  ' },
    { description: '' },
    { code: 'x'.repeat(32769) },
    { expectedVersion: null },
    { tests: [] },
    { tests: [sample] },
    { tests: Array(9).fill(sample) },
    { tests: [sample, { input: { y: 2, x: 1 }, expected: 3 }] },
    { tests: [sample, { input: 2 }] },
    { tests: [sample, { expected: 2 }] },
    { tests: [sample, { input: 2, expected: 2, skip: true }] },
    { tests: [sample, { input: 'x'.repeat(262144), expected: 1 }] },
    { tests: [sample, { input: 2, expected: NaN }] },
    { panel: {} },
    { skipTests: true },
    { enabled: true },
    { version: 1 },
  ])
    await assert.rejects(store.define({ ...definition(), ...patch }));
  assert.deepEqual(store.list(), []);
});

test('syntax, runtime and assertion errors are actionable and preserve working version', async (t) => {
  const { store } = setup(t);
  await assert.rejects(store.define({ ...definition(), code: 'return ( ;' }), /test 1 failed: .*SyntaxError/);
  assert.deepEqual(store.list(), []);
  const initial = await store.define(definition());
  const revision = { ...definition(), expectedVersion: 1 };
  await assert.rejects(
    store.define({ ...revision, code: 'throw Error("bad column")' }),
    /test 1 failed: .*bad column/,
  );
  await assert.rejects(
    store.define({ ...revision, code: 'return 2;' }),
    /test 2 failed: expected 4, actual 2/,
  );
  await assert.rejects(store.define({ ...revision, tests: [] }), /test cases/);
  assert.deepEqual(store.inspect(id), initial);
  assert.equal((await store.run({ id, input: 4 })).output, 8);
  const fixed = await store.define({ ...definition(3), expectedVersion: 1 });
  assert.equal(fixed.version, 2);
  assert.equal((await store.run({ id, input: 4 })).output, 12);
});

test('concurrent revisions commit exactly once and stale operations are rejected', async (t) => {
  const { store } = setup(t);
  await store.define(definition());
  const results = await Promise.allSettled(
    [3, 4].map((n) => store.define({ ...definition(n), expectedVersion: 1 })),
  );
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
  assert.match(String(results.find((r) => r.status === 'rejected')?.reason), /version conflict/);
  assert.equal(store.inspect(id).version, 2);
  await assert.rejects(store.define(definition()), /version conflict/);
  await assert.rejects(store.define({ ...definition(), expectedVersion: 1 }), /version conflict/);
  await assert.rejects(store.run({ id, input: 1, version: 1 }), /version conflict/);
  assert.throws(() => store.manage({ id, action: 'delete', expectedVersion: 1 }), /version conflict/);
});

test('disable invalidates pending operations; updates and rollback preserve disabled state', async (t) => {
  const { store } = setup(t);
  await store.define(definition());
  const revision = store.define({ ...definition(3), expectedVersion: 1 });
  const run = store.run({ id, input: 5 });
  store.manage({ id, action: 'disable', expectedVersion: 1 });
  await Promise.all([assert.rejects(run, /changed/), assert.rejects(revision, /conflict/)]);
  assert.equal(store.list()[0].enabled, false);
  await assert.rejects(store.run({ id, input: 1 }), /disabled/);
  assert.equal((await store.define({ ...definition(3), expectedVersion: 1 })).enabled, false);
  const restored = store.manage({ id, action: 'rollback', expectedVersion: 2, version: 1 });
  assert.ok('version' in restored && restored.version === 3 && !restored.enabled);
  assert.equal(store.inspect(id).code, definition().code);
  assert.deepEqual(
    store.inspect(id).versions.map((v) => v.version),
    [3, 2, 1],
  );
  store.manage({ id, action: 'enable', expectedVersion: 3 });
  assert.equal((await store.run({ id, input: 7 })).output, 14);
});

test('deletion removes history and prevents ABA on recreation', async (t) => {
  const { store } = setup(t);
  await store.define(definition());
  const del = { id, action: 'delete', expectedVersion: 1 };
  assert.deepEqual(store.manage(del), { id, deleted: true });
  assert.deepEqual(store.list(), []);
  assert.throws(() => store.inspect(id), /not found/);
  await assert.rejects(store.run({ id, input: 4 }), /not found/);
  const current = await store.define(definition(5));
  assert.equal(current.version, 2);
  assert.equal(current.versions.length, 1);
  assert.throws(() => store.manage(del), /conflict/);
  assert.throws(() => store.manage({ id, action: 'rollback', version: 1, expectedVersion: 2 }), /not found/);
});

test('invalid manage and run arguments do not affect saved state', async (t) => {
  const { store } = setup(t);
  const initial = await store.define(definition());
  for (const patch of [
    { action: 'run' },
    { expectedVersion: undefined },
    { expectedVersion: 1.1 },
    { expectedVersion: '1' },
    { action: 'rollback' },
    { action: 'rollback', version: 1 },
    { version: 2 },
    { enabled: true },
    { code: 'return 0' },
  ])
    assert.throws(() => store.manage({ id, action: 'disable', expectedVersion: 1, ...patch }));
  await assert.rejects(store.run({ id, input: 2, code: 'return 0' }), /fields/);
  await assert.rejects(store.run({ id }), /JSON/);
  assert.deepEqual(store.inspect(id), initial);
});

test('rollback on SQLite error leaves no partial version', async (t) => {
  const { db, store } = setup(t);
  const initial = await store.define(definition());
  db.exec(
    "CREATE TRIGGER fail_insert BEFORE INSERT ON pi_capability_versions BEGIN SELECT RAISE(ABORT,'failed insert'); END",
  );
  await assert.rejects(store.define({ ...definition(3), expectedVersion: 1 }), /failed insert/);
  assert.deepEqual(store.inspect(id), initial);
});

test('optional panel validator sees data only and persists normalized output', async (t) => {
  const { store } = setup(t, (panel) => {
    if (panel !== 'panel') throw new Error('unsupported panel');
    return { type: 'text' };
  });
  await assert.rejects(store.define({ ...definition(), panel: 'script' }), /unsupported panel/);
  const saved = await store.define({ ...definition(), panel: 'panel' });
  assert.deepEqual(saved.panel, { type: 'text' });
});

test('spreadsheet row comparison over JSON, with nulls, Unicode and quoted strings', async () => {
  const code = `
    const prior = new Map(input.before.map(row => [row[0], row[1]]));
    return input.after.filter(([id, value]) => prior.get(id) !== value)
      .map(([id, value]) => ({id, before: prior.get(id) ?? null, after: value}));
  `;
  const before = [
    ['甲', 1],
    ['乙', 2],
  ];
  const after = [
    ['甲', 1],
    ['乙', null],
    ['"; throw Error() //', '📖'],
  ];
  assert.deepEqual(await executeCapability(code, { before, after }), [
    { id: '乙', before: 2, after: null },
    { id: '"; throw Error() //', before: null, after: '📖' },
  ]);
});

test('no host objects, time, randomness or shared state between invocations', async () => {
  const code = `globalThis.count = (globalThis.count || 0) + 1;
    return [count, typeof process, typeof require, typeof fetch, typeof Buffer, typeof WebAssembly,
      typeof console, typeof setTimeout, typeof Date, typeof Math.random, typeof performance,
      Function("return typeof process")()];`;
  for (let i = 0; i < 2; i++)
    assert.deepEqual(await executeCapability(code, null), [1, ...Array(11).fill('undefined')]);
  assert.deepEqual(
    await executeCapability('return input', JSON.parse('{"__proto__":{"test":true}}')),
    JSON.parse('{"__proto__":{"test":true}}'),
  );
});

test('JSON boundaries reject invalid values, cycles, excess depth, size and node count', () => {
  const cyclic: unknown[] = [];
  cyclic.push(cyclic);
  let deep: unknown = null;
  for (let i = 0; i < 66; i++) deep = [deep];
  for (const value of [
    undefined,
    BigInt(1),
    NaN,
    Infinity,
    new Date(),
    new Map(),
    new Array(1),
    cyclic,
    deep,
    Array(200_001).fill(1),
    'x'.repeat(4194305),
    Object.defineProperty({}, 'toJSON', { value: () => 0 }),
  ])
    assert.throws(() => capabilityJson(value), /JSON/);
});

test('non-JSON, asynchronous, and oversized outputs are rejected', async () => {
  for (const code of [
    'return undefined',
    'return {a: NaN}',
    'return [Infinity]',
    'return new Set()',
    'return Promise.resolve(1)',
    'return 1n',
    'const v={}; v.a=v; return v;',
  ])
    await assert.rejects(executeCapability(code, null));
  await assert.rejects(executeCapability('return "汉".repeat(400000)', null), /too large/);
});

test('memory and execution deadlines do not stop subsequent work', async () => {
  await assert.rejects(executeCapability('return new Array(10000000).fill(1)', null), /memory/);
  await assert.rejects(executeCapability('while(true){}', null), /timed out/);
  assert.equal(await executeCapability('return 42', null), 42);
});

test('pre-aborted and mid-flight cancellation cannot publish a candidate', async (t) => {
  const { store } = setup(t);
  const controller = new AbortController();
  const pending = store.define({ ...definition(), code: 'while(true){}' }, controller.signal);
  setTimeout(() => controller.abort(), 40);
  await assert.rejects(pending, { name: 'AbortError' });
  await assert.rejects(store.define(definition(), controller.signal), { name: 'AbortError' });
  assert.deepEqual(store.list(), []);
});

test('revoked permission at commit prevents publication even after passing tests', async (t) => {
  const { store } = setup(t);
  let calls = 0;
  const guard = () => {
    calls++;
    throw new Error('permission revoked');
  };
  await assert.rejects(
    store.define({ ...definition(), code: 'return false' }, undefined, guard),
    /test 1 failed/,
  );
  assert.equal(calls, 0);
  await assert.rejects(store.define(definition(), undefined, guard), /permission revoked/);
  assert.equal(calls, 1);
  assert.deepEqual(store.list(), []);
});

test('panels accept only bounded, typed forms and survive a logic-only revision and rollback', async (t) => {
  const { validatePanel } = await import('../src/pi/capability-panel');
  const panel = {
    title: '总价',
    submit: '计算',
    view: 'auto',
    fields: [{ key: 'price', label: '单价', kind: 'number', initial: 4 }],
  };
  const base = {
    ...definition(),
    code: 'return input.price*2',
    tests: [1, 2].map((price) => ({ input: { price }, expected: price * 2 })),
    panel,
  };
  const { store } = setup(t, validatePanel);
  for (const patch of [
    { fields: [] },
    { fields: [...panel.fields, ...panel.fields] },
    { script: 'bad' },
    { title: '' },
    { view: 'html' },
  ])
    assert.throws(() => validatePanel({ ...panel, ...patch }));
  for (const patch of [
    { key: '__proto__' },
    { key: 'constructor' },
    { key: 'toString' },
    { label: ' ' },
    { initial: '4' },
    { kind: 'select' },
    { onClick: 'code' },
  ])
    assert.throws(() => validatePanel({ ...panel, fields: [{ ...panel.fields[0], ...patch }] }));
  await store.define(base);
  assert.ok(store.list()[0].hasPanel);
  await store.define({ ...base, expectedVersion: 1, panel: undefined });
  assert.deepEqual(store.inspect(id).panel, panel);
  await assert.rejects(store.define({ ...base, panel: { ...panel, submit: '' }, expectedVersion: 2 }));
  assert.equal(store.inspect(id).version, 2);
  store.manage({ id, action: 'rollback', version: 1, expectedVersion: 2 });
  assert.deepEqual(store.inspect(id).panel, panel);
});
