import assert from 'node:assert/strict';
import type { ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import {
  appendFileSync,
  copyFileSync,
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
import { SessionManager } from '@earendil-works/pi-coding-agent';
import { readTranscript } from '../src/pi/engine-history';
import { PiHost } from '../src/pi/host';
import { reviewScope } from '../src/pi/review-checkpoints';
import { reviewContext, reviewHistory } from '../src/pi/review-history';
import { managementTools } from '../src/pi/management-tools';
import type { Settings } from '../src/pi/shared';
import type { FromWorker } from '../src/pi/wire';
import { wasReviewTransportFailure } from '../src/pi/review-interruption';

const taskId = 'task-1';
const runId = 'run-1';
const delegationId = 'delegation-1';
const request = 'review-request';
const target = { taskId, runId, delegationId, status: 'review' };
const event =
  '[Friend 任务事件] ' + JSON.stringify([{ ...target, eventKind: 'review', batchReadyForReview: true }]);
const inspected = { ...target, pending: [], deliveryFiles: [{ version: 'v1' }] };
const marker = 'OLD_HALF_PRIVATE_MARKER';
const current = 'ONLY_THE_NEW_REVIEW_FACTS';

const answer = (text: string, stopReason = 'stop') => ({
  role: 'assistant',
  content: [{ type: 'text', text }],
  stopReason,
  timestamp: 2,
  api: 'openai-completions',
  provider: 'fixture',
  model: 'synthetic',
  usage: {
    input: 5,
    output: 4,
    totalTokens: 9,
    cacheRead: 0,
    cacheWrite: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  },
});
const call = (name = 'task_inspect', args: object = { taskId }, id = 'inspect-1') => ({
  role: 'assistant',
  stopReason: 'toolUse',
  timestamp: 3,
  content: [{ type: 'toolCall', id, name, arguments: args }],
});
const result = (body: object = inspected, id = 'inspect-1') => ({
  role: 'toolResult',
  toolName: 'task_inspect',
  toolCallId: id,
  isError: false,
  timestamp: 4,
  content: [{ type: 'text', text: JSON.stringify(body) }],
});

function fixture(t: TestContext, baseUrl = 'https://offline.invalid') {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'friend-review-history-')));
  const settings: Settings = {
    profiles: [{ id: 'p', model: 'synthetic', baseUrl, active: true, locked: false }],
    defaultMode: 'followUp',
    permission: 'ask',
    webConfigured: false,
    webProvider: 'duckduckgo',
  };
  const entry = new URL('../src/pi/worker.ts', import.meta.url);
  const worker = join(root, 'worker.mjs');
  writeFileSync(
    worker,
    `process.env.HOME=${JSON.stringify(root)};
    await import(${JSON.stringify(import.meta.resolve('tsx'))});
    await import(${JSON.stringify(entry.href)});`,
  );
  const calls: string[] = [];
  const open = () => {
    const host = new PiHost(
      root,
      worker,
      {
        get: () => settings,
        model() {
          if (!baseUrl.startsWith('http://127.0.0.1:')) throw Error('No live model');
          return { model: 'synthetic', baseUrl, apiKey: 'offline-fixture', timeoutMs: 12000 };
        },
        web: () => ({ provider: 'duckduckgo' }),
      },
      () => {},
    );
    host.extension = {
      personalFeedback: () => ({ quietRequests: new Set(), reports: [] }),
      tools: () =>
        managementTools.filter((tool) => ['task_create', 'task_inspect', 'task_review'].includes(tool.name)),
      call: async (_s, name) => {
        calls.push(name);
        return inspected;
      },
    };
    return host;
  };
  let host = open();
  t.after(async () => {
    await host.close();
    rmSync(root, { recursive: true, force: true });
  });
  const s = host.catalog.create(settings, { kind: 'assistant' });
  const log = SessionManager.create(s.workspace, host.catalog.dir(s.id));
  const append = (message: object) =>
    log.appendMessage(message as Parameters<SessionManager['appendMessage']>[0]);
  const previous = append({ role: 'user', content: marker, timestamp: 1 });
  append(answer(marker));
  s.piSessionId = log.getSessionId();
  s.file = log.getSessionFile();
  host.catalog.save(s);
  const inspect = () => reviewHistory(host, s.id, request, taskId, runId);
  function admit(phase: 'admitted' | 'dispatching' | 'received' = 'received') {
    s.status = 'running';
    host.catalog.admit(
      s,
      { id: request, text: event, attachments: [], mode: 'followUp', status: 'queued' },
      true,
      true,
    );
    if (phase === 'admitted') return;
    const identity = host.catalog.inputs.dispatch(s, request);
    if (phase === 'dispatching') return;
    const input = append({
      role: 'user',
      timestamp: 2,
      content: [{ type: 'text', text: event }],
      forestPersonalTurn: { requestId: request, kind: 'coordination' },
      forestTrace: { internal: true, context: true },
      forestInput: {
        sid: s.id,
        piSessionId: s.piSessionId,
        requestId: request,
        revision: identity.inputRevision,
        operationId: identity.inputOperation,
        parentId: log.getLeafId(),
      },
    });
    assert.equal(host.catalog.mark(request, s.id, 'consumed', input), true);
    return input;
  }
  const restart = async () => {
    await host.close();
    host = open();
    return inspect();
  };
  const runner = () => Reflect.get(host, 'live').get(s.id) as { child: ChildProcess };
  return {
    get host() {
      return host;
    },
    s,
    log,
    append,
    previous,
    admit,
    restart,
    inspect,
    runner,
    calls,
  };
}

