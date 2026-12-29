import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { SessionManager, type ExtensionAPI, type ExtensionFactory } from '@earendil-works/pi-coding-agent';
import { connectModelRuntime, connectSession, disposeSession, refreshSessionInstructions } from '../src/pi/engine-session';
import { loadInlineExtensions } from '../src/pi/inline-extensions';
import { ProviderUsage, type UsageEvent } from '../src/pi/provider-usage';

const config = { baseUrl: 'http://127.0.0.1:9/v1', model: 'fixture', apiKey: 'fixture-key' };

function workspace(t: TestContext) {
  const cwd = mkdtempSync(join(tmpdir(), 'friend-pi-inline-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  return cwd;
}

test('inline factories share an event bus only within their own load, including concurrent sessions', async t => {
  const cwd = workspace(t);
  const open = async () => {
    const received: unknown[] = [];
    let send!: (data: string) => void;
    const loaded = await loadInlineExtensions([
      async pi => {
        await Promise.resolve();
        pi.events.on('fixture', data => received.push(data));
      },
      pi => { send = data => pi.events.emit('fixture', data); },
    ], cwd);
    return { loaded, send, received };
  };
  const [a, b, empty] = await Promise.all([open(), open(), loadInlineExtensions([], cwd)]);
  assert.deepEqual(empty.extensions, []);
  assert.deepEqual(a.loaded.extensions.map(e => e.path), ['<inline:1>', '<inline:2>']);
  a.send('a');
  a.loaded.runtime.invalidate();
  assert.throws(() => a.send('stale'));
  b.send('b');
  assert.deepEqual(a.received, ['a']);
  assert.deepEqual(b.received, ['b']);
  empty.runtime.assertActive();
  b.loaded.runtime.invalidate();
  empty.runtime.invalidate();
});

test('a rejected inline factory retires earlier registrations and skips later factories', async t => {
  const cwd = workspace(t);
  let first!: ExtensionAPI;
  let last = false;
  const failure = new Error('factory failed');
  await assert.rejects(loadInlineExtensions([
    pi => { first = pi; },
    async () => { throw failure; },
    () => { last = true; },
  ], cwd), error => error === failure);
  assert.equal(last, false);
  assert.ok(first);
  assert.throws(() => first.events.emit('fixture', 'stale'));
});

test('real Pi session binds only inline hooks and scoped codemode, then retires them on close', async t => {
  const cwd = workspace(t);
  mkdirSync(join(cwd, '.pi', 'extensions'), { recursive: true });
  writeFileSync(join(cwd, '.pi', 'extensions', 'other.js'), 'throw Error("unexpected extension")');
  writeFileSync(join(cwd, '.pi', 'SYSTEM.md'), 'unexpected prompt');
  writeFileSync(join(cwd, 'AGENTS.md'), 'selected project instruction');
  let received = 0;
  let current!: ExtensionAPI;
  const inline: ExtensionFactory = pi => {
    current = pi;
    pi.on('session_start', () => { received++; });
  };
  const session = await connectSession(
    SessionManager.inMemory(cwd), config, [], () => 'fixture system', [inline], undefined, true,
  );
  try {
    assert.equal(received, 1);
    assert.equal(session.resourceLoader.getExtensions().extensions.length, 2);
    assert.deepEqual(session.resourceLoader.getSkills().skills, []);
    assert.equal(session.resourceLoader.getSystemPrompt(), 'fixture system');
    assert.deepEqual(session.resourceLoader.getAgentsFiles().agentsFiles.map(f => f.content), ['selected project instruction']);
    assert.deepEqual(session.getActiveToolNames(), ['codemode']);
    assert.deepEqual(session.getCallableToolNames(), []);
  } finally {
    await disposeSession(session);
  }
  assert.throws(() => current.getActiveTools());
});

test('failed Pi session initialization invalidates its inline factory API', async t => {
  let captured!: ExtensionAPI;
  const manager = SessionManager.inMemory(workspace(t));
  const failure = new Error('system unavailable');
  await assert.rejects(connectSession(
    manager, config, [], () => { throw failure; }, [pi => { captured = pi; }],
  ), error => error === failure);
  assert.ok(captured);
  assert.throws(() => captured.events.emit('fixture', 'stale'));
});

test('registered provider rejects an unsafe request before capture, authorization and usage, then resumes', async t => {
  const order: string[] = [];
  const events: UsageEvent[] = [];
  const usage = new ProviderUsage(event => events.push(event));
  usage.bind({ id: 'input', inputRevision: 1, inputOperation: 'operation' });
  let blocked = true;
  const { modelRuntime, model } = await connectModelRuntime(config, undefined, usage, undefined,
    () => { order.push('capture'); return undefined; },
    () => async () => { order.push('authorize'); },
    (context, options) => {
      order.push('check');
      assert.equal(context.messages.at(-1)?.content, 'fixture');
      if (blocked) throw new Error('blocked request');
      return {
        ...options, maxRetries: 0,
        fetch: async () => {
          order.push('fetch');
          const chunk = { id: 'a', model: 'fixture', choices: [{ index: 0, delta: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }] };
          return new Response('data: ' + JSON.stringify(chunk) + '\n\ndata: [DONE]\n\n', {
            headers: { 'content-type': 'text/event-stream' },
          });
        },
      };
    },
  );
  t.after(() => modelRuntime.dispose());
  const send = () => modelRuntime.completeSimple(model, {
    messages: [{ role: 'user', content: 'fixture', timestamp: 1 }],
  });
  const denied = await send();
  assert.equal(denied.stopReason, 'error');
  assert.match(denied.errorMessage ?? '', /blocked request/);
  assert.deepEqual(order, ['check']);
  assert.equal(events.length, 0);
  blocked = false;
  const resumed = await send();
  assert.equal(resumed.stopReason, 'stop', resumed.errorMessage);
  assert.deepEqual(order, ['check', 'check', 'capture', 'authorize', 'fetch']);
  assert.deepEqual(events.map(e => [e.phase, e.requestId]), [['start', 'input'], ['finish', 'input']]);
});


test('refreshing project instructions preserves the active provider, extensions and scoped tools', async t => {
  const cwd = workspace(t);
  const instructions = join(cwd, 'AGENTS.md');
  writeFileSync(instructions, 'initial project instructions');
  let registrations = 0;
  const session = await connectSession(
    SessionManager.inMemory(cwd), config, [], () => 'base prompt', [() => { registrations++; }], undefined, true,
  );
  try {
    const tools = session.getActiveToolNames();
    const loaded = session.resourceLoader.getExtensions();
    const model = session.modelRuntime;
    assert.match(session.systemPrompt, /initial project instructions/);
    writeFileSync(instructions, 'updated project instructions');
    refreshSessionInstructions(session, tools);
    assert.match(session.systemPrompt, /updated project instructions/);
    assert.doesNotMatch(session.systemPrompt, /initial project instructions/);
    rmSync(instructions);
    refreshSessionInstructions(session, tools);
    assert.doesNotMatch(session.systemPrompt, /updated project instructions/);
    assert.equal(registrations, 1);
    assert.deepEqual(session.getActiveToolNames(), tools);
    assert.equal(session.modelRuntime, model);
    assert.equal(session.resourceLoader.getExtensions(), loaded);
    loaded.runtime.assertActive();
  } finally {
    await disposeSession(session);
  }
});
