import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { SessionManager } from '@earendil-works/pi-coding-agent';
import { connectSession } from '../src/pi/engine-session';
import { InputSources } from '../src/pi/input-sources';
import type { ToWorker } from '../src/pi/wire';

type Send = Extract<ToWorker, { type: 'send' }>;
const send = (id: string, mode: Send['mode'], text = '/skill:unregistered identical text'): Send =>
  ({ type: 'send', id, mode, text, inputRevision: 1, inputOperation: id });
const message = () => ({ role: 'user' as const, content: 'identical', timestamp: 42 });

test('Pi input hooks, slash commands, queue snapshots and image blocks keep their original public shape', async t => {
  const root = mkdtempSync(join(tmpdir(), 'friend-input-sources-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const seen: string[] = [];
  const session = await connectSession(
    SessionManager.inMemory(root),
    { model: 'fixture', apiKey: 'synthetic', baseUrl: 'http://127.0.0.1:1/v1/chat/completions' },
    [], () => 'synthetic',
    [pi => {
      pi.registerCommand('local_command', { handler: async () => {} });
      pi.on('input', async event => {
        seen.push(event.text);
        if (event.text === '/skip') return { action: 'handled' };
        if (event.text === '/change') return { action: 'transform', text: 'transformed' };
      });
    }],
  );
  t.after(() => session.dispose());
  const pending = [
    send('command', 'steer', '/local_command abc'), send('skip', 'steer', '/skip'),
    send('follow', 'followUp'), send('steer', 'steer', '/change'),
  ];
  const sources = new InputSources(pending);
  const image = { type: 'image' as const, mimeType: 'image/png', data: 'AA==' };
  const snapshots: string[][] = [];
  session.subscribe(event => {
    sources.observe(event, session.agent);
    if (event.type === 'queue_update') snapshots.push([...event.steering, ...event.followUp]);
  });
  assert.equal(session.agent.steeringMode, 'one-at-a-time');
  assert.equal(session.agent.followUpMode, 'one-at-a-time');
  const enqueue = (input: Send) => sources.enqueue(input, () => session[input.mode](input.text, [image]));
  await assert.rejects(enqueue(pending[0]), /cannot be queued/);
  assert.equal(await enqueue(pending[1]), 'handled');
  assert.equal(await enqueue(pending[2]), 'queued');
  const first = session.agent.peekQueuedMessages()[0];
  assert.equal(first?.role, 'user');
  assert.deepEqual(first?.content, [{ type: 'text', text: pending[2].text }, image]);
  assert.equal(await enqueue(pending[3]), 'queued');
  assert.deepEqual(seen, ['/skip', pending[2].text, '/change']);
  assert.deepEqual(session.getSteeringMessages(), ['transformed']);
  assert.deepEqual(session.getFollowUpMessages(), [pending[2].text]);
  assert.deepEqual(sources.clear(session), { steering: ['transformed'], followUp: [pending[2].text] });
  assert.deepEqual(snapshots, [[pending[2].text], ['transformed', pending[2].text], []]);
});

test('same-text attribution survives all five-input priority orders with a selection paused for compaction', () => {
  for (let mask = 0; mask < 32; mask++) {
    for (let split = 1; split <= 5; split++) {
      const pending = Array.from({ length: 5 }, (_, i) => send(String(i), mask & (1 << i) ? 'steer' : 'followUp'));
      const sources = new InputSources(pending);
      const native: { input: Send; value: ReturnType<typeof message> }[] = [];
      const agent = { peekQueuedMessages: () => native.slice(0, 1).map(item => item.value) };
      const enqueue = (input: Send) => sources.enqueue(input, () => {
        sources.observe({ type: 'queue_update', steering: [], followUp: [] }, agent);
        native.push({ input, value: message() });
        native.sort((a, b) => Number(b.input.mode === 'steer') - Number(a.input.mode === 'steer'));
      });
      const deliver = ({ input, value }: (typeof native)[number]) => {
        sources.observe({ type: 'message_start', message: value }, agent);
        assert.equal(sources.source(value)?.input, input, 'mask ' + mask + ', split ' + split);
        sources.forget(value);
        assert.equal(sources.source(value), undefined);
      };
      pending.slice(0, split).forEach(enqueue);
      const selected = native.shift()!;
      pending.slice(split).forEach(enqueue);
      deliver(selected);
      while (native.length) deliver(native.shift()!);
    }
  }
});

test('concurrent enqueues bind on actual admission, a stale selected revision cannot inherit a queue edit', async () => {
  const first = send('first', 'followUp');
  const other = send('other', 'followUp');
  const sources = new InputSources([first, other]);
  const queue: ReturnType<typeof message>[] = [];
  const agent = { peekQueuedMessages: () => queue.slice(0, 1) };
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const enqueue = (input: Send, wait?: Promise<void>) => sources.enqueue(input, async () => {
    await wait;
    sources.observe({ type: 'queue_update', steering: [], followUp: [] }, agent);
    queue.push(message());
  });
  const paused = enqueue(first, gate);
  await enqueue(other);
  release();
  await paused;
  const consumed = queue.shift()!;
  sources.observe({ type: 'message_start', message: consumed }, agent);
  assert.equal(sources.source(consumed)?.input, other);
  const old = queue.shift()!;
  sources.clear({ agent, clearQueue: () => ({ steering: [], followUp: [first.text] }) });
  first.inputRevision = 2;
  first.inputOperation = 'edit';
  await enqueue(first);
  sources.observe({ type: 'message_start', message: old }, agent);
  assert.equal(sources.source(old), undefined);
  const revised = queue.shift()!;
  sources.observe({ type: 'message_start', message: revised }, agent);
  assert.equal(sources.source(revised)?.input?.inputOperation, 'edit');
});