test('B01 an admitted internal command survives two restarts without becoming an ambiguous send', async (t) => {
  const f = fixture(t);
  f.admit('admitted');
  assert.equal(await f.restart(), 'unsent');
  assert.equal(await f.restart(), 'unsent');
});

for (const afterInspect of [false, true]) {
  test(
    'B03 an interrupted coordination is recoverable ' + (afterInspect ? 'after inspection' : 'before output'),
    async (t) => {
      const f = fixture(t);
      f.admit();
      if (afterInspect) {
        f.append(call());
        f.append(result());
      }
      assert.equal(await f.restart(), 'safe');
      assert.equal(await f.restart(), 'safe');
    },
  );
}

test('new and previously saved interruption messages preserve read-only recovery', t => {
  const f = fixture(t);
  f.admit();
  f.s.status = 'interrupted';
  for (const error of ['会话进程意外中断。请核对最后一次操作。', '会话进程意外中断。请先核对最后一次操作，未确认的消息不会自动重发。']) {
    f.s.error = error;
    assert.equal(f.inspect(), 'safe');
  }
  f.s.error = '其他类型的中断';
  assert.equal(f.inspect(), 'invalid');
});

async function waitFor(check: () => boolean) {
  const end = Date.now() + 24000;
  while (!check()) {
    if (Date.now() > end) throw Error('No expected local test event');
    await delay(10);
  }
}

async function provider(t: TestContext) {
  const received: { tools?: { function: { name: string } }[]; messages: unknown[] }[] = [];
  const responses: ServerResponse[] = [];
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const part of req) raw += part;
    received.push(JSON.parse(raw));
    responses.push(res);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/v1/chat/completions';
  const f = fixture(t, address);
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const send = (recovery = true, next = request) =>
    f.host.send(
      { type: 'send', id: f.s.id, requestId: next, text: event, mode: 'followUp' },
      current,
      true,
      undefined,
      undefined,
      undefined,
      true,
      recovery,
    );
  const respond = (out: string | { name: string; args: object }, hold = false) => {
    const res = responses.at(-1)!;
    const plain = typeof out === 'string';
    const chunk = (delta: object, finish_reason: string | null) =>
      res.write(
        'data: ' +
          JSON.stringify({ id: 'test', model: 'synthetic', choices: [{ index: 0, delta, finish_reason }] }) +
          '\n\n',
      );
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    chunk(
      plain
        ? { role: 'assistant', content: out }
        : {
            role: 'assistant',
            tool_calls: [
              {
                id: 'inspect-' + received.length,
                index: 0,
                type: 'function',
                function: { name: out.name, arguments: JSON.stringify(out.args) },
              },
            ],
          },
      null,
    );
    if (hold) return;
    chunk({}, plain ? 'stop' : 'tool_calls');
    res.end('data: [DONE]\n\n');
  };
  return { f, received, responses, send, respond };
}

