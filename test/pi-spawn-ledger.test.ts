import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  appendFileSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync,
  renameSync, rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { AgentCheckpoints } from '../src/pi/agent-checkpoints';
import type { StoredSession } from '../src/pi/catalog';
import { Collaboration } from '../src/pi/collaboration';
import { PiHost } from '../src/pi/host';
import type { Settings } from '../src/pi/shared';
import { installSpawnLedger, SpawnLedger, type SpawnClaim } from '../src/pi/spawn-ledger';

const args = { title: 'synthetic title', prompt: 'synthetic private prompt', readFiles: ['private-path.txt'] };
const callId = 'provider-call-1';

function fixture(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'friend-spawn-')));
  const settings: Settings = {
    permission: 'ask', defaultMode: 'followUp', webProvider: 'duckduckgo', webConfigured: false,
    profiles: [{ id: 'fixture', model: 'fixture-model', baseUrl: '', locked: false, active: true }],
  };
  const sessions = new Set<PiHost>();
  const open = () => {
    const host = new PiHost(root, '', {
      get: () => settings,
      model() { throw Error('Unexpected model dispatch'); },
      web: () => ({ provider: 'duckduckgo' }),
    }, () => { });
    sessions.add(host);
    host.send = () => { throw Error('No automatic send'); };
    const service = new Collaboration(host);
    const ledger = new SpawnLedger(host);
    const checkpoints = new AgentCheckpoints(host.catalog);
    return { host, service, ledger, checkpoints };
  };
  const f = open();
  t.after(async () => {
    f.service.close();
    for (const host of sessions) await host.close();
    rmSync(root, { recursive: true, force: true });
  });
  const { catalog } = f.host;
  const { db } = catalog;
  const owner = catalog.create(settings, { title: 'Owner' });
  const control = new AbortController();
  const leaves = new Map<string, string>();
  let turn: string = randomUUID();
  f.host.currentRequestId = id => id === owner.id ? turn : undefined;
  function append(s: StoredSession, message: object) {
    const id = randomUUID().slice(0, 8);
    appendFileSync(s.file!, JSON.stringify({ type: 'message', id, parentId: leaves.get(s.id) ?? null, message }) + '\n');
    leaves.set(s.id, id);
    return id;
  }
  function admit(s: StoredSession, request: string, text: string) {
    s.status = 'running';
    catalog.admit(s, { id: request, text, attachments: [], mode: 'followUp', status: 'queued' });
  }
  function receive(s: StoredSession, request: string, text: string) {
    if (!s.file) {
      const dir = catalog.dir(s.id);
      mkdirSync(dir, { recursive: true });
      s.piSessionId = randomUUID();
      s.file = join(dir, 'sample_' + s.piSessionId + '.jsonl');
      writeFileSync(s.file, JSON.stringify({ type: 'session', id: s.piSessionId, cwd: s.workspace, version: 3 }) + '\n');
      catalog.save(s);
    }
    const stamp = catalog.inputs.dispatch(s, request);
    const entry = append(s, {
      role: 'user', content: [{ type: 'text', text }], forestInput: {
        requestId: request, sid: s.id, piSessionId: s.piSessionId, parentId: leaves.get(s.id) ?? null,
        revision: stamp.inputRevision, operationId: stamp.inputOperation,
      }
    });
    catalog.mark(request, s.id, 'consumed', entry);
  }
  function declaration(id = callId) {
    append(owner, { role: 'assistant', content: [{ type: 'toolCall', id, name: 'spawn_agent', arguments: args }] });
  }
  function newTurn() {
    turn = randomUUID();
    admit(owner, turn, 'User request');
    receive(owner, turn, 'User request');
    declaration();
  }
  newTurn();

  function create() {
    assert.ok(db.isTransaction);
    const child = catalog.create(settings, { title: args.title, parentId: owner.id, workspace: owner.workspace });
    child.readFiles = [...args.readFiles];
    catalog.save(child);
    db.prepare('INSERT INTO pi_delegations(owner,child) VALUES(?,?)').run(owner.id, child.id);
    return child;
  }
  const claim = (id = callId, factory = create, revision = 0, input: Record<string, unknown> = args) =>
    f.ledger.claim(owner, input, id, revision, control.signal, factory);
  const bind = (c: SpawnClaim) => f.ledger.bind(c, f.checkpoints, f.service.reports, true);
  function dispatched() {
    const c = claim();
    admit(c.child, c.request, args.prompt);
    bind(c);
    receive(c.child, c.request, args.prompt);
    append(c.child, { role: 'assistant', content: [{ type: 'text', text: 'Synthetic reply' }] });
    c.child.status = 'idle'; catalog.save(c.child);
    return c;
  }
  const ack = (child: string, error = false) =>
    append(owner, {
      role: 'toolResult', toolName: 'spawn_agent', toolCallId: callId, isError: error,
      content: [{ type: 'text', text: JSON.stringify({ id: child }) }]
    });
  async function reboot() {
    f.service.close(); await f.host.close(); sessions.delete(f.host);
    const next = open();
    next.ledger.recover(next.checkpoints, next.service.reports);
    t.after(() => next.service.close());
    return next;
  }
  const verified = (c: SpawnClaim) => f.ledger.verified(owner.id, c.turn, c.child.id, c.request);
  const count = (table: string) => Number(db.prepare('SELECT count(*) AS n FROM ' + table).get()!.n);
  return {
    ...f, db, catalog, owner, settings, control, admit, receive, declaration, newTurn, create,
    claim, bind, dispatched, ack, reboot, verified, count, turn, append
  };
}

