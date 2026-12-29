import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import {
  appendFileSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import type { StoredSession } from '../src/pi/catalog';
import { readTranscript } from '../src/pi/engine-history';
import { PiHost } from '../src/pi/host';
import type { Settings } from '../src/pi/shared';
import type { FromWorker } from '../src/pi/wire';

async function waitFor(check: () => boolean, label: string) {
  const deadline = Date.now() + 20_000;
  while (!check()) {
    if (Date.now() > deadline) throw Error('Waiting for ' + label);
    await delay(10);
  }
}

// Real host, SQLite, IPC, Pi queue and JSONL. The local provider stops at each HTTP request.
// Drop selected IPC replies only after Pi has actually persisted the corresponding row.
async function fixture(t: TestContext, shortContext = false) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'friend-input-handoff-')));
  const worker = join(root, 'worker.mjs');
  const bundled = process.env.FRIEND_PI_TEST_BUNDLE === '1';
  const entry = new URL(bundled ? '../dist-pi/worker.mjs' : '../src/pi/worker.ts', import.meta.url);
  writeFileSync(
    worker,
    `process.env.HOME = ${JSON.stringify(root)};
    if (!${bundled}) await import(${JSON.stringify(import.meta.resolve('tsx'))});
    await import(${JSON.stringify(entry.href)});`,
  );
  const requests: string[] = [];
  const responses: ServerResponse[] = [];
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    requests.push(raw);
    responses.push(res);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const baseUrl = 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/v1/chat/completions';
  const settings: Settings = {
    profiles: [{ id: 'local', model: 'fixture', baseUrl, active: true, locked: false }],
    defaultMode: 'steer',
    permission: 'ask',
    webConfigured: false,
    webProvider: 'duckduckgo',
  };
  const open = () =>
    new PiHost(
      root,
      worker,
      {
        get: () => settings,
        model: () => ({
          model: 'fixture',
          baseUrl,
          apiKey: 'fixture',
          ...(shortContext && { contextWindow: 8192, maxOutputTokens: 1024 }),
        }),
        web: () => ({ provider: 'duckduckgo' }),
      },
      () => {},
    );
  let host = open();
  t.after(async () => {
    await host.close();
    server.closeAllConnections();
    server.close();
    rmSync(root, { recursive: true, force: true });
  });
  const { id } = host.catalog.create(settings, { kind: shortContext ? 'assistant' : 'chat' });
  const dropped = new Set<string>();
  const events: FromWorker[] = [];
  const receive = Reflect.get(host, 'receive');
  Reflect.set(host, 'receive', (s: StoredSession, runner: unknown, event: FromWorker) => {
    events.push(event);
    if (event.type === 'ack' && dropped.has(event.id) && ['consumed', 'cancelled'].includes(event.status))
      return;
    if (event.type === 'queueEdited' && dropped.has('edits')) return;
    receive.call(host, s, runner, event);
  });
  const session = () => host.catalog.get(id);
  const runner = () => Reflect.get(host, 'live').get(id) as { child: ChildProcess };
  const signal = (event: FromWorker) => receive.call(host, session(), runner(), event);
  const send = (requestId: string, text: string, mode: 'steer' | 'followUp' = 'steer') =>
    host.send({ type: 'send', id, text, mode, requestId });
  const request = async (number: number) => {
    await waitFor(() => requests.length >= number || session().status === 'interrupted', 'HTTP #' + number);
    assert.equal(requests.length, number, session().error);
    return requests[number - 1];
  };
  const answer = (text = 'ok', usage?: number, reason = 'stop') => {
    const res = responses.at(-1)!;
    const chunk = (choices: unknown[], more?: object) =>
      res.write('data: ' + JSON.stringify({ id: 'sample', model: 'fixture', choices, ...more }) + '\n\n');
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    chunk([{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: null }]);
    chunk([{ index: 0, delta: {}, finish_reason: reason }]);
    if (usage)
      chunk([], { usage: { prompt_tokens: usage, completion_tokens: reason === 'length' ? 1024 : 5 } });
    res.end('data: [DONE]\n\n');
  };
  const commands = () =>
    host.catalog.db
      .prepare('SELECT id, state FROM commands WHERE sid=? ORDER BY rowid')
      .all(id)
      .map((row) => [row.id, row.state]);
  const snapshot = () => {
    const db = host.catalog.db;
    const handoffs = db.prepare("SELECT 1 FROM sqlite_schema WHERE name='pi_input_handoffs'").get()
      ? db
          .prepare(
            'SELECT request_id,revision,phase,entry_id FROM pi_input_handoffs WHERE sid=? ORDER BY rowid',
          )
          .all(id)
      : [];
    return { commands: commands(), handoffs, requests: requests.length };
  };
  const restartTwice = async (externalKill = false) => {
    const before = externalKill ? { requests: requests.length } : snapshot();
    const after = [];
    for (let index = 0; index < 2; index++) {
      await host.close();
      host = open();
      host.view(id);
      after.push(snapshot());
    }
    t.diagnostic(JSON.stringify({ before, after }));
    assert.deepEqual(after[1], after[0]);
    assert.equal(requests.length, before.requests);
  };
  const kill = async () => {
    const child = runner().child;
    const exit = once(child, 'exit');
    child.kill('SIGKILL');
    await exit;
    assert.equal(child.signalCode, 'SIGKILL');
  };
  const branch = () => {
    const s = session();
    return readTranscript(s.file!, host.catalog.dir(id), s.workspace, s.piSessionId).branch;
  };
  return {
    get host() {
      return host;
    },
    id,
    dropped,
    events,
    session,
    signal,
    send,
    request,
    answer,
    requests,
    responses,
    commands,
    snapshot,
    restartTwice,
    kill,
    branch,
  };
}

