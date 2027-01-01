import { strict as assert } from 'node:assert';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import type { Message, Session } from '../src/pi/shared';
import { WorkLookup, type WorkLookupHost } from '../src/pi/work-lookup';
import type { WorkLookupCard } from '../src/pi/work-lookup-contract';
import { workCheckInputSnapshot } from '../src/tools/project-integration';

const owner = 'personal-1';

async function fixture(t: TestContext, two = false) {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'friend-031-lookup-')));
  const db = new DatabaseSync(':memory:');
  t.after(async () => { db.close(); await rm(base, { recursive: true, force: true }); });
  const project = join(base, 'main', '活动网站');
  const fork = join(base, 'demo', '活动网站');
  for (const dir of two ? [project, fork] : [project]) {
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'package.json'), '{"scripts":{"test":"node fixture.cjs"}}');
    await edit(dir, 'first');
  }
  let now = new Date(2026, 0, 1, 8).getTime();
  let current = true;
  const originals = session('s1', project, 'main');
  const snapshot: ReturnType<WorkLookupHost['snapshot']> = {
    assistantId: owner,
    sessions: [{ ...session(owner, base, ''), kind: 'assistant' }, originals,
      ...(two ? [session('s2', fork, 'demo')] : [])],
    tasks: [],
    workProjects: [project, ...(two ? [fork] : [])].map(path => ({ path, name: '活动网站' })),
  };
  const excluded: string[] = [];
  const grants = [project];
  const hidden = new Set<string>();
  const messages = new Map<string, Message[]>();
  const reads: string[] = [];
  const calls = { snapshot: 0, scan: 0 };
  const host: WorkLookupHost = {
    db, current: id => current && id === owner, changed: () => {}, snapshot: () => { calls.snapshot++; return snapshot; },
    scope: () => ({ projects: grants, excluded }),
    projectAllowed: path => dirname(dirname(path)) === base,
    visible: id => !hidden.has(id),
    scanCurrent: (id, session, workspace) => {
      calls.scan++;
      return current && id === owner && !hidden.has(session) &&
        snapshot.sessions.some(candidate => candidate.id === session && candidate.workspace === workspace && !candidate.archived);
    },
    messages: id => { reads.push(id); return messages.get(id) ?? []; },
  };
  let lookup = new WorkLookup(host, () => now);
  return {
    base, db, host, fork, project, snapshot, excluded, grants, messages, reads, hidden, originals, calls,
    setCurrent: (value: boolean) => { current = value; },
    step: (ms = 1000) => { now += ms; },
    now: () => now,
    restart: () => { lookup.close(); lookup = new WorkLookup(host, () => now); },
    input: (request: string) => lookup.input({owner, request, at: now, text:'活动网站的手机报名页，现在这版测过吗？',
      voice: true, voiceArgs:{op:'lookup', subject:originals.title}}),
    typed: (request: string, text: string) => lookup.input({owner, request, at: now, text, voice: false}),
    spoken: (request: string, text: string, voiceArgs?: Record<string, unknown>) =>
      lookup.input({ owner, request, at: now, text, voice: true, voiceArgs }),
    act: (...args: Parameters<WorkLookup['act']>) => lookup.act(...args),
    invalidate: () => lookup.invalidate(owner),
    clear: () => lookup.clear(owner),
    rows: (id = owner) => lookup.rows(id),
    card: (request: string) => {
      const result = lookup.rows(owner).find(row => row.request === request);
      assert.ok(result);
      return result.card;
    },
  };
}

function session(id: string, workspace: string, branch: string): Session {
  return { id, workspace, branch, title: '手机报名页', created: 1, updated: 1, model: 'model',
    kind: 'chat', permission: 'allPermissions', pinned: false, temporary: false, archived: false, status: 'idle' };
}

async function edit(dir: string, value: string) {
  await writeFile(join(dir, 'layout.ts'), value);
}

async function receipt(id: string, workspace: string, at: number, pass: boolean): Promise<Message> {
  const state = await workCheckInputSnapshot(workspace);
  return {
    id, entryId: id, callId: 'call-' + id, role: 'tool', tool: 'run_tests', at, text: 'private-raw-log',
    error: !pass, outcome: pass ? 'ok' : 'error', testManifestHash: state.manifestHash,
    workTestReceipt: {
      schema: 1, identity: state.identity, version: state.version, manifestHash: state.manifestHash,
      status: pass ? 'passed' : 'failed', inputPaths: state.inputPaths,
      metadata: { ...state.metadata, targetHash: state.fileHash('layout.ts') }, target: {
        path: 'layout.ts', measurement: {
          width: 390, height: 800,
          expected: { operator: '>=', value: 12, unit: 'px' }, actual: { value: pass ? 12 : 8, unit: 'px' },
        },
      },
    },
  };
}