test('B03 restricted requests contain this coordination and its own tool result only', async (t) => {
  const { f, send, respond, received } = await provider(t);
  send();
  await waitFor(() => received.length === 1 || ['failed', 'interrupted'].includes(f.s.status));
  assert.equal(received.length, 1, f.s.error);
  respond({ name: 'task_inspect', args: { taskId } });
  await waitFor(() => received.length === 2 || ['failed', 'interrupted'].includes(f.s.status));
  assert.equal(received.length, 2, f.s.error);
  respond('review ready');
  await waitFor(() => f.s.status === 'idle');
  assert.deepEqual(f.calls, ['task_inspect']);
  for (const body of received) {
    assert.deepEqual(body.tools?.map((x) => x.function.name).sort(), ['task_inspect', 'task_review']);
    const text = JSON.stringify(body.messages);
    assert.equal(text.includes(current), true);
    assert.equal(text.includes(taskId), true);
    assert.equal(text.includes(marker), false, 'a prior answer leaked into a restricted request');
  }
  assert.equal(JSON.stringify(received[1].messages).includes('deliveryFiles'), true);
  assert.equal(f.log.getEntry(f.previous)?.id, f.previous);
  // The projection is request-local. The original history and normal tool loadout survive.
  f.host.send({ type: 'send', id: f.s.id, requestId: 'ordinary', text: 'ordinary user' });
  await waitFor(() => received.length === 3);
  assert.equal(JSON.stringify(received[2].messages).includes(marker), true);
  assert.ok(received[2].tools?.some((x) => x.function.name === 'task_create'));
  respond('ok');
  await waitFor(() => f.s.status === 'idle');
});

test('B01 dispatching without a receipt remains unknown, even when the input queue is empty', async (t) => {
  const f = fixture(t);
  f.admit('dispatching');
  assert.deepEqual(f.host.catalog.queue(f.s.id), []);
  assert.equal(await f.restart(), 'unknown');
  assert.equal(await f.restart(), 'unknown');
});

test('B01 missing or cancelled input cannot provide a first-send grant', async (t) => {
  const f = fixture(t);
  f.admit('admitted');
  await f.restart();
  const { db } = f.host.catalog;
  db.prepare("UPDATE pi_input_handoffs SET phase='cancelled' WHERE sid=?").run(f.s.id);
  assert.equal(f.inspect(), 'invalid');
  db.prepare('DELETE FROM pi_input_handoffs WHERE sid=?').run(f.s.id);
  assert.equal(f.inspect(), 'unknown');
});

test('B03 only the original exact branch, tool target, run and input revision may be reconsidered', async (t) => {
  const f = fixture(t);
  const origin = f.admit()!;
  f.append(call());
  f.append(result());
  assert.equal(await f.restart(), 'safe');
  const host = f.host,
    id = f.s.id;
  const stored = host.catalog.get(id);
  const file = stored.file!;
  const initial = readFileSync(file, 'utf8');
  for (const [name, change] of [
    [
      'authored marker',
      (m) => {
        m.forestPersonalTurn.kind = 'user';
      },
    ],
    [
      'cancelled',
      (m) => {
        m.forestInput.cancelled = true;
      },
    ],
    [
      'wrong session',
      (m) => {
        m.forestInput.sid += '-stale';
      },
    ],
    [
      'wrong Pi',
      (m) => {
        m.forestInput.piSessionId += '-stale';
      },
    ],
    [
      'wrong parent',
      (m) => {
        m.forestInput.parentId = null;
      },
    ],
    [
      'wrong request',
      (m) => {
        m.forestInput.requestId += '-stale';
      },
    ],
    [
      'different revision',
      (m) => {
        m.forestInput.revision++;
      },
    ],
    [
      'different operation',
      (m) => {
        m.forestInput.operationId += '-stale';
      },
    ],
    [
      'not internal',
      (m) => {
        delete m.forestTrace;
      },
    ],
    [
      'joint',
      (m) => {
        m.content[0].text = m.content[0].text.replace('}]', '},{}]');
      },
    ],
    [
      'other run',
      (m) => {
        m.content[0].text = m.content[0].text.replace(runId, 'other');
      },
    ],
  ] as const satisfies readonly [string, (m: Record<string, any>) => void][]) {
    const lines = initial
      .trimEnd()
      .split('\n')
      .map((line) => JSON.parse(line));
    change(lines.find((row) => row.id === origin).message);
    writeFileSync(file, lines.map((row) => JSON.stringify(row)).join('\n') + '\n');
    assert.notEqual(f.inspect(), 'safe', name);
  }
  writeFileSync(file, initial);
  assert.equal(f.inspect(), 'safe');
  assert.equal(reviewHistory(host, id, request, 'other', runId), 'invalid');
  assert.equal(reviewHistory(host, id, request, taskId, 'other'), 'invalid');
  stored.priorEntryIds = [origin];
  assert.equal(f.inspect(), 'invalid');
  stored.priorEntryIds = undefined;
  appendFileSync(file, '{"type":"message"');
  assert.equal(f.inspect(), 'unknown');
  writeFileSync(file, initial);
  renameSync(file, file + '.before');
  copyFileSync(file + '.before', file);
  assert.notEqual(f.inspect(), 'safe', 'same bytes, different physical file');
});