test('A01 Pi receives duplicate text by id, a removed input stays cancelled and missing IPC is repaired exactly once', async (t) => {
  const f = await fixture(t);
  f.send('initial', 'start');
  await f.request(1);
  f.dropped.add('later-id');
  f.dropped.add('now-id');
  f.send('later-id', 'DUPLICATE_TOKEN', 'followUp');
  f.send('now-id', 'DUPLICATE_TOKEN');
  f.send('removed-id', 'DUPLICATE_TOKEN', 'followUp');
  await f.host.queueEdit(f.id, 'removed-id', 'remove');
  f.answer();
  await f.request(2);
  f.answer();
  await f.request(3);
  f.send('unknown-id', 'NOT_DISPATCHED_TO_PROVIDER', 'followUp');
  await waitFor(
    () => f.events.some((e) => e.type === 'ack' && e.id === 'unknown-id' && e.status === 'queued'),
    'Pi queue',
  );
  await f.kill();
  const rows = f
    .branch()
    .flatMap((e) =>
      e.type === 'message' && e.message.role === 'user'
        ? [{ id: e.id, marker: Reflect.get(e.message, 'forestInput') }]
        : [],
    );
  const counts = f.requests.map((request) => request.split('DUPLICATE_TOKEN').length - 1);
  t.diagnostic(JSON.stringify({ rows, counts }));
  assert.deepEqual(counts, [0, 1, 2]);
  assert.doesNotMatch(
    f.requests.join(''),
    /forestInput|now-id|later-id|removed-id|NOT_DISPATCHED_TO_PROVIDER/,
  );
  await f.restartTwice();
  assert.deepEqual(f.commands(), [
    ['initial', 'consumed'],
    ['later-id', 'consumed'],
    ['now-id', 'consumed'],
    ['removed-id', 'discarded'],
    ['unknown-id', 'uncertain'],
  ]);
  assert.deepEqual(
    rows.map((r) => [r.marker.requestId, r.marker.revision]),
    [
      ['initial', 1],
      ['now-id', 1],
      ['later-id', 1],
    ],
  );
  assert.deepEqual(
    f.host.catalog.queue(f.id).map((q) => q.id),
    ['unknown-id'],
  );
});

test('A02 old receipt cannot complete an edited revision and a dropped current receipt is repaired', async (t) => {
  const f = await fixture(t);
  f.send('initial', 'start');
  await f.request(1);
  f.send('edit-id', 'OLD_TEXT', 'followUp');
  await f.host.queueEdit(f.id, 'edit-id', 'edit', 'NEW_TEXT');
  const old = f.events.find((e) => e.type === 'ack' && e.status === 'queued' && e.id === 'edit-id');
  assert.ok(old?.type === 'ack' && old.inputOperation);
  const stale = { ...old, status: 'consumed', entryId: 'stale' } as const;
  await assert.rejects(f.host.queueEdit(f.id, 'edit-id', 'remove', undefined, 1), /版本已变化/);
  f.signal(stale);
  const before = f.host.catalog.queueItem('edit-id', f.id);
  f.dropped.add('edit-id');
  f.answer();
  const sent = await f.request(2);
  await f.kill();
  await f.restartTwice();
  assert.match(sent, /NEW_TEXT/);
  assert.doesNotMatch(sent, /OLD_TEXT|edit-id|forestInput/);
  assert.equal(before?.text, 'NEW_TEXT');
  assert.equal(before && Reflect.get(before, 'revision'), 2);
  assert.deepEqual(f.commands().at(-1), ['edit-id', 'consumed']);
  assert.notEqual(f.snapshot().handoffs.at(-1)?.entry_id, 'stale');
});

