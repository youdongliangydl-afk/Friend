import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import type { FromWorker, ToWorker } from '../src/pi/wire';

type Init = Extract<ToWorker, { type: 'init' }>;
const image = {
  mimeType: 'image/png',
  data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGD4DwABBAEAX+XDSwAAAABJRU5ErkJggg==',
};

async function fixture(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), 'friend-pi-queue-edit-'));
  const workspace = join(home, 'workspace');
  const dataDir = join(home, 'session');
  mkdirSync(workspace, { recursive: true });
  const requests: Record<string, unknown>[] = [];
  const actions: (string | { name: string; args: object })[] = [];
  const server = createServer(async (req, res) => {
    if (req.url !== '/v1/chat/completions') return res.writeHead(404).end();
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw) as Record<string, unknown>;
    requests.push(body);
    const action = actions.shift() ?? 'done';
    const chunk = (delta: object, finish_reason: string | null = null) => {
      const event = { id: 'sample', model: body.model, choices: [{ index: 0, delta, finish_reason }] };
      res.write('data: ' + JSON.stringify(event) + '\n\n');
    };
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    if (typeof action === 'string') {
      chunk({ role: 'assistant', content: action });
      chunk({}, 'stop');
    } else {
      chunk({
        role: 'assistant',
        tool_calls: [
          {
            id: 'call_' + requests.length,
            index: 0,
            type: 'function',
            function: { name: action.name, arguments: JSON.stringify(action.args) },
          },
        ],
      });
      chunk({}, 'tool_calls');
    }
    res.end('data: [DONE]\n\n');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const baseUrl = 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/v1/chat/completions';
  const config = { model: 'requested-model', apiKey: 'fixture-key', baseUrl };
  const children = new Set<ReturnType<typeof fork>>();
  t.after(() => {
    for (const child of children) child.kill();
    server.closeAllConnections();
    server.close();
    rmSync(home, { recursive: true, force: true });
  });
  function start(options: Partial<Init> = {}) {
    const child = fork(new URL('../src/pi/worker.ts', import.meta.url), [], {
      execArgv: ['--import', 'tsx'],
      env: { HOME: home, PATH: process.env.PATH },
    });
    children.add(child);
    child.on('exit', () => children.delete(child));
    const events: FromWorker[] = [];
    child.on('message', (item: FromWorker) => events.push(item));
    const send = (cmd: ToWorker) => child.send(cmd);
    send({
      type: 'init',
      workspace,
      dataDir,
      id: 'test',
      kind: 'chat',
      config,
      web: { provider: 'duckduckgo' },
      ...options,
    });
    let cursor = 0;
    async function wait<K extends FromWorker['type']>(type: K) {
      const signal = AbortSignal.timeout(15000);
      while (true) {
        while (cursor < events.length) {
          const event = events[cursor++];
          if (event.type === type) return event as Extract<FromWorker, { type: K }>;
          if (event.type === 'fatal') throw new Error(event.error);
        }
        if (child.exitCode !== null) throw new Error('worker exited before ' + type);
        await once(child, 'message', { signal });
      }
    }
    return { child, events, send, wait };
  }
  return { start, actions, requests };
}

test('queue edits rebuild the native Pi queue in order without losing, duplicating or sending removed input', async (t) => {
  const { start, actions, requests } = await fixture(t);
  const w = start();
  await w.wait('ready');
  actions.push({ name: 'ask_user', args: { question: 'hold the turn', options: ['A', 'B'] } });
  w.send({ type: 'send', id: 'initial', mode: 'steer', text: 'ask question' });
  const { request } = await w.wait('request');
  assert.equal(request.kind, 'question');

  const enqueue = async (cmd: Extract<ToWorker, { type: 'send' }>) => {
    w.send(cmd);
    const ack = await w.wait('ack');
    assert.equal(ack.id, cmd.id);
    assert.equal(ack.status, 'queued', 'queued ' + cmd.id);
  };
  await enqueue({ type: 'send', id: 'now', mode: 'steer', text: 'NOW_TOKEN' });
  await enqueue({ type: 'send', id: 'later', mode: 'followUp', text: 'OLD_LATER' });
  await enqueue({ type: 'send', id: 'second', mode: 'followUp', text: 'SECOND_TOKEN' });
  await enqueue({ type: 'send', id: 'internal', mode: 'followUp', text: 'INTERNAL_TOKEN', internal: true });
  await enqueue({ type: 'send', id: 'image', mode: 'followUp', text: 'IMAGE_TOKEN', images: [image] });

  const edit = async (cmd: Omit<Extract<ToWorker, { type: 'queueEdit' }>, 'type'>) => {
    w.send({ type: 'queueEdit', ...cmd });
    return w.wait('queueEdited');
  };
  let result = await edit({ editId: 'e1', requestId: 'later', op: 'edit', text: 'NEW_LATER' });
  assert.equal(result.ok, true, result.error);
  result = await edit({ editId: 'e2', requestId: 'second', op: 'steer' });
  assert.equal(result.ok, true, result.error);
  result = await edit({ editId: 'e3', requestId: 'now', op: 'remove' });
  assert.equal(result.ok, true, result.error);

  // Protected entries are rejected before touching the native queue.
  for (const [editId, requestId, op] of [
    ['e4', 'internal', 'edit'],
    ['e5', 'image', 'edit'],
    ['e6', 'missing', 'remove'],
    ['e7', 'now', 'steer'],
  ] as const) {
    result = await edit({ editId, requestId, op, ...(op === 'edit' ? { text: 'CHANGED' } : {}) });
    assert.equal(result.ok, false, editId);
  }

  w.send({ type: 'answer', id: request.id, value: 'A' });
  assert.deepEqual(await w.wait('settled'), { type: 'settled', aborted: false });
  assert.deepEqual(
    w.events.flatMap((event) => (event.type === 'ack' && event.status === 'consumed' ? [event.id] : [])),
    ['initial', 'second', 'later', 'internal', 'image'],
  );
  const finalRequest = JSON.stringify(requests.at(-1));
  assert.match(finalRequest, /SECOND_TOKEN/);
  assert.match(finalRequest, /NEW_LATER/);
  assert.match(finalRequest, /image_url/);
  assert.doesNotMatch(finalRequest, /OLD_LATER/);
  assert.doesNotMatch(finalRequest, /NOW_TOKEN/);
  assert.ok(requests.length >= 3);

  // Already consumed/started messages cannot be edited after the run.
  result = await edit({ editId: 'e8', requestId: 'later', op: 'edit', text: 'TOO_LATE' });
  assert.equal(result.ok, false);

  w.send({ type: 'close' });
  await once(w.child, 'exit');
});
