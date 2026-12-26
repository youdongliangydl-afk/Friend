import assert from 'node:assert/strict';
import type { ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { installReviewUsage } from '../src/pi/review-usage';
import { PiHost } from '../src/pi/host';

type Step = number | { input?: number; output?: number; cache?: number; content?: string; hold?: boolean; gate?: Promise<void> };

async function fixture(t: TestContext, steps: Step[], options: {
  compression?: boolean; advisor?: boolean; small?: boolean;
} = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'friend-usage-proof-')));
  const workspace = join(root, 'project');
  mkdirSync(workspace);
  const worker = join(root, 'worker.mjs');
  writeFileSync(worker, `import ${JSON.stringify(import.meta.resolve('tsx/esm'))}; await import(${JSON.stringify(
    new URL('../src/pi/worker.ts', import.meta.url).href,
  )});`);
  const received: { status: number; channel: string; knownTokens?: number }[] = [];
  const server = createServer(async (req, res) => {
    const channel = /^\/(primary|compression|advisor)\/v1\/chat\/completions$/.exec(req.url ?? '')?.[1];
    if (!channel) return res.writeHead(404).end();
    for await (const _ of req) { /* never log credentials, prompts or provider payloads */ }
    const step = steps.shift() ?? {};
    if (typeof step === 'number') {
      received.push({ channel, status: step });
      res.writeHead(step, { 'content-type': 'application/json', ...(step === 429 && { 'retry-after': '60' }) });
      return res.end(JSON.stringify({ error: { message: step + ' Bad Gateway' } }));
    }
    const usage = step.input === undefined ? undefined : {
      prompt_tokens: step.input, completion_tokens: step.output ?? 3,
      prompt_tokens_details: { cached_tokens: step.cache ?? 0 },
    };
    received.push({ channel, status: 200, knownTokens: usage && usage.prompt_tokens + usage.completion_tokens });
    if (step.gate) await step.gate;
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const write = (choice: object) => res.write('data: ' + JSON.stringify({
      id: 'fixture', model: 'usage-test', choices: [{ index: 0, ...choice }],
    }) + '\n\n');
    write({ delta: { role: 'assistant', content: step.content ?? 'fixture complete' }, finish_reason: null });
    if (step.hold) return;
    write({ delta: {}, finish_reason: 'stop' });
    if (usage) res.write('data: ' + JSON.stringify({ id: 'fixture', model: 'usage-test', choices: [], usage }) + '\n\n');
    res.end('data: [DONE]\n\n');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  const profiles = ['primary', 'compression', 'advisor'].map(id => ({
    id, model: 'usage-test', baseUrl: base + '/' + id + '/v1/chat/completions',
    active: id === 'primary', locked: false,
  }));
  const make = () => new PiHost(join(root, 'profile'), worker, {
    get: () => ({
      profiles,
      desktop: {
        compressionProfileId: options.compression ? 'compression' : '',
        advisorEnabled: !!options.advisor, advisorProfileId: options.advisor ? 'advisor' : '',
        advisorMode: 'steps', advisorSteps: 1, advisorTimeoutSeconds: 10,
      },
      defaultMode: 'steer', permission: 'ask', webProvider: 'duckduckgo', webConfigured: false,
    }),
    model: (profileId = 'primary') => ({
      model: 'usage-test', baseUrl: profiles.find(p => p.id === profileId)!.baseUrl,
      apiKey: 'synthetic-never-persist-this-key',
      contextWindow: options.small && profileId === 'primary' ? 16384 : 128000, maxOutputTokens: 1024,
    }),
    web: () => ({ provider: 'duckduckgo' }),
  }, () => {});
  let host = make();
  installReviewUsage(host.catalog.db);
  const owner = host.create({ kind: 'assistant', workspace, title: 'synthetic' }).id;
  t.after(async () => {
    await host.close();
    server.closeAllConnections();
    server.close();
    rmSync(root, { recursive: true, force: true });
  });
  return {
    get host() { return host; }, owner, workspace, received,
    async restart() { await host.close(); host = make(); },
    async send(requestId: string, opt: { sid?: string; text?: string; review?: boolean } = {}) {
      const id = opt.sid ?? owner;
      host.send({ type: 'send', id, requestId, text: opt.text ?? 'synthetic request no user content' },
        undefined, !!opt.review, undefined, undefined, undefined, !!opt.review, !!opt.review);
      for (let i = 0; i < 1200; i++) {
        const s = host.catalog.get(id);
        if (!['running', 'starting', 'waiting'].includes(s.status)) return s.status;
        await delay(20);
      }
      throw Error('local fixture timed out');
    },
    summary(requestId: string) {
      return host.reviewUsage.summarize(owner, requestId);
    },
  };
}

test('B06 three real provider attempts for consecutive 502s stay distinct from one business intent after two restarts', async t => {
  const f = await fixture(t, [502, 502, 502]);
  const id = 'synthetic-first-delegation';
  const status = await f.send(id);
  const totals = [f.summary(id)];
  for (let i = 0; i < 2; i++) {
    await f.restart();
    f.host.view(f.owner);
    f.host.view(f.owner);
    totals.push(f.summary(id));
  }
  t.diagnostic(JSON.stringify({ status, received: f.received, totals }));
  assert.equal(f.received.length, 3);
  for (const summary of totals) {
    assert.equal(summary?.requests, 3);
    assert.equal(summary.transportRetries, 2);
    assert.equal(summary.missingUsage, 3);
    assert.equal(summary.knownTokens, 0);
    assert.ok(summary.elapsedMs > 0);
    assert.deepEqual(summary, totals[0]);
  }
});

test('B06 known cache tokens are counted exactly once, absent usage stays unknown and new input is isolated', async t => {
  const f = await fixture(t, [502, 502, { input: 101, output: 4, cache: 77 }, {}]);
  const id = 'synthetic-first-delegation', next = 'synthetic-new-delegation';
  assert.equal(await f.send(id), 'idle');
  assert.equal(await f.send(next), 'idle');
  const summary = f.summary(id);
  const separate = f.summary(next);
  t.diagnostic(JSON.stringify({ received: f.received, summary, separate }));
  assert.equal(f.received.length, 4);
  assert.equal(summary?.requests, 3);
  assert.equal(summary.transportRetries, 2);
  assert.equal(summary.knownTokens, 105);
  assert.equal(summary.missingUsage, 2);
  assert.equal(separate.requests, 1);
  assert.equal(separate.missingUsage, 1);
  assert.equal(separate.knownTokens, 0);
  assert.equal(separate.transportRetries, 0);
});

test('B06 one delegation accounts for host, Work, child and restricted review without sending accounting fields', async t => {
  const f = await fixture(t, [{ input: 7 }, { input: 11 }, { input: 13 }, { input: 17 }]);
  const work = f.host.create({ kind: 'task', taskId: 'task', workspace: f.workspace }).id;
  const child = f.host.create({ kind: 'chat', parentId: work, workspace: f.workspace }).id;
  const delegationId = 'direct-message';
  const assignment = { owner: f.owner, delegationId, taskId: 'task', runId: 'original-run' };
  f.host.extension = {
    reviewUsageBinding: s => s.id === work ? { ...assignment, role: 'work' } :
      s.id === child ? { ...assignment, role: 'child' } : undefined,
    isDelegatedChild: s => s.id === child,
  };
  assert.equal(await f.send(delegationId), 'idle');
  assert.equal(await f.send('work-message', { sid: work }), 'idle');
  assert.equal(await f.send('child-message', { sid: child }), 'idle');
  assert.equal(f.host.reviewUsage.bind(f.owner, 'recheck', { ...assignment, role: 'review', attemptId: 'attempt' }), true);
  assert.equal(await f.send('recheck', { review: true }), 'idle');
  const db = f.host.catalog.db;
  const roles = db.prepare(`SELECT b.role, b.task_id, b.run_id, b.attempt_id, u.source, u.tokens
    FROM pi_review_usage u JOIN pi_review_usage_bindings b USING(sid,request_id) ORDER BY u.rowid`).all();
  const summary = f.summary(delegationId);
  t.diagnostic(JSON.stringify({ received: f.received, roles, summary }));
  assert.deepEqual(roles.map(r => r.role), ['main', 'work', 'child', 'review']);
  assert.deepEqual(roles.map(r => r.run_id), [null, 'original-run', 'original-run', 'original-run']);
  assert.equal(roles[3].attempt_id, 'attempt');
  assert.equal(summary.requests, 4);
  assert.equal(summary.transportRetries, 0);
  assert.equal(summary.knownTokens, 60);
  assert.equal(summary.missingUsage, 0);
  const rows = db.prepare('SELECT * FROM pi_review_usage').all();
  assert.doesNotMatch(JSON.stringify(rows), /synthetic request|persist-this-key|fixture complete|\/v1\//);
  for (let i = 0; i < 2; i++) {
    await f.restart();
    assert.deepEqual(f.summary(delegationId), summary);
    assert.equal(f.received.length, 4);
  }
});

test('B06 an actual SIGKILL with only a partial stream persists one request, two cold starts never invent usage', async t => {
  const f = await fixture(t, [{ hold: true }]);
  const request = 'interrupted';
  const waiting = f.send(request);
  for (let i = 0; i < 400 && (!f.received.length || !f.summary(request).requests); i++) await delay(20);
  const runner = Reflect.get(f.host, 'live').get(f.owner) as { child: ChildProcess };
  assert.equal(f.received.length, 1);
  assert.equal(f.summary(request).requests, 1);
  assert.ok(runner.child.kill('SIGKILL'));
  assert.equal(await waiting, 'interrupted');
  const observed = f.summary(request);
  assert.equal(observed.missingUsage, 1);
  assert.equal(observed.knownTokens, 0);
  for (let i = 0; i < 2; i++) {
    await f.restart();
    f.host.view(f.owner);
    assert.deepEqual(f.summary(request), observed);
    assert.equal(f.received.length, 1);
  }
  t.diagnostic(JSON.stringify({ fault: 'SIGKILL after first response fragment', observed, restarts: 2 }));
});

for (const independent of [false, true]) {
  test('B06 automatically accounts for ' + (independent ? 'configured' : 'primary') + ' compaction exactly once', async t => {
    const f = await fixture(t, [{}, { input: 15500 }, { input: 83, output: 7 }], { compression: independent, small: true });
    assert.equal(await f.send('short', { text: 'first '.repeat(3500) }), 'idle');
    assert.equal(await f.send('threshold', { text: 'recent '.repeat(3000) }), 'idle');
    const entries = f.host.catalog.db.prepare(
      'SELECT request_id,source,tokens FROM pi_review_usage ORDER BY rowid',
    ).all();
    t.diagnostic(JSON.stringify({ received: f.received, entries, summary: f.summary('threshold') }));
    assert.deepEqual(entries.map(r => r.source), ['agent', 'agent', 'compression']);
    assert.equal(f.received.length, 3);
    assert.equal(f.received.at(-1)?.channel, independent ? 'compression' : 'primary');
    assert.equal(f.summary('short').requests, 1);
    assert.equal(f.summary('threshold').requests, 2);
    assert.equal(f.summary('threshold').knownTokens, 15593);
    assert.equal(f.summary('threshold').missingUsage, 0);
  });
}

test('B06 separate advisor requests keep the original command binding and do not double count Pi usage', async t => {
  const f = await fixture(t, [{ input: 22 }, { input: 11, content: '{"status":"clear"}' }], { advisor: true });
  const sid = f.host.create({ kind: 'chat', workspace: f.workspace }).id;
  const owner = f.owner, delegationId = 'advisor-parent';
  f.host.extension = {
    reviewUsageBinding: s => s.id === sid
      ? { owner, delegationId, role: 'work', taskId: 'task', runId: 'run' } : undefined,
  };
  assert.equal(await f.send('advisor-input', { sid }), 'idle');
  const summary = f.summary(delegationId);
  const sources = f.host.catalog.db.prepare('SELECT source,tokens FROM pi_review_usage ORDER BY rowid').all();
  t.diagnostic(JSON.stringify({ received: f.received, sources, summary }));
  assert.deepEqual(sources.map(x => x.source), ['agent', 'advisor']);
  assert.deepEqual(f.received.map(x => x.channel), ['primary', 'advisor']);
  assert.equal(summary.requests, 2);
  assert.equal(summary.knownTokens, 39);
  assert.equal(summary.transportRetries, 0);
});

test('B06 a refused configured summary and its primary fallback are both counted, without inventing a Pi retry', async t => {
  const f = await fixture(t, [{}, {}, { input: 83, output: 7 }, { input: 31, output: 2 }], { compression: true, small: true });
  assert.equal(await f.send('short'), 'idle');
  // The retained message exceeds this model's window even after the independent summary.
  assert.equal(await f.send('large', { text: 'threshold context '.repeat(6000) }), 'idle');
  const entries = f.host.catalog.db.prepare('SELECT request_id,source,tokens FROM pi_review_usage ORDER BY rowid').all();
  const summary = f.summary('large');
  t.diagnostic(JSON.stringify({ received: f.received, entries, summary }));
  assert.deepEqual(f.received.map(r => r.channel), ['primary', 'primary', 'compression', 'primary']);
  assert.deepEqual(entries.map(r => r.source), ['agent', 'agent', 'compression', 'compression']);
  assert.equal(summary.requests, 3);
  assert.equal(summary.knownTokens, 123);
  assert.equal(summary.missingUsage, 1);
  assert.equal(summary.transportRetries, 0);
});

test('B06 actual primary compression 502 retries are tagged independently of normal agent requests', async t => {
  const f = await fixture(t, [{}, { input: 15500 }, 502, 502, { input: 83, output: 7 }], { small: true });
  assert.equal(await f.send('first', { text: 'first '.repeat(3500) }), 'idle');
  assert.equal(await f.send('retry', { text: 'recent '.repeat(3000) }), 'idle');
  const entries = f.host.catalog.db.prepare(
    'SELECT request_id,source,transport_retry,http_status FROM pi_review_usage ORDER BY rowid',
  ).all();
  const summary = f.summary('retry');
  t.diagnostic(JSON.stringify({ received: f.received, entries, summary }));
  assert.equal(summary.requests, 4);
  assert.equal(summary.transportRetries, 2);
  assert.equal(summary.knownTokens, 15593);
  assert.equal(summary.missingUsage, 2);
  assert.deepEqual(entries.map(r => r.source), ['agent', 'agent', 'compression', 'compression', 'compression']);
});

test('B06 quota continuation uses the original input binding, not a fresh user turn or transport retry', async t => {
  const f = await fixture(t, [429, 429, 429, { input: 21, output: 9 }]);
  const requestId = 'quota-user';
  assert.equal(await f.send(requestId), 'interrupted');
  const first = f.summary(requestId);
  assert.equal(first.requests, 3);
  assert.equal(first.transportRetries, 2);
  assert.equal(first.missingUsage, 3);
  await f.restart();
  assert.ok(f.host.catalog.get(f.owner).quota);
  f.host.resumeQuota(f.owner);
  for (let i = 0; i < 500 && f.host.catalog.get(f.owner).status !== 'idle'; i++) await delay(20);
  const after = f.summary(requestId);
  t.diagnostic(JSON.stringify({ received: f.received, first, after }));
  assert.equal(f.host.catalog.get(f.owner).status, 'idle');
  assert.equal(after.requests, 4);
  assert.equal(after.transportRetries, 2);
  assert.equal(after.knownTokens, 30);
  assert.equal(after.missingUsage, 3);
  assert.equal(f.host.catalog.db.prepare('SELECT COUNT(*) AS n FROM pi_review_usage_bindings').get()?.n, 1);
  await f.restart();
  assert.deepEqual(f.summary(requestId), after);
});

test('B06 a queued same-text follow-up takes ownership at consumption, not admission', async t => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const f = await fixture(t, [{ input: 19, gate }, { input: 34 }]);
  const original = f.send('first-user');
  try {
    for (let i = 0; i < 400 && f.received.length < 1; i++) await delay(20);
    assert.equal(f.received.length, 1);
    f.host.send({ type: 'send', id: f.owner, requestId: 'queued-user', mode: 'followUp', text: 'synthetic request no user content' });
    assert.equal(f.summary('queued-user').requests, 0);
  } finally { release(); }
  assert.equal(await original, 'idle');
  assert.equal(f.received.length, 2);
  assert.equal(f.summary('first-user').knownTokens, 22);
  assert.equal(f.summary('queued-user').knownTokens, 37);
  assert.equal(f.summary('first-user').requests, 1);
  assert.equal(f.summary('queued-user').requests, 1);
});