test('one exact operation survives a repeated call and an exhausted child limit, not a different input', t => {
  const f = fixture(t);
  const first = f.claim();
  assert.equal(first.disposition, 'fresh');
  const noCapacity = (): never => { throw Error('capacity exceeded'); };
  const uncertain = f.claim(callId, noCapacity);
  assert.equal(uncertain.disposition, 'uncertain');
  assert.equal(uncertain.request, first.request);
  f.admit(first.child, first.request, args.prompt);
  f.bind(first);
  const again = f.claim(callId, noCapacity, 0, { readFiles: args.readFiles, prompt: args.prompt, title: args.title });
  assert.equal(again.disposition, 'existing');
  assert.equal(again.child.id, first.child.id);
  assert.equal(again.request, first.request);
  assert.throws(() => f.claim(callId, f.create, 1));
  assert.throws(() => f.claim(callId, f.create, 0, { ...args, prompt: 'other' }));
  assert.throws(() => f.claim('missing-call'));
  f.declaration('independent');
  assert.notEqual(f.claim('independent').request, first.request);
  f.newTurn();
  assert.notEqual(f.claim().request, first.request);
  assert.equal(f.count('pi_spawn_ledger'), 3);
  assert.equal(f.count('pi_delegations'), 3);
  assert.equal(f.count('commands'), 3);
});

test('rollback after a child insert removes the SQL row, its permission link and the in-memory mirror', t => {
  const f = fixture(t);
  function clean() {
    assert.equal(f.count('sessions'), 1);
    assert.equal(f.catalog.sessions.size, 1);
    assert.equal(f.count('pi_spawn_ledger'), 0);
    assert.equal(f.count('pi_delegations'), 0);
  }
  assert.throws(() => f.claim(callId, () => { f.create(); throw Error('partial child'); }), /partial child/);
  clean();
  f.db.exec("CREATE TRIGGER fail_claim BEFORE INSERT ON pi_spawn_ledger BEGIN SELECT RAISE(ABORT,'claim rollback'); END");
  assert.throws(() => f.claim(), /claim rollback/);
  clean();
  f.db.exec('DROP TRIGGER fail_claim');
  assert.throws(() => f.claim(callId, () => { const c = f.create(); f.control.abort(); return c; }));
  clean();
});