function state<K extends WorkLookupCard['state']>(card: WorkLookupCard, expected: K): WorkLookupCard & { state: K } {
  assert.equal(card.state, expected);
  return card as WorkLookupCard & { state: K };
}

test('W14 confirms selected current failed test and reports historical pass after editing', async t => {
  const f = await fixture(t);
  const failed = await receipt('fail', f.project, f.now() - 1000, false);
  f.messages.set('s1', [failed]);
  assert.equal(f.spoken('first', '现在这版测过吗？', {op:'lookup'}), true);
  assert.equal(f.input('first'), true);
  assert.deepEqual(f.reads, ['s1']);
  assert.equal(f.calls.scan, 0);
  const approved = state(f.card('first'), 'permit');
  assert.equal(approved.file, 'layout.ts');
  assert.deepEqual(approved.viewport, [390, 800]);
  await assert.rejects(f.act('someone-else', 'first', { op: 'permit', token: approved.token }));
  assert.equal(f.rows('someone-else').length, 0);
  await f.act(owner, 'first', { op: 'permit', token: approved.token });
  const result = state(f.card('first'), 'result');
  assert.equal(result.check?.status, 'failed');
  assert.equal(result.check.measurement?.actual.value, 8);
  assert.ok(f.reads.every(id => id === 's1'));
  assert.equal(f.rows().length, 1);
  assert.doesNotMatch(JSON.stringify(f.rows()), /private-raw-log|layout\.ts|inputPaths|manifestHash/u);
  await assert.rejects(f.act(owner, 'first', { op: 'permit', token: approved.token }));

  f.step();
  f.messages.set('s1', [await receipt('passing', f.project, f.now() - 1, true)]);
  await edit(f.project, 'second');
  f.input('second');
  await f.act(owner, 'second', { op: 'permit', token: state(f.card('second'), 'permit').token });
  const stale = state(f.card('second'), 'result');
  assert.equal(stale.check?.status, 'stale');
  assert.equal(stale.check.recorded, 'passed');
  assert.equal(stale.check.measurement?.actual.value, 12);
});

test('W14 separates no record, older unsupported receipt, and records from a different checkout', async t => {
  const f = await fixture(t, true);
  f.excluded.push('s2');
  f.input('empty');
  assert.equal(state(f.card('empty'), 'result').check, null);

  const wrongTree = await receipt('foreign', f.fork, f.now() - 1, true);
  f.messages.set('s1', [wrongTree]);
  f.input('foreign');
  await f.act(owner, 'foreign', { op: 'permit', token: state(f.card('foreign'), 'permit').token });
  assert.equal(state(f.card('foreign'), 'result').check?.status, 'unconfirmed');

  f.messages.set('s1', [{ ...wrongTree, workTestReceipt: undefined }]);
  f.input('legacy');
  assert.equal(state(f.card('legacy'), 'result').check?.status, 'unconfirmed');
  const pathless = { ...wrongTree, workTestReceipt: { ...wrongTree.workTestReceipt!, target: undefined } };
  f.messages.set('s1', [pathless]);
  f.input('pathless');
  assert.equal(state(f.card('pathless'), 'result').check?.status, 'unconfirmed');
});

test('W15 waits for consent, keeps it local and consumes it on cancel, expiry or restart', async t => {
  const f = await fixture(t);
  f.grants.length = 0;
  f.messages.set('s1', [await receipt('initial', f.project, f.now() - 1, true)]);
  for (const request of ['cancel', 'expire', 'restart']) {
    assert.equal(f.input(request), true);
    const card = state(f.card(request), 'permit');
    if (request === 'cancel') await f.act(owner, request, { op: 'cancel', token: card.token });
    if (request === 'expire') f.step(2 * 60_000);
    if (request === 'restart') f.restart();
    assert.equal(f.card(request).state, request === 'cancel' ? 'cancelled' : 'expired');
    await assert.rejects(f.act(owner, request, { op: 'permit', token: card.token }));
  }
  assert.deepEqual(f.reads, ['s1', 's1', 's1']);
  assert.equal(f.calls.scan, 0);
  assert.equal(f.spoken('ordinary-conversation', '讨论一下这段引用“现在这版测过吗”'), false);
  f.clear();
  assert.equal(f.rows().length, 0);
});

