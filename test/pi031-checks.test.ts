import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import fsPromises from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { test, type TestContext } from 'node:test';
import { createPiTools } from '../src/pi/tools';
import { displayMessage } from '../src/pi/engine-history';
import { workCheckCaption, workCheckScope } from '../src/pi/renderer/work-issue-model';
import { inspectWorkChecks, WorkCheckService } from '../src/pi/work-check-service';
import { trustedWorkTest } from '../src/pi/work-check-evidence';
import type { Message, Session, View } from '../src/pi/shared';

function fixture(t: TestContext) {
  const base = realpathSync(mkdtempSync(join(import.meta.dirname, '.work-checks-')));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const root = join(base, 'site');
  mkdirSync(root);
  const target = 'signup.html';
  const manifest = (script: string) => writeFileSync(join(root, 'package.json'), JSON.stringify({ scripts: { test: script } }));
  const page = (text: string) => writeFileSync(join(root, target), text);
  page('gap=12');
  const measurement = { file: target, line: 1, viewport: { width: 390, height: 844 }, expected: '>=12px', actual: '12px' };
  manifest(`printf '%s\\n' '${JSON.stringify(measurement)}'; grep -q 'gap=12' '${target}'`);
  let authorized = false;
  const tools = createPiTools({ workspace: root, authorize: async request => {
    authorized = request.tool === 'run_tests' && request.risk === 'execute';
    return true;
  } });
  let counter = 0;
  async function run(): Promise<Message> {
    const runner = tools.find(tool => tool.name === 'run_tests');
    assert.ok(runner);
    const id = 'test-' + ++counter;
    const result = await runner.execute(id, {}, undefined, undefined, undefined as never);
    assert.equal(authorized, true);
    return displayMessage({ type: 'message', parentId: null, id, timestamp: new Date().toISOString(), message: {
      role: 'toolResult', toolName: 'run_tests', toolCallId: id, content: result.content,
      details: JSON.parse(JSON.stringify(result.details)), isError: result.isError === true, timestamp: Date.now(),
    } })!;
  }
  const inspect = async (row: Message) => (await inspectWorkChecks(root, [row], { messageIds: [row.id] }))[row.id];
  return { base, root, target, manifest, page, run, inspect };
}

test('W11–12 actual native test persists scope and later cross-session disk writes invalidate it', async t => {
  const { run, page, inspect } = fixture(t);
  const row = await run();
  assert.equal(trustedWorkTest(row)?.status, 'passed');
  const passed = await inspect(row);
  assert.equal(passed.status, 'current');
  assert.match(workCheckScope(passed)!, /390 × 844 px.*12 px.*≥12 px/u);
  assert.deepEqual(workCheckCaption('passed', passed), { text: '本版通过', state: 'passed' });
  page('gap=16');
  const stale = await inspect(row);
  assert.equal(stale.status, 'stale');
  assert.equal(stale.recorded, 'passed');
  assert.equal(workCheckCaption('passed', stale).text, '当时通过 · 文件已变更');
  assert.equal(workCheckScope(stale), undefined);
});

test('W13 changed rules and missing receipts are unconfirmed; query never runs the new command', async t => {
  const { root, manifest, run, inspect } = fixture(t);
  const row = await run();
  manifest('printf unexpected > replayed');
  const changed = await inspect(row);
  assert.equal(changed.status, 'unconfirmed');
  assert.equal(workCheckCaption('passed', changed).text, '当时通过 · 本版无法确认');
  assert.equal(existsSync(join(root, 'replayed')), false);
  assert.equal((await inspect({ ...row, workTestReceipt: undefined })).status, 'unconfirmed');
  assert.equal((await inspect({ ...row, tool: 'run_shell' })).status, 'unconfirmed');
  assert.equal((await inspect({ ...row, priorWorkspace: true })).status, 'unconfirmed');
});

test('a known failing exit is distinct from interruption and a later conflicting outcome', async t => {
  const { root, manifest, run, inspect } = fixture(t);
  manifest('exit 3');
  const row = await run();
  assert.equal(trustedWorkTest(row)?.status, 'failed');
  assert.equal((await inspect(row)).status, 'failed');
  assert.equal((await inspect({ ...row, outcome: 'unknown' })).status, 'unconfirmed');
  const prior = { ...row, id: 'old', entryId: 'old', at: row.at - 1, error: false, outcome: 'ok',
    workTestReceipt: { ...row.workTestReceipt!, status: 'passed' as const } };
  const conflicting = await inspectWorkChecks(root, [prior, row], { messageIds: [prior.id, row.id] });
  assert.equal(conflicting.old.status, 'unconfirmed');
  assert.equal(conflicting[row.id].status, 'failed');
});

test('report-only scripts and wrapper exits cannot produce a current green result', async t => {
  const { root, manifest, run, inspect } = fixture(t);
  for (const script of ["printf 'test passed\\n'", 'true', 'exit 0', 'node --test --help']) {
    manifest(script);
    const row = await run();
    assert.equal(row.error, false);
    assert.equal((await inspect(row)).status, 'unconfirmed');
  }
  manifest('sh checks.sh');
  for (const script of ['exit 0', "printf 'Tests: 3 skipped, 3 total\\n'",
    "printf '# tests 0\\n# pass 0\\n# fail 0\\n'", "printf '# tests 2\\n# pass 1\\n# fail 1\\n'"]) {
    writeFileSync(join(root, 'checks.sh'), script + '\n');
    const row = await run();
    assert.equal(row.error, false);
    assert.equal((await inspect(row)).status, 'unconfirmed');
  }
  manifest('node --test native-check.test.mjs');
  writeFileSync(join(root, 'native-check.test.mjs'), [
    "import test from 'node:test';",
    "import assert from 'node:assert/strict';",
    "import { readFileSync } from 'node:fs';",
    "test('报名页有目标间距', () => assert.match(readFileSync('signup.html', 'utf8'), /gap=12/));",
  ].join('\n'));
  const passed = await run();
  assert.equal((await inspect(passed)).status, 'current');
});