test('claim rejects stale live credentials, missing identities and cross-authority changes', t => {
  const f = fixture(t);
  assert.throws(() => f.claim(''));
  const signal = f.control.signal;
  assert.throws(() => f.ledger.claim(f.owner, args, undefined, 0, signal, f.create));
  f.host.stopping = () => true; assert.throws(() => f.claim()); f.host.stopping = () => false;
  f.owner.status = 'interrupted'; f.catalog.save(f.owner); assert.throws(() => f.claim());
  f.owner.status = 'running'; f.catalog.save(f.owner);
  f.host.extension.toolAuthority = () => false; assert.throws(() => f.claim());
  f.host.extension.toolAuthority = () => undefined;
  f.host.currentRequestId = () => undefined; assert.throws(() => f.claim());
  f.host.currentRequestId = () => f.turn;
  assert.throws(() => f.claim(callId, () => {
    const c = f.create(); f.owner.effectEpoch = 1; f.catalog.save(f.owner); return c;
  }));
  assert.equal(f.count('pi_spawn_ledger'), 0);
});

test('partial admission recovers only its witnessed request without invoking a new child or scheduling a report', async t => {
  const f = fixture(t);
  const c = f.claim();
  f.admit(c.child, c.request, args.prompt);
  const stamp = f.db.prepare('SELECT operation FROM pi_spawn_ledger').get()!;
  assert.equal(stamp.operation, f.db.prepare('SELECT operation_id FROM pi_input_handoffs WHERE sid=?').get(c.child.id)!.operation_id);
  const next = await f.reboot();
  const db = next.host.catalog.db;
  const before = db.prepare('SELECT total_changes() AS n').get()!.n;
  const expected = [{ id: c.id, owner: c.owner, turn: c.turn, child: c.child.id, request: c.request, bound: true }];
  assert.deepEqual(next.ledger.unacknowledged(c.owner), expected);
  assert.equal(next.ledger.verified(c.owner, c.turn, c.child.id, c.request), false);
  assert.deepEqual(next.ledger.unacknowledged(c.child.id), []);
  next.ledger.recover(next.checkpoints, next.service.reports);
  assert.deepEqual(next.ledger.unacknowledged(c.owner), expected);
  assert.equal(db.prepare('SELECT total_changes() AS n').get()!.n, before);
  assert.equal(db.prepare('SELECT count(*) n FROM pi_child_reports').get()!.n, 0);
  assert.equal(db.prepare('SELECT count(*) n FROM commands').get()!.n, 2);
  assert.equal(next.checkpoints.current(c.owner, c.child.id)?.request, c.request);
  assert.equal(db.prepare('SELECT turn FROM pi_child_receipts WHERE request=?').get(c.request)!.turn, c.turn);
});

test('crash before child admission preserves the original id for inspection alone', async t => {
  const f = fixture(t);
  const c = f.claim();
  const next = await f.reboot();
  assert.deepEqual(next.ledger.unacknowledged(c.owner), [
    { id: c.id, owner: c.owner, turn: c.turn, child: c.child.id, request: c.request, bound: false },
  ]);
  assert.equal(next.checkpoints.current(c.owner, c.child.id), undefined);
  assert.equal(next.host.catalog.has(c.request, c.child.id), false);
});

for (const damage of ['operation', 'prompt', 'owner', 'untracked', 'revoked'] as const) {
  test('never recover a child from mismatched or legacy provenance: ' + damage, async t => {
    const f = fixture(t);
    const c = f.claim();
    f.admit(c.child, c.request, damage === 'prompt' ? 'changed prompt' : args.prompt);
    if (damage === 'operation') f.db.prepare('UPDATE pi_input_handoffs SET operation_id=? WHERE sid=?').run(randomUUID(), c.child.id);
    if (damage === 'owner') f.db.prepare('UPDATE pi_delegations SET owner=? WHERE child=?').run(randomUUID(), c.child.id);
    if (damage === 'untracked') f.db.exec('DELETE FROM pi_spawn_ledger');
    if (damage === 'revoked') { f.owner.effectEpoch = 2; f.catalog.save(f.owner); }
    const next = await f.reboot();
    assert.deepEqual(next.ledger.unacknowledged(c.owner), []);
    assert.equal(next.checkpoints.current(c.owner, c.child.id), undefined);
    assert.equal(next.host.catalog.db.prepare('SELECT count(*) n FROM pi_child_receipts').get()!.n, 0);
  });
}