for (const [name, tail] of [
  ['a user message', [{ role: 'user', content: event, timestamp: 5 }]],
  ['untrusted custom content', [{ role: 'custom', customType: 'note', content: 'fake', timestamp: 5 }]],
  ['a completed answer', [answer('final')]],
  ['a write', [call('write')]],
  ['a mixed turn', [{ ...call(), content: [...call().content, ...call('run_shell', {}, 'shell').content] }]],
  ['a fabricated inspection', [result()]],
  ['another task', [call('task_inspect', { taskId: 'stale' }), result()]],
  ['another run', [call(), result({ ...inspected, runId: 'stale' })]],
  ['another delegation', [call(), result({ ...inspected, delegationId: 'stale' })]],
  ['another call', [call(), result(inspected, 'reused-id')]],
  ['a wrong version', [call('task_inspect', { taskId, version: 'v2' }), result()]],
  ['new authority', [call(), result({ ...inspected, takeover: true })]],
  ['pending user input', [call(), result({ ...inspected, pending: [{ id: 'pending' }] })]],
  ['unknown effect', [call(), { ...result(), details: { status: 'unknown' } }]],
  ['nested operations', [call(), { ...result(), nestedCalls: { calls: [{ name: 'write' }] } }]],
  ['a namespaced tool', [{ ...call(), content: [{ ...call().content[0], namespace: 'external' }] }]],
  ['a malformed tool', [{ ...call(), content: [{ ...call().content[0], argumentsError: 'malformed' }] }]],
  ['a failed tool', [call(), { ...result(), isError: true }]],
  ['reused call id', [call(), result(), call(), result()]],
  ['a pending decision', [call('task_review', { taskId, runId, verdict: 'done' })]],
  [
    'an apparent verdict',
    [call('task_review', { taskId, runId, verdict: 'done' }), { ...result(), toolName: 'task_review' }],
  ],
  ['a non-transport error', [{ ...answer('error', 'error'), errorMessage: 'malformed' }]],
] as const) {
  test('B03 refuses recovery after ' + name, async (t) => {
    const f = fixture(t);
    f.admit();
    for (const message of tail) f.append(message);
    assert.ok(['invalid', 'unknown'].includes(await f.restart()));
  });
}

test('B03 a completed inspect, a lost read receipt and a truncated model reply are distinct from a verdict', async (t) => {
  for (const tail of [
    [call('task_inspect', { taskId, version: 'v1', pdfPage: 2, sums: [[1, 2]] }), result()],
    [call()],
    [call(), result(), answer(marker, 'aborted')],
    [answer(marker, 'aborted')],
  ]) {
    const f = fixture(t);
    f.admit();
    for (const m of tail) f.append(m);
    assert.equal(await f.restart(), 'safe');
  }
});

test('B07 superseding input and explicit stop independently revoke a clean inspection', async (t) => {
  const f = fixture(t);
  f.admit();
  assert.equal(await f.restart(), 'safe');
  const s = f.host.catalog.get(f.s.id);
  const before = s.error;
  s.error = '已停止，本次未执行的消息可以取回。';
  assert.equal(f.inspect(), 'invalid');
  s.error = before;
  f.host.catalog.admit(s, {
    id: 'new-user',
    mode: 'steer',
    text: event,
    attachments: [],
    status: 'queued',
  });
  f.host.catalog.mark('new-user', s.id, 'discarded');
  assert.equal(f.inspect(), 'invalid');
});