test('W16 same-name selection never falls through; revoked project needs an explicit reselect', async t => {
  const f = await fixture(t, true);
  const privateSession = { ...f.originals, id: 'private', privateAssignmentHistory: true as const };
  const child = { ...f.originals, id: 'child', parentId: f.originals.id, isChild: true };
  f.snapshot.sessions.push(privateSession, child, session('hidden', f.project, 'hidden'));
  f.hidden.add('hidden');
  f.messages.set('s1', [await receipt('main-result', f.project, f.now() - 1, true)]);
  f.messages.set('s2', [await receipt('demo-result', f.fork, f.now() - 1, true)]);
  f.input('question');
  const prompt = state(f.card('question'), 'choose');
  assert.deepEqual(prompt.choices.map(choice => choice.worktree), ['main', 'demo']);
  await assert.rejects(f.act(owner, 'question', { op: 'choose', token: prompt.token, choice: 's1' }));
  await f.act(owner, 'question', { op: 'choose', token: prompt.token, choice: prompt.choices[0].choice });
  const approval = state(f.card('question'), 'permit');
  f.grants.length = 0;
  f.invalidate();
  const revoked = state(f.card('question'), 'expired');
  await assert.rejects(f.act(owner, 'question', { op: 'permit', token: approval.token }));
  assert.deepEqual(f.reads, ['s1']);
  assert.equal(f.calls.scan, 0);
  await f.act(owner, 'question', { op: 'reselect', token: revoked.token });
  const newPermission = state(f.card('question'), 'permit');
  assert.equal(newPermission.target.worktree, 'demo');
  await f.act(owner, 'question', { op: 'permit', token: newPermission.token });
  assert.deepEqual(f.reads, ['s1', 's2', 's2', 's2']);
});

test('W16 an excluded or locked session cannot deliver a late result', async t => {
  const f = await fixture(t);
  f.messages.set('s1', [await receipt('old', f.project, f.now() - 1, true)]);
  f.input('question');
  const approval = state(f.card('question'), 'permit');
  const read = f.act(owner, 'question', { op: 'permit', token: approval.token });
  f.excluded.push('s1');
  f.invalidate();
  await read;
  assert.equal(f.card('question').state, 'expired');
  assert.equal(f.input('excluded'), true);
  assert.equal(f.card('excluded').state, 'missing');
  f.excluded.length = 0;
  f.input('lock');
  f.setCurrent(false);
  f.invalidate();
  assert.equal(f.rows().length, 0);
  f.setCurrent(true);
  assert.equal(f.card('lock').state, 'expired');
});

test('W32 simulates once using only a newer matching stored passing receipt', async t => {
  const f = await fixture(t);
  const older = await receipt('historical', f.project, f.now() - 1, true);
  f.messages.set('s1', [older]);
  f.input('before');
  await f.act(owner, 'before', { op: 'permit', token: state(f.card('before'), 'permit').token });
  assert.equal(state(f.card('before'), 'result').check?.status, 'current');
  f.step();
  assert.equal(f.spoken('watch', '十点前通过了告诉我。', {op:'watchTest', hour:10, minute:0}), true);
  assert.equal(f.card('watch').state, 'watchPermit');
  const readsBefore = f.reads.length;
  await edit(f.project, 'newer');
  f.messages.set('s1', [older, await receipt('passed-next', f.project, f.now(), true)]);
  const watch = state(f.card('watch'), 'watchPermit');
  // Removing the test's sources proves the simulation does not reread or execute them.
  await rm(join(f.project, 'layout.ts'));
  await f.act(owner, 'watch', { op: 'simulate', token: watch.token });
  assert.equal(state(f.card('watch'), 'watchResult').passedAt, f.now());
  assert.equal(f.reads.length - readsBefore, 1);
  await assert.rejects(f.act(owner, 'watch', { op: 'simulate', token: watch.token }));
  assert.equal(f.reads.length - readsBefore, 1);
  assert.equal(f.snapshot.tasks.length, 0);
});

test('W32 does not treat a different check as a simulated pass', async t => {
  const f = await fixture(t);
  const older = await receipt('baseline', f.project, f.now() - 1, true);
  f.messages.set('s1', [older]);
  f.input('before');
  await f.act(owner, 'before', { op: 'permit', token: state(f.card('before'), 'permit').token });
  f.step();
  f.spoken('watch', '九点前这项测试通过了就提醒我。', {op:'watchTest', hour:9, minute:0});
  const watch = state(f.card('watch'), 'watchPermit');
  await edit(f.project, 'version-2');
  const different = await receipt('different', f.project, f.now(), true);
  different.workTestReceipt!.target!.measurement!.width = 430;
  f.messages.set('s1', [older, different]);
  await f.act(owner, 'watch', { op: 'simulate', token: watch.token });
  assert.equal(state(f.card('watch'), 'watchResult').passedAt, undefined);
});