test('A02 a preflight cancellation persists as cancellation and never enters another provider request', async (t) => {
  const f = await fixture(t, true);
  f.send('one', 'x'.repeat(4800));
  await f.request(1);
  f.answer('old reply', 1100);
  await waitFor(() => f.session().status === 'idle', 'first response');
  f.send('two', 'neighbour ' + 'y'.repeat(4800));
  await f.request(2);
  f.answer('partial', 4800, 'length');
  await waitFor(() => f.session().status === 'failed', 'length stop');
  f.dropped.add('cancel-id');
  f.send('cancel-id', 'CANCEL_DURING_COMPACTION');
  assert.match(await f.request(3), /You are a context summarization assistant/);
  f.host.stop(f.id);
  await waitFor(() => f.session().status === 'interrupted', 'preflight abort');
  const row = f.branch().findLast((e) => e.type === 'message' && e.message.role === 'user')!;
  const cancelled = f.events.find(
    (e) => e.type === 'ack' && e.id === 'cancel-id' && e.status === 'cancelled',
  );
  assert.ok(cancelled?.type === 'ack' && cancelled.inputOperation && cancelled.entryId === row.id);
  f.signal({ ...cancelled, status: 'consumed' });
  assert.deepEqual(f.commands()[2], ['cancel-id', 'uncertain']);
  await f.kill();
  // Reproduce a kill after the cancelled row but before Pi's follow-on context edit.
  const file = f.session().file!;
  const lines = readFileSync(file, 'utf8').trimEnd().split('\n');
  const boundary = lines.findIndex((line) => JSON.parse(line).id === row.id);
  assert.ok(boundary > 0 && boundary < lines.length - 1);
  writeFileSync(file, lines.slice(0, boundary + 1).join('\n') + '\n');
  await f.restartTwice();
  assert.ok(f.host.view(f.id).messages.some((m) => m.text === 'CANCEL_DURING_COMPACTION'));
  f.send('fresh', 'new question');
  let next = await f.request(4);
  if (next.includes('You are a context summarization assistant')) {
    f.answer('summary');
    next = await f.request(5);
  }
  const fresh = JSON.parse(next);
  assert.match(JSON.stringify(fresh.messages), /new question/);
  assert.ok(fresh.max_tokens > 1, 'the original user message and the tool list must leave reply space');
  assert.ok(fresh.tools.some((tool: { function: { name: string } }) => tool.function.name === 'show_ui'));
  f.answer('new answer');
  await waitFor(() => f.session().status === 'idle', 'new response');
  assert.doesNotMatch(f.requests.join(''), /CANCEL_DURING_COMPACTION/);
  assert.deepEqual(f.commands()[2], ['cancel-id', 'discarded']);
  assert.equal(f.snapshot().handoffs[2]?.phase, 'cancelled');
  assert.equal(
    f.branch().filter((e) => e.type === 'context_edit' && e.targetId === row.id && !e.replacement).length,
    1,
  );
});

test('A01 a cold input killed in the outgoing buffer is never silently dispatched', async (t) => {
  const f = await fixture(t);
  f.send('buffered', 'COLD_INPUT');
  await f.kill();
  await f.restartTwice();
  assert.equal(f.snapshot().handoffs[0]?.phase, 'admitted');
  assert.deepEqual(f.commands(), [['buffered', 'uncertain']]);
  assert.equal(f.send('buffered', 'COLD_INPUT'), 'buffered');
  assert.equal(f.requests.length, 0);
  assert.equal(f.host.catalog.queueItem('buffered', f.id)?.text, 'COLD_INPUT');
  assert.throws(() => f.host.catalog.inputs.dispatch(f.session(), 'buffered'), /已失效/);
});