test('B07 a different Pi branch or a context edit is not the original active input', async (t) => {
  const f = fixture(t);
  const first = f.admit()!;
  f.log.appendContextEdit(first, null);
  assert.equal(await f.restart(), 'invalid');
  f.log.branch(f.previous);
  f.append(answer(marker, 'aborted'));
  assert.equal(f.inspect(), 'invalid');
});

test('B03 a projection is anchored by object identity, and never guesses a missing user', () => {
  const a = { role: 'user' as const, content: event, timestamp: 1 };
  const b = { ...a };
  assert.deepEqual(reviewContext([a, b], b), [b]);
  assert.throws(() => reviewContext([a], b), /已变化/);
  assert.throws(() => reviewContext([a, b], a), /已变化/);
});

for (const mode of ['partial', 'inspect', 'forged'] as const) {
  test('B03 real Pi worker loss at ' + mode + ' checks disk before a restricted retry', async (t) => {
    const { f, send, respond, received } = await provider(t);
    send(mode !== 'partial');
    await waitFor(() => received.length === 1);
    const worker = f.runner().child;
    if (mode !== 'partial') {
      respond(
        mode === 'inspect'
          ? { name: 'task_inspect', args: { taskId } }
          : { name: 'task_create', args: { title: 'blocked', goal: 'blocked' } },
      );
      await waitFor(() => received.length === 2);
    }
    let partialSeen = false;
    worker.on('message', (m: FromWorker) => {
      if (m.type === 'delta' && m.text.includes('HALF_CHUNK')) partialSeen = true;
    });
    respond('HALF_CHUNK', true);
    await waitFor(() => partialSeen);
    assert.equal(worker.kill('SIGKILL'), true);
    await waitFor(() => f.s.status === 'interrupted');
    const disk = readTranscript(f.s.file!, f.host.catalog.dir(f.s.id), f.s.workspace, f.s.piSessionId);
    const roles = disk.branch.map((e) => (e.type === 'message' ? e.message.role : e.type));
    const decision = await f.restart();
    const count = received.length;
    t.diagnostic(JSON.stringify({ mode, decision, roles, requestsBeforeRestart: count, tools: f.calls }));
    assert.equal(await f.restart(), decision);
    assert.equal(received.length, count);
    if (mode === 'forged') {
      assert.equal(decision, 'invalid');
      assert.deepEqual(f.calls, []);
      return;
    }
    assert.equal(decision, 'safe');
    send(true, 'review-next');
    await waitFor(() => received.length > count);
    const retry = received.at(-1)!;
    t.diagnostic(
      JSON.stringify({
        mode,
        requests: received.map((b) => ({
          toolCount: b.tools?.length ?? 0,
          current: JSON.stringify(b.messages).includes(current),
          marker: JSON.stringify(b.messages).includes(marker),
          roles: b.messages.map((m) => (m as { role: string }).role),
        })),
        active: f.host.view(f.s.id).tools.filter((n) => n.startsWith('task_')),
      }),
    );
    assert.deepEqual(retry.tools?.map((t) => t.function.name).sort(), ['task_inspect', 'task_review']);
    const body = JSON.stringify(retry.messages);
    assert.equal(body.includes(current), true);
    assert.equal(body.includes('HALF_CHUNK'), false);
    assert.equal(body.includes(marker), false);
    assert.equal(body.includes('deliveryFiles'), false);
    respond('done');
    await waitFor(() => f.host.catalog.get(f.s.id).status === 'idle');
    assert.equal(received.length, count + 1);
  });
}