test('verified requires a real successful spawn result plus both input receipts and no later consumed user turn', t => {
  const f = fixture(t);
  const c = f.dispatched();
  assert.equal(f.verified(c), false);
  f.ack(c.child.id);
  const before = f.db.prepare('SELECT total_changes() n').get()!.n;
  assert.equal(f.verified(c), true);
  assert.equal(f.ledger.verified(c.owner, c.turn, c.child.id, randomUUID()), false);
  assert.equal(f.ledger.verified(c.owner, randomUUID(), c.child.id, c.request), false);
  assert.equal(f.ledger.verified(randomUUID(), c.turn, c.child.id, c.request), false);
  assert.equal(f.ledger.verified(c.owner, c.turn, randomUUID(), c.request), false);
  assert.equal(f.db.prepare('SELECT total_changes() n').get()!.n, before);
  const followUp = randomUUID();
  f.admit(f.owner, followUp, 'queued');
  f.catalog.interrupted(f.owner.id);
  assert.equal(f.verified(c), true);
  f.catalog.admit(f.owner, { id: randomUUID(), text: 'internal summary', mode: 'followUp', attachments: [], status: 'queued' }, true, true);
  assert.equal(f.verified(c), true);
  f.newTurn();
  assert.equal(f.verified(c), false);
});

test('acknowledged child is verified on re-open but no read of a verified mapping dispatches again', async t => {
  const f = fixture(t); const c = f.dispatched(); f.ack(c.child.id);
  f.db.prepare("UPDATE pi_delegations SET status='idle' WHERE child=?").run(c.child.id);
  const next = await f.reboot();
  const db = next.host.catalog.db;
  const before = db.prepare('SELECT total_changes() n').get()!.n;
  for (let i = 0; i < 3; i++) {
    assert.equal(next.ledger.verified(c.owner, c.turn, c.child.id, c.request), true);
    assert.deepEqual(next.ledger.unacknowledged(c.owner), []);
  }
  assert.equal(db.prepare('SELECT total_changes() n').get()!.n, before);
});

for (const scenario of ['cancelled', 'foreign', 'text-only', 'later-forgery'] as const) {
  test('no acknowledgement from ' + scenario, async t => {
    const f = fixture(t); const c = f.dispatched();
    if (scenario === 'cancelled' || scenario === 'later-forgery') f.ack(c.child.id, true);
    if (scenario === 'foreign') f.ack(randomUUID());
    if (scenario === 'text-only') f.append(f.owner, { role: 'assistant', content: [{ type: 'text', text: JSON.stringify({ id: c.child.id }) }] });
    if (scenario === 'later-forgery') f.ack(c.child.id);
    f.owner.status = 'interrupted'; f.catalog.save(f.owner);
    assert.equal(f.verified(c), false);
    assert.equal(f.ledger.unacknowledged(c.owner)[0].child, c.child.id);
  });
}

for (const change of ['directory', 'parentFile', 'childFile', 'editedAnchor', 'editedChild', 'profile', 'run', 'role', 'invalidated', 'sibling', 'origin', 'staleCommand'] as const) {
  test('replay and read-only verification fail closed after ' + change, t => {
    const f = fixture(t);
    let run = 'a';
    f.host.extension.toolAuthority = () => ({ taskId: 'synthetic-task', runId: run, authority: 1 });
    const c = f.dispatched(); f.ack(c.child.id);
    assert.equal(f.verified(c), true);
    if (change === 'directory') {
      renameSync(f.owner.workspace, f.owner.workspace + '-old'); mkdirSync(f.owner.workspace);
    }
    if (change === 'parentFile' || change === 'childFile') {
      const file = change === 'parentFile' ? f.owner.file! : c.child.file!;
      renameSync(file, file + '.old'); copyFileSync(file + '.old', file);
    }
    if (change === 'editedAnchor' || change === 'editedChild') {
      const file = change === 'editedAnchor' ? f.owner.file! : c.child.file!;
      const original = readFileSync(file, 'utf8');
      const updated = original.replace(change === 'editedAnchor' ? 'User request' : args.prompt, 'tampered');
      assert.notEqual(original, updated);
      writeFileSync(file, updated);
    }
    if (change === 'profile') f.settings.profiles[0].baseUrl = 'changed';
    if (change === 'run') run = 'another';
    if (change === 'role') { c.child.readFiles = ['another']; f.catalog.save(c.child); }
    if (change === 'invalidated') f.service.reports.receipts.invalidate(c.owner);
    if (change === 'sibling') f.db.prepare('UPDATE pi_delegations SET owner=? WHERE child=?').run(randomUUID(), c.child.id);
    if (change === 'origin') f.db.prepare('UPDATE pi_input_handoffs SET operation_id=? WHERE request_id=?').run(randomUUID(), c.turn);
    if (change === 'staleCommand') f.admit(c.child, randomUUID(), 'follow-up');
    assert.equal(f.verified(c), false);
    assert.throws(() => f.claim());
    assert.equal(f.count('pi_delegations'), 1);
  });
}