test('W15 never redirects an approved single file to a newer receipt', async t => {
  const f = await fixture(t);
  const first = await receipt('initial', f.project, f.now() - 1, true);
  f.messages.set('s1', [first]);
  f.input('question');
  const approval = state(f.card('question'), 'permit');
  await writeFile(join(f.project, 'other.ts'), 'other');
  const next = await receipt('newer', f.project, f.now(), true);
  next.workTestReceipt!.target!.path = 'other.ts';
  f.messages.set('s1', [first, next]);
  await f.act(owner, 'question', { op: 'permit', token: approval.token });
  assert.equal(state(f.card('question'), 'result').check?.status, 'unconfirmed');
  // The only scan-current calls were the admission and final publication gates.
  assert.equal(f.calls.scan, 2);
});

test('W15 checking a frozen target uses constant full authority snapshots', async t => {
  const f = await fixture(t);
  await Promise.all(Array.from({ length: 80 }, (_, index) =>
    writeFile(join(f.project, 'unapproved-' + index + '.txt'), 'other input')));
  f.messages.set('s1', [await receipt('wide', f.project, f.now() - 1, true)]);
  f.input('question');
  const approval = state(f.card('question'), 'permit');
  const before = f.calls.snapshot;
  await f.act(owner, 'question', { op: 'permit', token: approval.token });
  assert.equal(f.calls.snapshot - before, 3);
  assert.ok(f.calls.scan >= 80);
  assert.equal(state(f.card('question'), 'result').check?.status, 'current');
});

test('037 spoken test requests use structured actions only and cannot confer a scan or watch permit', async t => {
  const f = await fixture(t);
  const exact = '现在这版测过吗？';
  for (const args of [undefined, {op: 'quote'}, {op: 'lookup', subject: ''}, {op: 'lookup', token: 'x'},
      {op: 'permit'}, {op: 'watchTest', hour: 24, minute: 0}, {op: 'watchTest', hour: 8, minute: 1.5}])
    assert.equal(f.spoken('bad', exact, args), false);
  assert.equal(f.spoken('unavailable', '十点前通过了告诉我。'), false);
  assert.deepEqual(f.reads, []);
  assert.equal(f.rows().length, 0);
  f.messages.set('s1', [await receipt('latest', f.project, f.now() - 1, true)]);
  const question = '报名页在手机上的那版，能帮忙核实最近一轮结果么？';
  assert.equal(f.spoken('ask', question, {op:'lookup', subject:f.originals.title}), true);
  assert.equal(f.rows()[0].text, question);
  const approval = state(f.card('ask'), 'permit');
  assert.equal(f.calls.scan, 0);
  await f.act(owner, 'ask', {op:'permit', token:approval.token});
  assert.equal(state(f.card('ask'), 'result').check?.status, 'current');
  f.step();
  const watch = {op: 'watchTest', hour: 11, minute: 17};
  const followup = '它如果十一点十七之前过了就吱一声。';
  assert.equal(f.spoken('other', followup, {...watch, subject:'未选中的测试'}), true);
  assert.equal(f.card('other').state, 'missing');
  assert.equal(f.spoken('expired', followup, {...watch, hour: 7}), true);
  assert.equal(f.card('expired').state, 'expired');
  assert.equal(f.spoken('watch', followup, watch), true);
  const watched = state(f.card('watch'), 'watchPermit');
  assert.equal(watched.until, new Date(f.now()).setHours(11, 17, 0, 0));
  assert.equal(f.snapshot.tasks.length, 0);
});

test('037 keyboard-only project query and reminder still follow the typed command syntax', async t => {
  const f = await fixture(t);
  assert.equal(f.typed('quoted', '讨论一下这段引用“现在这版测过吗”'), false);
  f.messages.set('s1', [await receipt('input', f.project, f.now() - 1, true)]);
  assert.equal(f.typed('check', '活动网站的手机报名页，现在这版测过吗？'), true);
  await f.act(owner, 'check', {op:'permit', token:state(f.card('check'), 'permit').token});
  f.step();
  assert.equal(f.typed('watch', '九点前这项测试通过了就提醒我。'), true);
  assert.equal(state(f.card('watch'), 'watchPermit').until, new Date(f.now()).setHours(9, 0, 0, 0));
});
