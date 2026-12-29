import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { normalizeContext } from '@earendil-works/pi-ai/utils/transcript';
import { setTimeout as delay } from 'node:timers/promises';
import { convertToLlm, SessionManager, SettingsManager } from '@earendil-works/pi-coding-agent';
import { isolateWaitReport } from '../src/pi/wait-report';
import { AgentCheckpoints } from '../src/pi/agent-checkpoints';
import type { StoredSession } from '../src/pi/catalog';
import { Collaboration } from '../src/pi/collaboration';
import { WaitLedger, waitSignalKey } from '../src/pi/wait-ledger';
import { PiHost } from '../src/pi/host';
import type { Settings } from '../src/pi/shared';
import { waitHistory, type WaitHistoryInput } from '../src/pi/wait-history';

const prior = 'PREVIOUS_PRIVATE_CONVERSATION';
const prompt = 'ORIGINAL_USER_INSTRUCTION';
const result = 'CONFIRMED_CHILD_ANSWER';
const path = 'inventory.md';
const childPrompt = 'INDEPENDENT_CHILD_ONLY';
const turn = 'root-request';
const callId = 'real-wait-call';
const marker = '[Friend · 子任务已结束]';
const content = (text: string) => [{ type: 'text', text }];
const usage = {
  input: 0, output: 0, totalTokens: 0, cacheRead: 0, cacheWrite: 0,
  cost: { input: 0, output: 0, total: 0, cacheRead: 0, cacheWrite: 0 },
};
const response = (text: string) => ({
  role: 'assistant', api: 'openai-completions', provider: 'fixture', model: 'fixture', content: content(text),
  stopReason: 'stop', timestamp: 3, usage,
});
const call = (name: string, id: string, args: object) => ({
  type: 'toolCall', name, id, arguments: args,
});
const toolUse = (...calls: object[]) => ({ ...response(''), stopReason: 'toolUse', content: calls });
const reply = (name: string, id: string, text: string, details: object = {}) => ({
  role: 'toolResult', toolName: name, toolCallId: id, isError: false, content: content(text), details, timestamp: 4,
});
const append = (log: SessionManager, value: object) =>
  log.appendMessage(value as Parameters<typeof log.appendMessage>[0]);
function entries(s: StoredSession) {
  return readFileSync(s.file!, 'utf8').trimEnd().split('\n').map(line => JSON.parse(line));
}