test('deleting a child removes its references without making the same live call reusable', t => {
  const f = fixture(t);
  const c = f.dispatched();
  f.db.prepare('DELETE FROM commands WHERE id=? AND sid=?').run(c.request, c.child.id);
  assert.throws(() => f.claim());
  const row = f.db.prepare('SELECT * FROM pi_spawn_ledger').get()!;
  assert.equal(row.child, null);
  assert.equal(row.operation, null);
  assert.equal(row.request, null);
  assert.equal(f.verified(c), false);
  f.db.prepare('DELETE FROM sessions WHERE id=?').run(c.owner);
  assert.equal(f.count('pi_spawn_ledger'), 0);
});

test('deleting a child session or original command cannot transfer an old claim', t => {
  const f = fixture(t);
  const c = f.dispatched();
  f.db.prepare('DELETE FROM sessions WHERE id=?').run(c.child.id);
  assert.throws(() => f.claim());
  assert.equal(f.db.prepare('SELECT child FROM pi_spawn_ledger').get()!.child, null);
  f.db.prepare('DELETE FROM commands WHERE id=? AND sid=?').run(c.turn, c.owner);
  assert.equal(f.count('pi_spawn_ledger'), 0);
  assert.throws(() => f.claim());
});

test('migration is idempotent, and neither raw arguments, provider identifiers nor paths are stored', t => {
  const f = fixture(t);
  installSpawnLedger(f.db); installSpawnLedger(f.db);
  const c = f.dispatched();
  const row = f.db.prepare('SELECT * FROM pi_spawn_ledger').get()!;
  assert.equal(row.request, c.request);
  assert.equal(row.turn, c.turn);
  assert.match(String(row.call_id), /^[0-9a-f]{64}$/);
  for (const value of [args.prompt, args.title, args.readFiles[0], callId, f.owner.file!, f.owner.workspace])
    assert.equal(JSON.stringify(row).includes(value), false);
});

test('an admitted child cannot regain an owner after a same-path directory swap across restart', async t => {
  const f = fixture(t);
  const c = f.claim();
  f.admit(c.child, c.request, args.prompt);
  renameSync(f.owner.workspace, f.owner.workspace + '-original');
  mkdirSync(f.owner.workspace);
  const next = await f.reboot();
  assert.equal(next.checkpoints.current(c.owner, c.child.id), undefined);
  assert.deepEqual(next.ledger.unacknowledged(c.owner), []);
  assert.equal(next.ledger.verified(c.owner, c.turn, c.child.id, c.request), false);
});

test('claim checks the workspace again after commit and never hands a changed directory to send', t => {
  const f = fixture(t);
  assert.throws(() => f.claim(callId, () => {
    const child = f.create();
    renameSync(f.owner.workspace, f.owner.workspace + '-original');
    mkdirSync(f.owner.workspace);
    return child;
  }));
  assert.equal(f.count('commands'), 1);
  assert.equal(f.count('pi_spawn_ledger'), 1);
  assert.equal(f.db.prepare('SELECT operation FROM pi_spawn_ledger').get()!.operation, null);
  assert.throws(() => f.claim());
});

test('a declaration cannot grant a child a wider file scope via its factory', t => {
  const f = fixture(t);
  assert.throws(() => f.claim(callId, () => {
    const child = f.create();
    child.readFiles = undefined;
    f.catalog.save(child);
    return child;
  }));
  assert.equal(f.catalog.sessions.size, 1);
  assert.equal(f.count('sessions'), 1);
  assert.equal(f.count('pi_delegations'), 0);
  assert.equal(f.count('pi_spawn_ledger'), 0);
});