test('A02 Pi queue edit and removal survive lost confirmations before any queued user entry', async (t) => {
  const f = await fixture(t);
  f.send('initial', 'start');
  await f.request(1);
  f.dropped.add('edits');
  f.send('updated', 'OLD', 'followUp');
  f.send('withdrawn', 'OLD', 'followUp');
  f.send('priority', 'OLD', 'followUp');
  const pending = Promise.allSettled([
    f.host.queueEdit(f.id, 'updated', 'edit', 'NEW', 1),
    f.host.queueEdit(f.id, 'withdrawn', 'remove', undefined, 1),
    f.host.queueEdit(f.id, 'priority', 'steer', undefined, 1),
  ]);
  await assert.rejects(f.host.queueEdit(f.id, 'updated', 'edit', 'THIRD', 1), /正在修改/);
  await waitFor(() => f.events.filter((e) => e.type === 'queueEdited' && e.ok).length === 3, 'queue edits');
  await f.kill();
  assert.ok((await pending).every((entry) => entry.status === 'rejected'));
  await f.restartTwice();
  assert.deepEqual(
    f.host.catalog.queue(f.id).map((q) => [q.id, q.text, q.mode, q.revision, q.status]),
    [
      ['updated', 'NEW', 'followUp', 2, 'uncertain'],
      ['priority', 'OLD', 'steer', 2, 'uncertain'],
    ],
  );
  assert.deepEqual(f.commands()[2], ['withdrawn', 'discarded']);
  assert.equal(f.requests.length, 1);
  const raw = readFileSync(f.session().file!, 'utf8');
  assert.doesNotMatch(raw, /"OLD"|"NEW"|"THIRD"/);
});

test('A02 confirmed consumption of the original input wins against pending edit or withdrawal', async (t) => {
  const f = await fixture(t);
  f.dropped.add('edit');
  f.dropped.add('withdraw');
  f.send('edit', 'ORIGINAL');
  await f.request(1);
  f.send('withdraw', 'ORIGINAL', 'followUp');
  f.answer();
  await f.request(2);
  for (const id of ['edit', 'withdraw']) {
    const queued = f.host.catalog.queueItem(id, f.id)!;
    const op = id === 'edit' ? 'edit' : 'remove';
    f.host.catalog.inputs.beginEdit(f.id, queued, 'pending-' + id, op, op === 'edit' ? 'NEW' : undefined);
    const ack = f.events.find((e) => e.type === 'ack' && e.status === 'consumed' && e.id === id);
    assert.ok(ack?.type === 'ack' && ack.inputOperation);
    f.signal(ack);
    f.signal({ type: 'queueEdited', id: 'pending-' + id, ok: true });
    f.signal(ack);
  }
  await f.kill();
  await f.restartTwice();
  assert.deepEqual(f.commands(), [
    ['edit', 'consumed'],
    ['withdraw', 'consumed'],
  ]);
  assert.deepEqual(
    f.snapshot().handoffs.map((h) => h.phase),
    ['received', 'received', 'superseded', 'superseded'],
  );
  assert.equal(f.requests.length, 2);
  assert.doesNotMatch(f.requests.join(''), /"NEW"/);
});

for (const fault of [
  'sibling',
  'truncated',
  'replaced-directory',
  'copied-transcript',
  'wrong-revision',
  'duplicate',
] as const)
  test('A01 refuses uncertain receipt on ' + fault, async (t) => {
    const f = await fixture(t);
    f.dropped.add('pending');
    f.send('pending', 'PENDING_TEXT');
    await f.request(1);
    await f.kill();
    const { file, workspace } = f.session();
    const last = f.branch().at(-1)!;
    assert.ok(last.type === 'message' && last.message.role === 'user');
    if (fault === 'sibling') {
      appendFileSync(
        file!,
        JSON.stringify({
          type: 'custom',
          customType: 'audit',
          data: null,
          id: 'sibling',
          parentId: last.parentId,
          timestamp: last.timestamp,
        }) + '\n',
      );
    } else if (fault === 'truncated') {
      appendFileSync(file!, '{"type":"message"');
    } else if (fault === 'replaced-directory') {
      renameSync(workspace, workspace + '.original');
      mkdirSync(workspace);
    } else if (fault === 'copied-transcript') {
      renameSync(file!, file! + '.original');
      copyFileSync(file! + '.original', file!);
    } else if (fault === 'wrong-revision') {
      const source = readFileSync(file!, 'utf8');
      assert.match(source, /"revision":1/);
      writeFileSync(file!, source.replace('"revision":1', '"revision":2'));
    } else {
      const duplicate = JSON.parse(JSON.stringify(last));
      duplicate.id = 'duplicate';
      duplicate.parentId = duplicate.message.forestInput.parentId = last.id;
      appendFileSync(file!, JSON.stringify(duplicate) + '\n');
    }
    await f.restartTwice();
    assert.deepEqual(f.commands(), [['pending', 'uncertain']]);
    assert.equal(f.requests.length, 1);
  });