function fixture(t: TestContext, opts: {
  baseUrl?: string; policy?: WaitHistoryInput['policy']; batch?: number; running?: boolean; priorDelivery?: string;
} = {}) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'friend-wait-history-')));
  const worker = join(root, 'worker.mjs');
  writeFileSync(worker, `process.env.HOME=${JSON.stringify(root)};
    await import(${JSON.stringify(import.meta.resolve('tsx'))});
    await import(${JSON.stringify(new URL('../src/pi/worker.ts', import.meta.url).href)});`);
  const { baseUrl = 'https://offline.invalid', policy = 'single', batch = 1 } = opts;
  const settings: Settings = {
    permission: 'ask', defaultMode: 'followUp', webProvider: 'duckduckgo', webConfigured: false,
    profiles: [{ id: 'p', model: 'fixture', active: true, locked: false, baseUrl }],
  };
  const host = new PiHost(join(root, 'profile'), worker, {
    get: () => settings,
    model: () => {
      if (!baseUrl.startsWith('http://127.0.0.1:')) throw Error('Only the local fixture is enabled');
      return { model: 'fixture', apiKey: 'test', baseUrl, timeoutMs: 10000 };
    },
    web: () => ({ provider: 'duckduckgo' }),
  }, () => { });
  const service = new Collaboration(host);
  const checkpoints = new AgentCheckpoints(host.catalog);
  const receipts = service.reports.receipts;
  const remote: string[] = [];
  host.extension = {
    // Unit boundary: supply the approved delivery only. Coordinator/claim
    // checks run independently in the real-client interruption fixtures.
    recoveryReady: () => true,
    waitDispatch: (owner, request, _context, proof) => {
      assert.equal(proof.durableWait, 'wait-1');
      assert.equal(host.catalog.internal(request, owner), true);
    },
    tools: s => service.tools(s),
    call: async (_s, name) => { remote.push(name); throw Error('unexpected tool'); },
    childReportConsumed: (id, r, e) => receipts.reconcile(id, e, r),
  };
  t.after(async () => { service.close(); await host.close(); rmSync(root, { recursive: true, force: true }); });
  const { catalog } = host;
  function input(s: StoredSession, request: string, text: string, parent = false) {
    mkdirSync(catalog.dir(s.id), { recursive: true });
    let log = SessionManager.create(s.workspace, catalog.dir(s.id));
    s.file = log.getSessionFile();
    s.piSessionId = log.getSessionId();
    catalog.save(s);
    writeFileSync(s.file!, JSON.stringify(log.getHeader()) + '\n');
    log = SessionManager.open(s.file!, catalog.dir(s.id), s.workspace);
    log.appendThinkingLevelChange('off');
    if (parent) {
      append(log, { role: 'user', content: prior, timestamp: 1 });
      append(log, response(prior));
      if (opts.priorDelivery)
        log.appendCustomMessageEntry('forest_child_report', marker, false, opts.priorDelivery);
    }
    catalog.admit(s, { id: request, text, mode: 'followUp', attachments: [], status: 'queued' });
    const h = catalog.inputs.dispatch(s, request);
    const entry = append(log, {
      role: 'user', content: content(text), timestamp: 2, forestInput: {
        sid: s.id, piSessionId: s.piSessionId, parentId: log.getLeafId(), requestId: request,
        revision: h.inputRevision, operationId: h.inputOperation,
      }
    });
    assert.ok(catalog.mark(request, s.id, 'consumed', entry));
    return log;
  }
  const s = host.create({ title: 'wait synthetic' });
  const log = input(s, turn, prompt, true);
  const calls = Array.from({ length: batch }, (_, i) =>
    call('spawn_agent', 'spawn-' + i, { title: 'child', prompt: childPrompt, readFiles: [path] }));
  append(log, toolUse(...calls));
  const db = catalog.db;
  const children = calls.map((c, i) => {
    const request = 'child-request-' + i;
    const child = host.create({ title: 'child', parentId: s.id, workspace: s.workspace });
    child.readFiles = [path];
    const l = input(child, request, childPrompt);
    db.prepare('INSERT INTO pi_delegations(owner,child) VALUES(?,?)').run(s.id, child.id);
    checkpoints.bind(s.id, child.id, request);
    receipts.bind(s, child, request, turn);
    const file = 'physical fixture';
    writeFileSync(join(s.workspace, path), file);
    const hash = createHash('sha256').update(file).digest('hex');
    const data = { path, sha256: hash, size: Buffer.byteLength(file), offset: 0, content: file };
    append(l, toolUse(call('read', 'read-1', { path })));
    append(l, reply('read', 'read-1', JSON.stringify(data),
      { ...data, hash, file: path, tool: 'read', status: 'ok', callId: 'read-1' }));
    const finish = () => {
      const final = append(l, response(result));
      child.lastReplyId = final;
      child.status = 'idle';
      catalog.save(child);
      db.prepare("UPDATE pi_delegations SET status='idle',entry=? WHERE owner=? AND child=?").run(final, s.id, child.id);
      receipts.freeze(s.id, child, request, 'idle', final, result);
    };
    if (!opts.running) finish();
    append(log, reply('spawn_agent', c.id, JSON.stringify({ id: child.id, status: 'starting' })));
    return { child, request, finish, log: l };
  });
  const targets = children.map(c => ({ child: c.child.id, request: c.request }));
  const ids = targets.map(x => x.child);
  const name = policy === 'single' ? 'wait_agent' : 'list_agents';
  const args = policy === 'single' ? { id: ids[0] } : {
    [policy === 'any' ? 'waitForAny' : 'waitForAll']: ids, collectReady: true,
  };
  const anchor = append(log, toolUse(call(name, callId, args)));
  const x: WaitHistoryInput = { owner: s.id, turn, callId, policy, targets, collect: true, timeoutMs: policy === 'all' ? 120000 : 30000 };
  function register() {
    const w = waitHistory(host, x);
    assert.ok(w, 'actual input and wait call were not recognized');
    assert.equal(w.entry, anchor);
    assert.equal(w.state, 'open');
    return { ...x, anchor, userEntry: w.userEntry, seal: w.seal };
  }
  const cancel = () => {
    append(log, { ...reply(name, callId, '操作已取消'), isError: true });
    append(log, { ...response(''), stopReason: 'aborted', errorMessage: 'This operation was aborted', content: [] });
  };
  return { s, host, log, children, register, x, cancel, receipts, remote, db, service };
}