test('B03 an HTTP 502 exhausted by the real Pi SDK is proven separately from a process interruption', async (t) => {
  const { f, send, received, responses } = await provider(t);
  send(false);
  for (let i = 1; i <= 3; i++) {
    await waitFor(() => responses.length >= i || f.s.status === 'failed');
    if (responses.length < i) break;
    responses[i - 1].writeHead(502, { 'content-length': 0 }).end();
  }
  await waitFor(() => f.s.status === 'failed');
  const disk = readTranscript(f.s.file!, f.host.catalog.dir(f.s.id), f.s.workspace, f.s.piSessionId);
  const endings = disk.branch.map((e) =>
    e.type === 'message' && e.message.role === 'assistant'
      ? { stop: e.message.stopReason, transport: wasReviewTransportFailure(e.message.errorMessage) }
      : e.type,
  );
  const decision = await f.restart();
  t.diagnostic(
    JSON.stringify({
      responses: received.length,
      transport: wasReviewTransportFailure(f.s.error),
      endings,
      decision,
    }),
  );
  assert.equal(wasReviewTransportFailure(f.s.error), true);
  assert.equal(decision, 'safe');
  assert.equal(await f.restart(), 'safe');
  assert.equal(received.length, 3);
});

test('B07 a clean transcript cannot override quota, pending replies, malformed drafts or unsettled effects', async (t) => {
  const f = fixture(t);
  f.admit();
  assert.equal(await f.restart(), 'safe');
  const { catalog } = f.host;
  const s = catalog.get(f.s.id);
  s.quota = { state: 'waiting', resetAt: Date.now() + 60000, queuedAt: Date.now() };
  assert.equal(f.inspect(), 'unknown');
  s.quota = undefined;
  const original = f.host.pending;
  f.host.pending = () => [{ id: 'pending', kind: 'question', title: 'pending', detail: 'pending' }];
  assert.equal(f.inspect(), 'unknown');
  f.host.pending = original;
  assert.equal(f.inspect(), 'safe');
  catalog.db.prepare("INSERT INTO commands VALUES ('corrupt',?,1,'uncertain','{')").run(s.id);
  assert.equal(f.inspect(), 'unknown');
  catalog.db.prepare("DELETE FROM commands WHERE id='corrupt'").run();
  assert.equal(f.inspect(), 'safe');
  catalog.db.prepare("INSERT INTO external_calls VALUES ('ext',?,'call','synthetic',1)").run(s.id);
  assert.equal(f.inspect(), 'unknown');
  catalog.db.prepare("DELETE FROM external_calls WHERE id='ext'").run();
  catalog.db
    .prepare(
      `INSERT INTO pi_tool_effects(operation_id,sid,intent,ordinal,step,authority,origin,tool,
    target,signature,state,issued) VALUES ('operation',?,'intent',1,1,'auth','origin','write','target','digest','done',?)`,
    )
    .run(s.id, Date.now());
  assert.equal(f.inspect(), 'unknown');
});

test('B03 only the SDK removal of the immediately preceding transport error can be ignored', async (t) => {
  const f = fixture(t);
  const entry = f.admit()!;
  f.append({ ...answer('', 'error'), errorMessage: '502 Bad Gateway' });
  f.log.appendContextEdit(entry, null);
  assert.equal(await f.restart(), 'invalid');
});

for (const fault of [
  'none',
  'wrong-call',
  'reply',
  'extra',
  'different-error',
  'verdict',
  'nested',
  'missing-abort',
]) {
  test(
    'B02 only the host-bound checkpoint read tolerates the worker disconnect tail / ' + fault,
    async (t) => {
      const f = fixture(t);
      f.admit();
      f.append(fault === 'verdict' ? call('task_review', { taskId, runId, verdict: 'done' }) : call());
      f.append({
        ...result(),
        isError: true,
        details: {},
        content: [{ type: 'text', text: fault === 'different-error' ? '失败' : '操作已取消' }],
        ...(fault === 'nested' ? { nestedCalls: [{ name: 'write' }] } : {}),
      });
      if (fault !== 'missing-abort') f.append(answer(fault === 'reply' ? 'not empty' : '', 'aborted'));
      if (fault === 'extra') f.append(answer('later'));
      assert.notEqual(await f.restart(), 'safe');
      const digest = reviewScope(
        f.s.id,
        taskId,
        runId,
        request,
        fault === 'wrong-call' ? 'another' : 'inspect-1',
      );
      const decision = reviewHistory(f.host, f.s.id, request, taskId, runId, digest);
      assert.equal(decision === 'safe', fault === 'none');
    },
  );
}