test('A01 main process SIGKILL after Pi append with the IPC receipt lost, before provider response', async (t) => {
  const f = await fixture(t);
  const app = f.host;
  await app.close();
  // Start a separate main process. Its orphaned Pi worker must disconnect before the next open.
  const program = `
    import { PiHost } from ${JSON.stringify(new URL('../src/pi/host.ts', import.meta.url).href)};
    const host = new PiHost(${JSON.stringify(app.root)}, ${JSON.stringify(app.workerPath)}, {
      get: () => (${JSON.stringify(app.config.get())}),
      model: () => (${JSON.stringify(app.config.model())}),
      web: () => ({ provider: 'duckduckgo' }),
    }, () => {});
    const receive = host.receive.bind(host);
    host.receive = (s, r, e) => {
      if (e.type === 'ack' && e.status === 'consumed') return;
      receive(s, r, e);
    };
    host.send({ type: 'send', id: ${JSON.stringify(f.id)}, requestId: 'kill-main', text: 'BEFORE_RESPONSE' });`;
  const child = spawn(
    process.execPath,
    ['--import', import.meta.resolve('tsx'), '--input-type=module', '-e', program],
    {
      env: { HOME: app.root, PATH: process.env.PATH },
    },
  );
  t.after(() => {
    if (!child.signalCode && child.exitCode === null) child.kill('SIGKILL');
  });
  const exit = once(child, 'exit');
  await f.request(1);
  const closed = once(f.responses[0], 'close', { signal: AbortSignal.timeout(10_000) });
  child.kill('SIGKILL');
  await exit;
  await closed;
  assert.equal(child.signalCode, 'SIGKILL');
  await f.restartTwice(true);
  assert.deepEqual(f.commands(), [['kill-main', 'consumed']]);
  assert.equal(f.snapshot().handoffs[0]?.phase, 'received');
  assert.equal(f.requests.length, 1);
});

test('A01 internal input with no recoverable payload repairs its original assistant event only', async (t) => {
  const f = await fixture(t, true);
  f.host.extension.personalFeedback = () => undefined;
  f.dropped.add('review');
  f.host.send(
    { type: 'send', id: f.id, text: 'INTERNAL_REVIEW', requestId: 'review' },
    undefined,
    true,
    undefined,
    undefined,
    undefined,
    true,
  );
  await f.request(1);
  await f.kill();
  const last = f.branch().at(-1)!;
  assert.ok(last.type === 'message' && last.message.role === 'user');
  assert.deepEqual(f.host.catalog.queue(f.id), []);
  assert.equal(f.host.catalog.eventIds(f.id).size, 0);
  await f.restartTwice();
  assert.deepEqual(f.commands(), [['review', 'consumed']]);
  assert.deepEqual([...f.host.catalog.eventIds(f.id)], [last.id]);
  assert.deepEqual(f.host.view(f.id).queue, []);
  assert.ok(!f.host.view(f.id).messages.some((m) => m.text === 'INTERNAL_REVIEW'));
  assert.equal(f.host.catalog.mark('review', f.id, 'consumed', 'different'), false);
});

test('A07 unmarked legacy commands remain recoverable with no inferred receipts. Forget clears revision bindings', async (t) => {
  const f = await fixture(t);
  const { catalog } = f.host;
  const legacy = { id: 'legacy', text: 'SAME', mode: 'steer', attachments: [], status: 'queued' } as const;
  catalog.db
    .prepare("INSERT INTO commands VALUES(?,?,1,'queued',?)")
    .run('legacy', f.id, JSON.stringify(legacy));
  catalog.admit(f.session(), { id: 'new', text: 'SAME', mode: 'steer', attachments: [], status: 'queued' });
  await f.restartTwice();
  assert.deepEqual(f.commands(), [
    ['legacy', 'uncertain'],
    ['new', 'uncertain'],
  ]);
  assert.deepEqual(
    f.host.catalog.queue(f.id).map((q) => [q.id, q.revision ?? 0]),
    [
      ['legacy', 0],
      ['new', 1],
    ],
  );
  assert.equal(f.requests.length, 0);
  await f.host.forget(f.id);
  assert.equal(f.host.catalog.db.prepare('SELECT 1 FROM pi_input_handoffs WHERE sid=?').get(f.id), undefined);
  assert.equal(f.host.catalog.db.prepare('SELECT 1 FROM commands WHERE sid=?').get(f.id), undefined);
});