test('active branch and explicit child reads survive the two-entry worker shutdown tail', t => {
  const f = fixture(t, { running: true });
  const x = f.register();
  f.children[0].finish();
  f.cancel();
  assert.equal(waitHistory(f.host, x)?.state, 'open');
  assert.equal(waitHistory(f.host, f.x), undefined);
  assert.equal(waitHistory(f.host, { ...x, userEntry: undefined }), undefined);
  assert.equal(waitHistory(f.host, { ...x, timeoutMs: 120000 }), undefined);
  assert.equal(waitHistory(f.host, { ...x, seal: '0'.repeat(64) }), undefined);
  assert.equal(waitHistory(f.host, { ...x, anchor: x.userEntry }), undefined);
  assert.equal(waitHistory(f.host, { ...x, turn: 'other' }), undefined);
  assert.equal(waitHistory(f.host, { ...x, collect: false }), undefined);
  assert.equal(waitHistory(f.host, { ...x, targets: [{ ...x.targets[0], request: 'other' }] }), undefined);
});

for (const policy of ['any', 'all'] as const) test('exact ordered ' + policy + ' batch and default deadline', t => {
  const f = fixture(t, { batch: 2, policy });
  const x = f.register();
  assert.equal(waitHistory(f.host, x)?.state, 'open');
  for (const update of [
    { targets: [...x.targets].reverse() }, { targets: x.targets.slice(1) }, { collect: false },
    { policy: 'single' as const }, { timeoutMs: x.timeoutMs + 1 }, { callId: 'spawn-0' },
  ]) assert.equal(waitHistory(f.host, { ...x, ...update }), undefined);
});

test('only the actual A-reconciled native delivery can close a waiting parent', t => {
  const f = fixture(t);
  const x = f.register();
  const { child, request } = f.children[0];
  const target = f.receipts.begin(f.s.id, 'wait_agent', callId);
  const row = {
    id: child.id, requestId: request, status: 'idle', entryId: child.lastReplyId,
    summary: result, active: false, truncated: false, deliveryId: target.delivery
  };
  assert.ok(f.receipts.reserve(target, request, row));
  const check = () => waitHistory(f.host, { ...x, delivery: target.delivery });
  assert.equal(check()?.state, 'open');
  const id = append(f.log, reply('wait_agent', callId, JSON.stringify(row)));
  assert.equal(check(), undefined);
  f.receipts.reconcile(f.s.id, id);
  assert.equal(check()?.state, 'received');
  assert.equal(waitHistory(f.host, { ...x, delivery: 'different' }), undefined);
  append(f.log, response('native answer'));
  f.log.appendUsage('delivery-review', 'fixture', 'fixture', usage);
  assert.equal(check()?.state, 'received');
  append(f.log, reply('wait_agent', callId, JSON.stringify(row)));
  assert.equal(check(), undefined);
});