test('one-time scope opens only the approved target and uses filesystem marks for every other input', async t => {
  const { base, root, target, run } = fixture(t);
  mkdirSync(join(root, 'settings'));
  const conditions = join(root, 'settings', 'conditions.json');
  writeFileSync(conditions, '{"width":390}');
  const row = await run();
  const opened: string[] = [];
  const open = fsPromises.open;
  t.mock.method(fsPromises, 'open', (...args: Parameters<typeof open>) => {
    opened.push(String(args[0]));
    return open(...args);
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  const authorize = (path: string) => path === target;
  const scoped = (overrides = {}) => inspectWorkChecks(root, [row], {
    messageIds: [row.id], targetPath: target, frozen: true, authorize, ...overrides,
  });
  assert.equal((await scoped())[row.id].status, 'current');
  assert.deepEqual(opened, [join(root, target)]);
  assert.equal((await scoped({ authorize: () => false }))[row.id].status, 'unconfirmed');
  assert.equal((await scoped({ targetPath: 'other.html' }))[row.id].status, 'unconfirmed');
  const legacy = { ...row, workTestReceipt: { ...row.workTestReceipt!, metadata: undefined } };
  assert.equal((await inspectWorkChecks(root, [legacy], {
    messageIds: [row.id], targetPath: target, frozen: true, authorize,
  }))[row.id].status, 'unconfirmed');
  let granted = true;
  assert.deepEqual((await scoped({
    authorize: () => { granted = false; return true; },
    current: () => granted,
  }))[row.id], { status: 'unconfirmed' });
  writeFileSync(conditions, '{"width":420}');
  assert.equal((await scoped())[row.id].status, 'unconfirmed');
  assert.ok(opened.every(path => path === join(root, target)));
  writeFileSync(join(base, 'new-source'), 'This file is outside the approved scope.');
  symlinkSync(join(base, 'new-source'), join(root, 'zz-new-source'));
  const authorized: string[] = [];
  const changed = await scoped({ authorize: (path: string) => { authorized.push(path); return true; } });
  assert.equal(changed[row.id].status, 'unconfirmed');
  assert.ok(!authorized.includes('zz-new-source'));
  writeFileSync(join(root, target), 'gap=16');
  assert.equal((await scoped())[row.id].status, 'stale');
});

test('later results for version B do not rescue an earlier pass superseded on version A', async t => {
  const { root, run } = fixture(t);
  const settings = join(root, 'settings.json');
  writeFileSync(settings, '{"release":"A"}');
  const passA = await run();
  const proof = passA.workTestReceipt!;
  const point = proof.target!;
  const failA: Message = {
    ...passA, id: 'fail-a', entryId: 'fail-a', at: passA.at + 1, error: true, outcome: 'error',
    workTestReceipt: { ...proof, status: 'failed', target: { ...point, measurement: {
      ...point.measurement!, actual: { value: 8, unit: 'px' },
    } } },
  };
  const unknownA = { ...failA, workTestReceipt: undefined, outcome: 'unknown' };
  writeFileSync(settings, '{"release":"B"}');
  const passB = await run();
  assert.notEqual(passB.workTestReceipt?.version, proof.version);
  writeFileSync(settings, '{"release":"A"}');
  const inspection = (rows: Message[]) => inspectWorkChecks(root, rows, { messageIds: [passA.id] });
  assert.equal((await inspection([passA, passB]))[passA.id].status, 'current');
  assert.equal((await inspection([passA, failA, passB]))[passA.id].status, 'unconfirmed');
  assert.equal((await inspection([passA, unknownA, passB]))[passA.id].status, 'unconfirmed');
});

test('replacement workspace, changed inputs during the test and unsupported links cannot certify current', async t => {
  const { base, root, target, manifest, run, inspect } = fixture(t);
  const good = await run();
  renameSync(root, join(base, 'old-site'));
  mkdirSync(root);
  writeFileSync(join(root, target), 'gap=12');
  manifest(`grep -q 'gap=12' '${target}'`);
  assert.equal((await inspect(good)).status, 'unconfirmed');
  manifest(`printf changed > '${target}'`);
  const writing = await run();
  assert.equal(writing.error, false);
  assert.equal(trustedWorkTest(writing), undefined);
  manifest('exit 0');
  symlinkSync(join(base, 'old-site', target), join(root, 'alias.html'));
  assert.equal(trustedWorkTest(await run()), undefined);
});

test('Work IPC validates native receipts and verifies cached snapshots after an independent writer', async t => {
  const { root, run, page } = fixture(t);
  const row = await run();
  const session: Session = {
    id: 'work', kind: 'chat', workspace: root, title: '报名页', created: 1, updated: 2,
    model: 'test', permission: 'ask', pinned: false, archived: false, status: 'idle', temporary: false,
  };
  const view: View = { session, messages: [row], pending: [], queue: [], tools: [], delta: '' };
  const service = new WorkCheckService(() => session, () => view);
  const request = { sessionId: session.id, messageIds: [row.id] };
  assert.equal((await service.handle(request))[row.id].status, 'current');
  page('gap=15');
  assert.equal((await service.handle(request))[row.id].status, 'stale');
  assert.throws(() => service.handle({ ...request, workspace: root }));
  session.archived = true;
  assert.deepEqual((await service.handle(request))[row.id], { status: 'unconfirmed' });
});