test('A07 switching off reconciliation retains unknown turns, enabling it only backfills the same receipt', async (t) => {
  const f = await fixture(t);
  f.dropped.add('receipt-optout');
  f.send('receipt-optout', 'interrupted turn');
  await f.request(1);
  await f.kill();
  const saved = process.env.FRIEND_DURABLE_RECEIPTS;
  try {
    process.env.FRIEND_DURABLE_RECEIPTS = '0';
    await f.restartTwice();
    assert.deepEqual(f.commands(), [['receipt-optout', 'uncertain']]);
    delete process.env.FRIEND_DURABLE_RECEIPTS;
    await f.restartTwice();
    assert.deepEqual(f.commands(), [['receipt-optout', 'consumed']]);
    assert.equal(f.requests.length, 1);
  } finally {
    if (saved === undefined) delete process.env.FRIEND_DURABLE_RECEIPTS;
    else process.env.FRIEND_DURABLE_RECEIPTS = saved;
  }
});

for (const personal of [false, true]) test('live draft withdrawal keeps the original body and never sends it · ' +
    (personal ? 'Personal' : 'Work'), async t => {
  const f = await fixture(t, personal);
  if (personal) f.host.extension.managed = session => session.kind === 'assistant';
  f.send('running', 'start');
  await f.request(1);
  f.send('undo', 'RETRIEVED_BODY', 'followUp');
  const draft = { opId: 'take-1', requestId: 'undo', queueRevision: 1, draftRevision: f.session().draftRevision ?? 0,
    draft: 'existing', withdraw: true as const };
  await assert.rejects(f.host.withdrawQueuedDraft(f.id, { ...draft, queueRevision: 2 }), /版本已变化/);
  assert.equal(f.host.catalog.queueItem('undo', f.id)?.status, 'queued');
  await f.host.withdrawQueuedDraft(f.id, draft);
  const held = f.host.catalog.queueItem('undo', f.id);
  assert.equal(held?.unconsumed, true);
  assert.equal(held?.status, 'uncertain');
  assert.equal(held?.text, 'RETRIEVED_BODY');
  const snapshot = f.host.restoreDraft(f.id, draft);
  assert.equal(snapshot.draft, 'existing\n\nRETRIEVED_BODY');
  assert.equal(snapshot.status, 'restored');
  assert.equal(f.host.catalog.queueItem('undo', f.id), undefined);
  await f.host.withdrawQueuedDraft(f.id, draft);
  assert.deepEqual(f.host.restoreDraft(f.id, draft), snapshot);
  const original = f.events.find(e => e.type === 'ack' && e.id === 'undo' && e.status === 'queued');
  assert.ok(original?.type === 'ack');
  f.signal({ ...original, status: 'consumed', entryId: 'late-after-withdrawal' });
  assert.equal(f.commands().find(row => row[0] === 'undo')?.[1], 'discarded');
  assert.equal(f.host.readDraft(f.id).draft, snapshot.draft);
  f.answer();
  await waitFor(() => f.session().status === 'idle', 'completion');
  assert.equal(f.requests.length, 1);
  assert.doesNotMatch(f.requests.join(''), /RETRIEVED_BODY/);
});

test('an acknowledged draft withdrawal survives restart before draft commit and preserves a material snapshot', async t => {
  const f = await fixture(t);
  f.send('running', 'start');
  await f.request(1);
  const path = join(f.session().workspace, 'recovered.txt');
  writeFileSync(path, 'kept as a snapshot');
  f.host.send({ type: 'send', id: f.id, requestId: 'file-undo', mode: 'followUp', text: 'keep this',
    attachments: [path] });
  const request = { opId: 'take-2', requestId: 'file-undo', queueRevision: 1, draftRevision: f.session().draftRevision ?? 0,
    draft: '', withdraw: true as const };
  await f.host.withdrawQueuedDraft(f.id, request);
  assert.equal(f.host.catalog.queueItem('file-undo', f.id)?.unconsumed, true);
  f.answer();
  await waitFor(() => f.session().status === 'idle', 'completion');
  await f.restartTwice();
  const snapshot = f.host.restoreDraft(f.id, request);
  assert.equal(snapshot.draft, 'keep this');
  assert.equal(snapshot.missing, 0);
  assert.match(snapshot.attachments[0], /^friend-attachment:/);
  assert.doesNotMatch(f.requests.join(''), /kept as a snapshot/);
});