async function service(t: TestContext, response: 'ok' | '502' | 'tool') {
  const requests: { tools?: unknown[], messages: { content: unknown, role: string }[] }[] = [];
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const part of req) raw += part;
    const body = JSON.parse(raw);
    requests.push(body);
    if (response === '502' && requests.length === 1) {
      res.writeHead(502, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Bad Gateway', type: 'server_error' } }));
      return;
    }
    const tool = response === 'tool' && requests.length === 1;
    const delta = tool ? {
      role: 'assistant', tool_calls: [{
        type: 'function', id: 'fake', index: 0,
        function: { name: 'spawn_agent', arguments: JSON.stringify({ title: 'fake', prompt: 'do not execute' }) }
      }]
    } :
      { role: 'assistant', content: 'single final' };
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    for (const [part, reason] of [[delta, null], [{}, tool ? 'tool_calls' : 'stop']]) {
      res.write('data: ' + JSON.stringify({ id: 'local', model: 'fixture', choices: [{ index: 0, delta: part, finish_reason: reason }] }) + '\n\n');
    }
    res.end('data: [DONE]\n\n');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  return { baseUrl: 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/v1/chat/completions', requests };
}

async function settled(s: StoredSession) {
  const deadline = Date.now() + 18000;
  while (['starting', 'running', 'waiting'].includes(s.status) && Date.now() < deadline) await delay(20);
  assert.ok(!['starting', 'running', 'waiting'].includes(s.status), 'waiting too long');
}

// Host authority/ledger checks are exercised by the coordinator suite. Inject
// the verified, host-only message at the existing admission boundary here so
// the worker, actual command handoff, SDK and HTTP adapter remain unmodified.
function dispatch(f: ReturnType<typeof fixture>, x: ReturnType<typeof f.register>, id: string, change: object = {}) {
  const context = JSON.stringify(f.children.map(({ child }) => ({
    id: child.id, status: 'idle', entryId: child.lastReplyId, summary: result, truncated: false,
  })));
  Reflect.get(f.host, 'admitInput').call(f.host, f.s, marker, [], {
    type: 'send', id, mode: 'followUp', text: marker, context, childReport: true, durableWait: 'wait-1',
    durableUserEntry: x.userEntry, durableAnchor: x.anchor, durableSeal: x.seal, ...change,
  }, true);
}

for (const mode of ['ok', 'cancelled', '502', 'tool'] as const)
  test('actual Pi sends only the current user and one frozen report: ' + mode, async t => {
    const { baseUrl, requests } = await service(t, mode === 'cancelled' ? 'ok' : mode);
    const f = fixture(t, { baseUrl });
    const x = f.register();
    if (mode === 'cancelled') f.cancel();
    const start = readFileSync(f.s.file!, 'utf8');
    const target = f.receipts.begin(f.s.id, 'report');
    const { child, request } = f.children[0];
    assert.ok(f.receipts.reserve(target, request, { id: child.id, entryId: child.lastReplyId, status: 'idle' }));
    dispatch(f, x, target.delivery);
    await settled(f.s);
    assert.equal(requests.length, 1, JSON.stringify({ status: f.s.status, error: f.s.error }));
    const [wire] = requests;
    assert.equal(wire.tools?.length ?? 0, 0);
    assert.deepEqual(wire.messages.map(x => x.role), ['system', 'user', 'user']);
    assert.equal(wire.messages[1].content, prompt);
    const raw = JSON.stringify(wire);
    for (const item of [prior, marker, childPrompt, callId, target.delivery, 'wait_agent', 'spawn_agent', '操作已取消',
      'No result provided', 'forestInput', f.s.workspace]) assert.ok(!raw.includes(item), item);
    assert.equal(raw.split(result).length, 2);
    assert.deepEqual(f.remote, []);
    const end = readFileSync(f.s.file!, 'utf8');
    assert.ok(end.startsWith(start));
    assert.equal(end.includes(result), false);
    const appended = entries(f.s).slice(start.trimEnd().split('\n').length);
    const events = appended.filter(e => e.type === 'custom_message');
    assert.equal(events.length, 1);
    assert.equal(events[0].details, target.delivery);
    assert.equal(events[0].customType, 'forest_child_report');
    assert.equal(events[0].display, false);
    const receipt = f.db.prepare('SELECT phase,parent_entry FROM pi_child_receipts WHERE request=?').get(request);
    assert.equal(receipt?.parent_entry, events[0].id);
    assert.equal(receipt?.phase, 'received');
    if (mode === 'ok' || mode === 'cancelled') {
      assert.equal(f.s.status, 'idle', f.s.error);
      assert.equal(waitHistory(f.host, { ...x, delivery: target.delivery })?.state, 'received');
      assert.equal(appended.filter(e => e.message?.stopReason === 'stop').length, 1);
      assert.equal(appended.filter(e => e.message?.role === 'toolResult').length, 0);
    } else {
      assert.equal(appended.filter(e => e.message?.stopReason === 'stop').length, 0);
      assert.equal(f.s.status, 'failed');
    }
  });

for (const attack of ['seal', 'replay', 'truncated', 'partial', 'file', 'closed', 'unclaimed'] as const)
  test('delivery rejects ' + attack + ' before provider or internal consumption', async t => {
    const { baseUrl, requests } = await service(t, 'ok');
    const id = 'delivery-1';
    const f = fixture(t, { baseUrl, priorDelivery: attack === 'replay' ? id : undefined });
    const x = f.register();
    const change = attack === 'seal' ? { durableSeal: '1'.repeat(64) } : attack === 'truncated' ? {
      context: JSON.stringify([{ id: x.targets[0].child, status: 'idle', summary: 'incomplete', entryId: 'e', truncated: true }]),
    } : attack === 'partial' ? { durableAnchor: undefined } : {};
    if (attack === 'file') {
      copyFileSync(f.s.file!, f.s.file! + '.copy');
      renameSync(f.s.file! + '.copy', f.s.file!);
    }
    if (attack === 'closed') f.host.extension.recoveryReady = () => false;
    if (attack === 'unclaimed') f.host.extension.waitDispatch = undefined;
    dispatch(f, x, id, change);
    await settled(f.s);
    assert.equal(requests.length, 0);
    assert.equal(f.db.prepare('SELECT entry_id FROM assistant_events WHERE request_id=?').get(id)?.entry_id, null);
    assert.equal(entries(f.s).filter(e => e.details === id).length, attack === 'replay' ? 1 : 0);
    const blockedBeforePost = ['partial', 'closed', 'unclaimed'].includes(attack);
    assert.equal(f.s.status, blockedBeforePost ? 'interrupted' : 'failed');
    if (blockedBeforePost)
      assert.equal(f.db.prepare('SELECT phase FROM pi_input_handoffs WHERE request_id=?').get(id)?.phase, 'admitted');
  });

function changeEntry(s: StoredSession, update: (rows: ReturnType<typeof entries>) => void) {
  const rows = entries(s);
  update(rows);
  writeFileSync(s.file!, rows.map(e => JSON.stringify(e) + '\n').join(''));
}

for (const attack of ['new user', 'unknown suffix', 'user stamp', 'incorrect parent entry', 'hidden branch',
  'same text replacement', 'wrong operation', 'duplicate request', 'cancelled', 'internal', 'scope', 'wrong call',
  'timeout', 'read-only lookup', 'unrelated spawn', 'write step', 'half cancellation', 'wrong cancellation',
  'nonempty abort', 'missing A', 'wrong subtask', 'unconfirmed command', 'no read', 'mismatched read version',
  'mismatched read payload', 'wrong child input', 'edited answer', 'later child request', 'missing child binding',
  'old workspace', 'child write'] as const)
  test('no history grant for ' + attack, t => {
    const f = fixture(t);
    const x = f.register();
    const { child, request } = f.children[0];
    const atUser = (mutate: (m: Record<string, any>) => void) => changeEntry(f.s, rows => {
      mutate(rows.find(e => e.id === x.userEntry).message);
    });
    const atRead = (mutate: (row: Record<string, any>) => void) => changeEntry(child, rows => {
      mutate(rows.find(e => e.message?.toolName === 'read').message);
    });
    switch (attack) {
      case 'new user': append(f.log, { role: 'user', content: prompt, timestamp: 9 }); break;
      case 'unknown suffix': f.log.appendCustomMessageEntry('fake', marker, false, 'unknown'); break;
      case 'user stamp': atUser(m => m.forestInput.sid = 'different'); break;
      case 'incorrect parent entry': atUser(m => m.forestInput.parentId = null); break;
      case 'hidden branch': changeEntry(f.s, rows => {
        const user = rows.find(e => e.id === x.userEntry);
        rows.splice(-1, 0, { ...user, id: 'forked', parentId: user.id });
      }); break;
      case 'same text replacement': changeEntry(f.s, rows => rows[1].timestamp = 'changed'); break;
      case 'wrong operation': f.db.prepare("UPDATE pi_input_handoffs SET operation_id='other' WHERE request_id=?").run(turn); break;
      case 'duplicate request': changeEntry(f.s, rows => {
        rows.find(e => e.message?.role === 'user').message.forestInput = rows.find(e => e.id === x.userEntry).message.forestInput;
      }); break;
      case 'cancelled': atUser(m => m.forestInput.cancelled = true); break;
      case 'internal': atUser(m => m.forestTrace = { internal: true }); break;
      case 'scope': child.readFiles = ['different.md']; break;
      case 'wrong call': changeEntry(f.s, rows => rows.at(-1).message.content[0].id = 'not-this-call'); break;
      case 'timeout': append(f.log, reply('wait_agent', callId, JSON.stringify({ active: true }))); break;
      case 'read-only lookup': changeEntry(f.s, rows => rows.at(-1).message.content[0].arguments.readOnly = true); break;
      case 'unrelated spawn': changeEntry(f.s, rows => {
        rows.find(e => e.message?.toolName === 'spawn_agent').message.content = content('{"id":"another"}');
      }); break;
      case 'write step': changeEntry(f.s, rows => {
        rows.find(e => e.message?.toolName === 'spawn_agent').message.toolName = 'write';
      }); break;
      case 'half cancellation': append(f.log, { ...reply('wait_agent', callId, '操作已取消'), isError: true }); break;
      case 'wrong cancellation': f.cancel(); changeEntry(f.s, rows => rows.at(-2).message.toolCallId = 'other'); break;
      case 'nonempty abort': f.cancel(); changeEntry(f.s, rows => rows.at(-1).message.content = content('partial')); break;
      case 'missing A': f.db.prepare('DELETE FROM pi_child_receipts WHERE request=?').run(request); break;
      case 'wrong subtask': f.db.prepare("UPDATE pi_agent_checkpoints SET request='later' WHERE child=?").run(child.id); break;
      case 'unconfirmed command': f.db.prepare("UPDATE commands SET state='uncertain' WHERE id=?").run(turn); break;
      case 'no read': changeEntry(child, rows => {
        rows.at(-1).parentId = rows.at(-4).id;
        rows.splice(-3, 2);
      }); break;
      case 'mismatched read version': atRead(m => m.details.sha256 = 'f'.repeat(64)); break;
      case 'mismatched read payload': atRead(m => m.details.content = 'substitution'); break;
      case 'wrong child input': changeEntry(child, rows => {
        rows.find(e => e.message?.role === 'user').message.content = content('different');
      }); break;
      case 'edited answer': changeEntry(child, rows => rows.at(-1).message.content = content('changed')); break;
      case 'later child request': f.host.catalog.admit(child, { id: 'new', text: 'another', mode: 'followUp', attachments: [], status: 'queued' }); break;
      case 'missing child binding': f.db.prepare('UPDATE pi_input_handoffs SET binding=NULL WHERE sid=?').run(child.id); break;
      case 'old workspace': f.s.priorEntryIds = [x.userEntry]; break;
      case 'child write': changeEntry(child, rows => {
        rows.find(e => e.message?.role === 'assistant').message.content[0].name = 'write';
      }); break;
    }
    assert.equal(waitHistory(f.host, x), undefined);
    if (!['same text replacement', 'half cancellation', 'wrong cancellation', 'nonempty abort'].includes(attack))
      assert.equal(waitHistory(f.host, f.x), undefined);
  });

test('ordinary tools and HTTP retry settings are restored after one restricted summary', async t => {
  const { baseUrl, requests } = await service(t, '502');
  const f = fixture(t, { baseUrl });
  const x = f.register();
  dispatch(f, x, 'restricted-first');
  await settled(f.s);
  assert.equal(requests.length, 1);
  assert.equal(f.s.status, 'failed');
  // Make the next ordinary request see the same initial 502.
  requests.length = 0;
  f.host.send({ type: 'send', id: f.s.id, text: 'NEW_ORDINARY_USER', mode: 'followUp' });
  await settled(f.s);
  assert.equal(f.s.status, 'idle', f.s.error);
  assert.equal(requests.length, 2);
  for (const r of requests) {
    assert.ok(r.tools?.length);
    assert.ok(JSON.stringify(r).includes('NEW_ORDINARY_USER'));
    assert.ok(!JSON.stringify(r).includes(result));
  }
});

for (const scenario of ['any', 'all', 'duplicate', 'oversize', 'unrelated', 'wrong-scope'] as const)
  test('recovered batch projects only the intended complete replies: ' + scenario, async t => {
    const { baseUrl, requests } = await service(t, 'ok');
    const policy = scenario === 'any' ? 'any' : 'all';
    const f = fixture(t, { baseUrl, policy, batch: 2 });
    const x = f.register();
    f.cancel();
    const target = f.receipts.begin(f.s.id, 'report');
    const selected = f.children.slice(0, policy === 'any' ? 1 : 2);
    const items = selected.map(({ child, request }) => {
      assert.ok(f.receipts.reserve(target, request, { id: child.id, entryId: child.lastReplyId, status: 'idle' }));
      return { id: child.id, status: 'idle', entryId: child.lastReplyId, summary: result, truncated: false };
    });
    if (scenario === 'duplicate') items[1] = items[0];
    if (scenario === 'oversize') for (const row of items) row.summary = 'x'.repeat(9001);
    if (scenario === 'unrelated') items[1].id = 'unrelated-child';
    if (scenario === 'wrong-scope') items[0].status = 'failed';
    dispatch(f, x, target.delivery, { context: JSON.stringify(items) });
    await settled(f.s);
    if (scenario === 'all' || scenario === 'any') {
      assert.equal(requests.length, 1, f.s.error);
      assert.deepEqual(JSON.parse(String(requests[0].messages.at(-1)?.content)), items);
      assert.equal(waitHistory(f.host, { ...x, delivery: target.delivery })?.state, 'received');
    } else {
      assert.equal(requests.length, 0);
      assert.equal(f.s.status, 'failed');
      assert.ok(f.db.prepare('SELECT phase FROM pi_child_receipts').all().every(row => row.phase === 'reserved'));
    }
  });

function groupCut(t:TestContext,policy:'any'|'all',winner:number) {
  const f=fixture(t,{batch:2,policy,running:true});
  f.s.status='running';
  f.host.catalog.save(f.s);
  f.host.currentRequestId=()=>turn;
  for(const {child} of f.children){
    child.status='running';
    f.host.catalog.save(child);
  }
  const input=f.register();
  const record=f.service.waits.register(f.s.id,callId,policy,true,
    new Map(input.targets.map(x=>[x.child,x.request])),input.timeoutMs);
  assert.equal(record?.state,'waiting');
  f.children[winner].finish();
  const peer=f.children[1-winner];
  peer.child.status='interrupted';
  f.host.catalog.save(peer.child);
  f.db.prepare("UPDATE pi_delegations SET status='interrupted' WHERE child=?").run(peer.child.id);
  f.s.status='interrupted';
  f.host.catalog.save(f.s);
  f.cancel();
  return {f,input,record:record!,peer};
}

for(const policy of ['any','all']as const)for(const winner of [0,1])
  test('C03 one frozen result before a host crash, peer has no signal: '+policy+' '+winner,t=>{
    const {f,record,peer}=groupCut(t,policy,winner);
    const after=f.service.waits.read(record,new AbortController().signal);
    assert.equal(after.state,policy==='any'?'ready':'interrupted');
    assert.deepEqual(after.ready,[f.children[winner].child.id]);
    assert.equal(after.authorized,false);
    assert.equal(after.admission,'none');
    assert.equal(f.db.prepare('SELECT phase FROM pi_child_receipts WHERE request=?').get(peer.request)?.phase,'running');
    assert.equal(f.db.prepare('SELECT count(*) AS n FROM assistant_events').get()?.n,0);
  });

test('C03 permission to ignore a disconnected peer is limited to the proven ANY delivery',t=>{
  const {f,input,record,peer}=groupCut(t,'any',0);
  // Use a fresh, explicitly authorized historical fixture in place of the
  // live tool's unapproved registration. Preserve its input and child rows.
  f.db.prepare('DELETE FROM pi_waits WHERE id=?').run(record.id);
  const ledger=new WaitLedger(f.db);
  const w=ledger.register({...record,authorized:true});
  const winner=w.targets[0];
  const after=ledger.settle(w.id,{...winner,source:'child',key:waitSignalKey(w.id,winner),
    scope:w.scope,status:'idle',at:Date.now(),ref:'5'.repeat(64)},Date.now()).record!;
  assert.ok(after.delivery);
  const proof={...input,delivery:after.delivery};
  assert.equal(waitHistory(f.host,proof)?.state,'open');
  assert.equal(waitHistory(f.host,{...input,delivery:'other'}),undefined);
  assert.equal(waitHistory(f.host,input),undefined);
  f.db.prepare("UPDATE pi_delegations SET status='failed' WHERE child=?").run(peer.child.id);
  assert.equal(waitHistory(f.host,proof),undefined);
  f.db.prepare("UPDATE pi_delegations SET status='interrupted' WHERE child=?").run(peer.child.id);
  f.db.prepare("UPDATE pi_child_receipts SET invalidated=1 WHERE request=?").run(peer.request);
  assert.equal(waitHistory(f.host,proof),undefined);
});

// Inject failures through the small public settings interface, keeping Pi itself
// untouched. Seals, persisted entries and report authentication use the real files.
function reportScope(t: TestContext) {
  const f = fixture(t);
  const x = f.register();
  const id = 'isolated-delivery';
  const settingsManager = SettingsManager.inMemory({ cacheWarming: 'streaming' }, { projectTrusted: false });
  const session = {
    settingsManager, sessionManager: f.log, getActiveToolNames: () => [],
    autoCompactionEnabled: true, autoRetryEnabled: true,
    setAutoCompactionEnabled(value: boolean) { this.autoCompactionEnabled = value; },
    setAutoRetryEnabled(value: boolean) {
      this.autoRetryEnabled = value;
      if (value === this.failOnRetry) throw Error('synthetic setter failure');
    },
    setCacheWarmingMode: settingsManager.setCacheWarmingMode.bind(settingsManager),
    failOnRetry: undefined as boolean | undefined,
  };
  const begin = () => isolateWaitReport(session, f.s.id, {
    type: 'send', id, mode: 'followUp', text: marker, childReport: true, internal: true,
    durableWait: 'wait-1', durableUserEntry: x.userEntry, durableAnchor: x.anchor, durableSeal: x.seal,
    context: JSON.stringify(f.children.map(({ child }) => ({
      id: child.id, status: 'idle', entryId: child.lastReplyId, summary: result, truncated: false,
    }))),
  });
  const state = () => [session.autoCompactionEnabled, session.autoRetryEnabled, settingsManager.getCacheWarmingMode()];
  const prepare = (scope: ReturnType<typeof begin>) => {
    const entry = f.log.appendCustomMessageEntry('forest_child_report', marker, false, id);
    const message = { role: 'custom', timestamp: 7, customType: 'forest_child_report', display: false,
      details: id, content: marker } as const;
    scope.acknowledge(entry, message);
    const { messages, beforeStream } = scope.project([message]);
    return { context: normalizeContext({ messages: convertToLlm(messages) }), beforeStream };
  };
  return { session, state, begin, prepare };
}

test('concurrent wait reports isolate their settings and reject same-session reentry and stale cleanup', t => {
  const a = reportScope(t), b = reportScope(t);
  const first = a.begin(), other = b.begin();
  assert.deepEqual(a.state(), [false, false, 'off']);
  assert.throws(a.begin, /汇总来源已变化/);
  first.restore();
  assert.deepEqual(a.state(), [true, true, 'streaming']);
  assert.deepEqual(b.state(), [false, false, 'off']);
  const next = a.begin();
  first.restore();
  assert.deepEqual(a.state(), [false, false, 'off']);
  next.restore();
  other.restore();
  assert.deepEqual(b.state(), [true, true, 'streaming']);
});

test('a throwing wait setting rolls back remaining settings and releases the session on setup and cleanup', t => {
  const f = reportScope(t);
  f.session.failOnRetry = false;
  assert.throws(f.begin, /synthetic setter failure/);
  assert.deepEqual(f.state(), [true, true, 'streaming']);
  f.session.failOnRetry = true;
  const scope = f.begin();
  assert.throws(scope.restore, /synthetic setter failure/);
  assert.deepEqual(f.state(), [true, true, 'streaming']);
  f.session.failOnRetry = undefined;
  f.session.autoRetryEnabled = f.session.autoCompactionEnabled = false;
  f.begin().restore();
  assert.deepEqual(f.state(), [false, false, 'streaming']);
});

for (const phase of ['changed', 'cancelled', 'restored', 'replayed']) {
  test('wait report limits the final transport when ' + phase, async t => {
    const f = reportScope(t);
    const scope = f.begin();
    const { context, beforeStream } = f.prepare(scope);
    const controller = new AbortController();
    let count = 0;
    const options = { sessionId: 'old-session', signal: controller.signal,
      fetch: async () => { count++; return new Response('fixture'); } };
    if (phase === 'changed') {
      context.messages.push({ role: 'user', content: prior, timestamp: 8 });
      assert.throws(() => beforeStream(context, options), /汇总来源已变化/);
    } else {
      const guarded = beforeStream(context, options);
      assert.ok(guarded?.fetch);
      assert.equal(guarded.sessionId, undefined);
      assert.equal(guarded.disableContinuation, true);
      assert.equal(guarded.cacheRetention, 'none');
      assert.equal(guarded.maxRetries, 0);
      if (phase === 'restored') scope.restore();
      if (phase === 'cancelled') controller.abort();
      if (phase === 'replayed') await guarded.fetch('https://fixture.invalid');
      await assert.rejects(guarded.fetch('https://fixture.invalid'), /汇总来源已变化|aborted/);
    }
    scope.restore();
    assert.equal(count, phase === 'replayed' ? 1 : 0);
    assert.deepEqual(f.state(), [true, true, 'streaming']);
  });
}
