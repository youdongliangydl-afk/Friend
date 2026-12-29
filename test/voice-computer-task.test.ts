import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import type { ContinuousAudioEvent } from '../src/pi/continuous-audio';
import { CompanionService } from '../src/pi/companion-service';
import { modelIdentity } from '../src/pi/companion-policy';
import { Coordinator } from '../src/pi/coordinator';
import type { DesktopActions } from '../src/pi/desktop-actions';
import type { nativeWindow } from '../src/pi/doro-native';
import { freefallRevision } from '../src/pi/freefall';
import { PiHost } from '../src/pi/host';
import { PersonalVoiceService } from '../src/pi/personal-voice-service';

// Exercise the actual SDK session, tool schema, subprocess and Host dispatch.
// Both the model and the native window below are deterministic test doubles.
type Request = {
  model: string;
  tools?: { function: { name: string } }[];
  messages: { role: string; content: string; tool_call_id?: string }[];
};
type Call = { name: string; args: object };
const app = { name: '计算器', bundleId: 'com.apple.calculator', pid: 911, running: true };
const target = { pid: app.pid, window: 'synthetic-window-96' };
const title = '标准计算器';
const inspect = { name: 'mac_inspect', args: { bundleId: app.bundleId } };

function calculator() {
  const events: string[] = [];
  const keys = Array.from('0123456789×÷=', (label, i) => ({
    label, id: 'key-' + i, x: 20 + i * 12, y: 35, canPress: true,
  }));
  const state = { display: '0', active: false, posts: '', reads: [] as string[] };
  const ax: typeof nativeWindow = async (action, args, signal, ready) => {
    signal.throwIfAborted();
    events.push(action);
    switch (action) {
      case 'status': return { freefall: { revision: freefallRevision, ready: true, native: true },
        accessibility: true, inputMonitoring: true, inputPosting: true, screenCapture: false };
      case 'apps': return { apps: [app] };
      case 'freefallTarget': return { ...target, bundleId: app.bundleId, title };
      case 'focus': return app;
      case 'inspect': {
        assert.equal(args.singleWindow, true);
        assert.equal(args.window, target.window);
        state.reads.push(state.display);
        return { ...target, bundleId: app.bundleId, title, app: app.name, foregroundIdentity: true,
          frontmost: state.active, bounds: { width: 230, height: 240 },
          elements: [...keys, { id: 'result', label: '显示', role: 'AXStaticText', value: state.display }] };
      }
      case 'watchInput':
        ready?.();
        return new Promise((_, reject) => signal.addEventListener('abort', () => reject(Error('stopped')), { once: true }));
      case 'startForeground':
        state.active = true;
        return { ok: true, prepared: true };
      case 'foregroundInput': {
        assert.equal(args.freefall, freefallRevision);
        assert.equal(args.pid, target.pid);
        assert.equal(args.bundleId, app.bundleId);
        assert.equal(args.window, target.window);
        assert.equal(args.action, 'click');
        assert.equal(state.active, true);
        const key = keys.find(k => k.id === args.control && k.x === args.x && k.y === args.y);
        assert.ok(key);
        state.posts += key.label;
        state.display = String(Number(state.display + key.label));
        return { ok: true, dryRun: false, freefall: freefallRevision, route: 'freefall', events: 3 };
      }
      default: throw Error('Unexpected native call ' + action);
    }
  };
  return { ax, events, state };
}

async function fixture(t: TestContext, decide: (request: Request) => Call | string) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'friend-voice-task-')));
  const worker = join(root, 'worker.mjs');
  const trace: string[] = [];
  const computer = calculator();
  let error: unknown;
  let calls = 0;
  const server = createServer(async (req, res) => {
    if (req.url !== '/v1/chat/completions') return res.writeHead(404).end();
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw) as Request;
    let choice: Call | string;
    try {
      assert.ok(++calls <= 24);
      choice = decide(body);
      if (typeof choice !== 'string') {
        const { name } = choice;
        assert.ok(body.tools?.some(tool => tool.function.name === name), 'Worker did not offer ' + name);
      }
    } catch (e) { error = e; choice = '测试中止'; }
    trace.push(typeof choice === 'string' ? choice : choice.name);
    const delta = typeof choice === 'string' ? { role: 'assistant', content: choice } : {
      role: 'assistant', tool_calls: [{ id: 'call_' + calls, index: 0, type: 'function',
        function: { name: choice.name, arguments: JSON.stringify(choice.args) } }],
    };
    const chunk = (delta: object, finish_reason: string | null) =>
      'data: ' + JSON.stringify({ id: 'stub', model: body.model, choices: [{ index: 0, delta, finish_reason }] }) + '\n\n';
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(chunk(delta, null) + chunk({}, typeof choice === 'string' ? 'stop' : 'tool_calls') + 'data: [DONE]\n\n');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const baseUrl = 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/v1/chat/completions';
  writeFileSync(worker, `
    const local = globalThis.fetch;
    globalThis.fetch = (input, options) => {
      if (String(input.url ?? input) !== ${JSON.stringify(baseUrl)}) throw Error('Only the synthetic model is allowed');
      return local(input, options);
    };
    import ${JSON.stringify(import.meta.resolve('tsx/esm'))};
    await import(${JSON.stringify(new URL('../src/pi/worker.ts', import.meta.url).href)});
  `);
  const profile = { id: 'test-only', baseUrl, model: 'synthetic', active: true, locked: false };
  const host = new PiHost(root, worker, {
    get: () => ({ profiles: [profile], permission: 'ask', defaultMode: 'followUp', webConfigured: false, webProvider: 'duckduckgo' }),
    model: () => ({ model: profile.model, baseUrl, apiKey: 'synthetic-local-only' }),
    web: () => ({ provider: 'duckduckgo' }),
  }, () => {});
  const coordinator = new Coordinator(host, { tools: () => [] } as unknown as DesktopActions);
  const { manager } = coordinator;
  const { mac } = manager;
  Reflect.set(mac, 'ax', computer.ax);
  const ownerId = manager.ensure();
  const owner = host.catalog.get(ownerId);
  const companion = new CompanionService(host, manager, {
    owner: () => ownerId, available: () => true, busy: () => false, locked: () => false,
    openOverlay: async () => {}, shortcut() {}, login: () => false, tray: () => false,
    afterClear() {}, changed() {}, urgent() {}, pickScope: async () => undefined,
  });
  host.companionAllows = companion.allows;
  host.transientContext = companion.transient;
  const requests: string[] = [];
  const replies: string[] = [];
  let emit!: (e: ContinuousAudioEvent) => void;
  const voice = new PersonalVoiceService({
    allowed: id => id === ownerId, startAllowed: () => true,
    endVoiceDesktop: (id, turns) => manager.endVoiceDesktop(id, turns),
    takeOver: (id, text) => mac.takeOverFreefall(id, text),
    device: callback => {
      emit = callback;
      return { start: async () => {}, resume: async () => {}, mute() {}, close() {}, finish: async () => {},
        speak: text => replies.push(text), stopSpeaking() {} };
    },
    send: turn => {
      try {
        companion.send(ownerId, turn.requestId, turn.text, () => manager.voiceInput(turn));
      } catch (e) { error = e; throw e; }
    },
    emit: e => { if (e.type === 'accepted') requests.push(e.requestId); },
    messages: () => host.view(ownerId).messages.map(m => {
      if (m.role !== 'user') return m;
      const row = host.catalog.db.prepare(`SELECT request_id FROM pi_input_handoffs
        WHERE sid=? AND entry_id=? AND phase='received'`).get(ownerId, m.entryId ?? m.id);
      return row ? { ...m, personalTurn: { kind: 'user' as const, requestId: String(row.request_id) } } : m;
    }),
  }, 10);
  t.after(async () => {
    voice.close();
    await companion.close();
    coordinator.close();
    await host.close();
    server.closeAllConnections();
    server.close();
    rmSync(root, { recursive: true, force: true });
  });
  await companion.command({ owner: ownerId, revision: companion.policy.revision(ownerId),
    command: { op: 'model', identity: modelIdentity(host, profile.id), allow: ['chat', 'apps', 'context'] } });
  await mac.settings({ ownerId, action: 'save', patch: { control: 'interact', foreground: true } });
  await voice.command({ ownerId, token: randomUUID(), op: 'start' });
  async function until(condition: () => boolean) {
    const end = Date.now() + 15000;
    for (;;) {
      if (error) throw error;
      if (owner.status === 'failed' || Date.now() > end)
        assert.fail(JSON.stringify({ status: owner.status, message: owner.error, trace, native: computer.events, requests, replies }));
      if (condition()) return;
      await wait(10);
    }
  }
  async function say(text: string) {
    const n = requests.length, before = calls;
    emit({ type: 'speech' });
    emit({ type: 'partial', text });
    await wait(20);
    assert.equal(requests.length, n);
    assert.equal(calls, before);
    const event = { type: 'final', id: randomUUID(), text } as const;
    emit(event);
    emit(event);
    await until(() => requests.length === n + 1);
  }
  async function confirm(action: 'freefallAllow' | 'freefallStop', allowSimilar = false) {
    await until(() => !!mac.freefall.view(ownerId) || (calls > 0 && owner.status === 'idle'));
    const activity = mac.freefall.view(ownerId);
    assert.ok(activity, JSON.stringify(trace));
    assert.equal(activity.phase, 'confirm');
    assert.equal(activity.app, app.name);
    assert.equal(activity.title, title);
    assert.equal(activity.requestId, requests.at(-1));
    assert.equal(computer.state.posts, '');
    assert.deepEqual(computer.state.reads, []);
    await mac.settings({ ownerId, action, token: activity.token, ...(allowSimilar && { allowSimilar }) });
  }
  async function finish() {
    await until(() => owner.status === 'idle' && host.currentRequestId(ownerId) === requests.at(-1));
    voice.changed(ownerId);
    await until(() => replies.length === requests.length);
    const messages = host.view(ownerId).messages;
    assert.equal(messages.filter(m => m.role === 'user').length, requests.length);
    assert.equal(messages.at(-1)?.text, replies.at(-1));
    return replies.at(-1)!;
  }
  return { ...computer, say, confirm, finish, trace, requests };
}

function clickModel({ messages }: Request): Call | string {
  const last = messages.at(-1)!;
  if (last.role === 'user') {
    assert.match(JSON.stringify(last.content), /在计算器点击数字 3/);
    return inspect;
  }
  assert.equal(last.role, 'tool');
  if (/停止|拒绝|取消|过期/u.test(last.content)) return '未操作。';
  const { macAction, result } = JSON.parse(last.content);
  if (macAction === 'mac_input') return { name: 'mac_inspect', args: {} };
  assert.equal(macAction, 'mac_inspect');
  assert.equal(result.window, target.window);
  assert.equal(result.pid, target.pid);
  const value = result.elements.find((e: { id: string }) => e.id === 'result').value;
  if (result.verified === true) {
    assert.equal(result.value, Number(value));
    return '已核对显示值 ' + value + '。';
  }
  assert.equal(value, '0');
  const { pid, window } = result;
  const key = result.elements.find((e: { label: string }) => e.label === '3');
  const action = result.inputMode === 'needsForeground' ? { action: 'bringToFront' } : { action: 'click', x: key.x, y: key.y };
  return { name: 'mac_input', args: { pid, window, ...action } };
}

test('Personal voice via Pi worker: one scoped foreground click and same-window readback (synthetic)', async t => {
  const f = await fixture(t, clickModel);
  await f.say('在计算器点击数字 3');
  await f.confirm('freefallAllow');
  assert.equal(await f.finish(), '已核对显示值 3。');
  assert.equal(f.requests.length, 1);
  assert.equal(f.state.posts, '3');
  assert.deepEqual(f.state.reads, ['0', '0', '3']);
  assert.deepEqual(f.trace.slice(0, -1), ['mac_inspect', 'mac_input', 'mac_inspect', 'mac_input', 'mac_inspect']);
});

test('Personal voice cancellation reaches the worker before any controls or input (synthetic)', async t => {
  const f = await fixture(t, clickModel);
  await f.say('在计算器点击数字 3');
  await f.confirm('freefallStop');
  assert.equal(await f.finish(), '未操作。');
  assert.equal(f.state.posts, '');
  assert.deepEqual(f.state.reads, []);
});
