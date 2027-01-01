import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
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
import type { VoiceDispatch } from '../src/pi/voice-intent';
import { voiceFixture } from './voice-model-fixture';

// Exercise the actual SDK session, tool schema, subprocess and Host dispatch.
// Both the model and the native window below are deterministic test doubles.
type Request = {
  model: string;
  tools?: { function: { name: string } }[];
  messages: (
    { role: 'user'; content: string | { text: string }[] } |
    { role: 'system' | 'assistant' | 'tool'; content: string }
  )[];
};
type Call = { name: string; args: object };
const app = { name: '计算器', bundleId: 'com.apple.calculator', pid: 911, running: true };
const target = { pid: app.pid, window: 'synthetic-window-96' };
const title = '标准计算器';
const inspect = { name: 'mac_inspect', args: { bundleId: app.bundleId } };

const notes = { name: '备忘录', bundleId: 'com.apple.Notes', pid: 922, running: true };
const noteTarget = { pid: notes.pid, window: 'synthetic-window-132', bundleId: notes.bundleId };
const note = { folder: '校园活动', title: '预算备忘录' };
const original = '历史成本记录';
const digest = (body: string) => createHash('sha256').update(body).digest('hex');

function syntheticDesktop() {
  const pages = [
    { ...note, account: '我的 Mac', targetId: 'local-id', body: original },
    { ...note, account: 'iCloud', targetId: 'cloud-id', body: '另一条同名记录' },
  ];
  const local = pages[0];
  const notebook = { pages, writes: 0, reads: 0, failReadback: false };
  const events: string[] = [];
  const keys = Array.from('0123456789×÷=', (label, i) => ({
    label, id: 'key-' + i, x: 20 + i * 12, y: 35, canPress: true,
  }));
  const state = {
    display: '0', active: false, posts: '', reads: [] as string[],
    scene: 'ordinary' as 'ordinary' | 'sensitive' | 'protected', policyAtInput: [] as unknown[],
    readback: 'same' as 'same' | 'other-window' | 'unchanged',
  };
  let left = 0, operator = '', replace = false;
  function press(key: string) {
    const n = Number(state.display);
    if (key === '×' || key === '÷') {
      operator = key;
      left = n;
      replace = true;
    } else if (key === '=') {
      assert.ok(operator);
      state.display = String(operator === '×' ? left * n : left / n);
      operator = '';
      replace = true;
    } else {
      state.display = replace ? key : String(Number(state.display + key));
      replace = false;
    }
    state.posts += key;
  }
  const ax: typeof nativeWindow = async (action, args, signal, ready) => {
    signal.throwIfAborted();
    events.push(action);
    switch (action) {
      case 'status': return { freefall: { revision: freefallRevision, ready: true, native: true },
        accessibility: true, inputMonitoring: true, inputPosting: true, screenCapture: false };
      case 'apps': return { apps: [app, notes].filter(candidate => candidate.bundleId === args.query) };
      case 'freefallTarget': return args.pid === notes.pid ? { ...noteTarget, title: note.title } :
        { ...target, bundleId: app.bundleId, title };
      case 'noteInspect': {
        assert.equal(args.pid, noteTarget.pid);
        assert.equal(args.window, noteTarget.window);
        notebook.reads++;
        if (notebook.writes && notebook.failReadback) throw Error('Synthetic lost readback');
        return { ...noteTarget, notes: pages.map(({ body, ...page }) => ({
          ...page, selected: local.targetId === page.targetId, element: 'editor', empty: false,
          endsInNewline: false, originalHash: digest(body),
          ...(typeof args.text === 'string' && { expectedHash: digest(body + args.text), alreadyAppended: body.endsWith(args.text) }),
        })) };
      }
      case 'noteAppend':
        assert.equal(args.pid, noteTarget.pid);
        assert.equal(args.window, noteTarget.window);
        assert.equal(args.freefall, freefallRevision);
        assert.equal(args.bundleId, notes.bundleId);
        assert.equal(args.targetId, local.targetId);
        assert.equal(args.originalHash, digest(local.body));
        assert.equal(args.account, local.account);
        assert.equal(args.title, local.title);
        assert.equal(args.folder, local.folder);
        assert.equal(args.element, 'editor');
        notebook.writes++;
        local.body += args.text;
        return { ok: true, route: 'foreground-ax-append', freefall: freefallRevision,
          dryRun: false, events: 1, windowVerified: true };
      case 'focus': return app;
      case 'inspect': {
        assert.equal(args.singleWindow, true);
        assert.equal(args.window, target.window);
        const value = state.posts && state.readback === 'unchanged' ? '0' : state.display;
        const window = state.posts && state.readback === 'other-window' ? 'different-window' : target.window;
        state.reads.push(value);
        return { ...target, window, bundleId: app.bundleId, title, app: app.name, foregroundIdentity: true,
          frontmost: state.active, bounds: { width: 230, height: 240 },
          elements: [...keys, { id: 'result', label: '显示', role: 'AXStaticText', value }] };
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
        state.policyAtInput.push(args.allowSensitive);
        if (state.scene === 'protected' || (state.scene === 'sensitive' && args.allowSensitive !== true))
          return { freefallPrivacy: 'protected', notPosted: true };
        press(key.label);
        return { ok: true, dryRun: false, freefall: freefallRevision, route: 'freefall', events: 3 };
      }
      default: throw Error('Unexpected native call ' + action);
    }
  };
  return { ax, events, state, notebook };
}

async function fixture(t: TestContext, decide: (request: Request, turn: number) => Call | string, bound = false) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'friend-voice-task-')));
  const worker = join(root, 'worker.mjs');
  const trace: string[] = [];
  const computer = syntheticDesktop();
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
      choice = decide(body, model.inputs.length);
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
  const approvals: string[] = [];
  const handoff = host.catalog.db.prepare(`SELECT h.request_id FROM pi_input_handoffs h
    JOIN commands c ON h.request_id=c.id AND h.sid=c.sid
    WHERE h.sid=? AND h.entry_id=? AND h.request_id LIKE 'voice-%'
      AND h.phase='received' AND c.state='consumed' LIMIT 2`);
  let emit!: (e: ContinuousAudioEvent) => void;
  const model = voiceFixture();
  const voice = new PersonalVoiceService({
    interpret: model.interpret, actionTurn: async () => undefined,
    allowed: id => id === ownerId, startAllowed: () => true,
    allowSensitive: id => mac.policy(id).allowSensitive === true,
    // In the restricted harness there is no call resolver. Supply an identity
    // on release exactly when the manager also receives one on admission.
    endVoiceDesktop: (id, turns, call, stopOnly) => manager.endVoiceDesktop(id, turns, bound ? call : undefined, stopOnly),
    takeOver: id => mac.takeOverFreefall(id),
    device: callback => {
      emit = callback;
      return { start: async () => {}, resume: async () => {}, mute() {}, close() {}, finish: async () => {},
        speak: text => replies.push(text), stopSpeaking() {} };
    },
    send: turn => {
      try {
        companion.send(ownerId, turn.requestId, turn.text, () => manager.voiceInput(turn), {voice:true});
      } catch (e) { error = e; throw e; }
    },
    emit: e => { if (e.type === 'accepted') requests.push(e.requestId); },
    messages: () => host.view(ownerId).messages.map(m => {
      if (m.role !== 'user' || !m.text.startsWith('【语音转写】')) return m;
      const rows = handoff.all(ownerId, m.entryId ?? m.id);
      return rows.length === 1 ? { ...m, personalTurn: { kind: 'user' as const, requestId: String(rows[0].request_id) } } : m;
    }),
  }, 10);
  if (bound) manager.currentVoiceCall = (id, request) => voice.currentCall(id, request);
  mac.setFreefallPrivacyHandler(id => {
    companion.suspendSensing();
    return voice.privateStep(id);
  });
  t.after(async () => {
    t.diagnostic(JSON.stringify({ synthetic: true, ownerId, worker: host.waitWorker(ownerId), requests,
      approvals, trace, ...computer.state, noteWrites: computer.notebook.writes, replies }));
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
  async function switches(screenPerception: boolean, allowSensitive: boolean) {
    await mac.settings({ ownerId, action: 'save', patch: { screenPerception, allowSensitive } });
    const policy = mac.policy(ownerId);
    assert.equal(!!policy.screenPerception, screenPerception);
    assert.equal(!!policy.allowSensitive, allowSensitive);
  }
  async function until(condition: () => boolean) {
    const end = Date.now() + 30000;
    for (;;) {
      if (error) throw error;
      if (owner.status === 'failed' || Date.now() > end)
        assert.fail(JSON.stringify({ status: owner.status, message: owner.error, trace, native: computer.events, requests, replies }));
      if (condition()) return;
      await wait(10);
    }
  }
  let noteReads = 0;
  async function say(text: string, args: Record<string, unknown>) {
    const plan: VoiceDispatch = {kind:'task',route:'desktop',args};
    model.push(plan);
    noteReads = computer.notebook.reads;
    const n = requests.length, before = calls;
    emit({ type: 'speech' });
    emit({ type: 'partial', text });
    await wait(20);
    assert.equal(requests.length, n);
    assert.equal(model.inputs.length, n);
    assert.equal(calls, before);
    const event = { type: 'final', id: randomUUID(), text } as const;
    emit(event);
    emit(event);
    await until(() => requests.length === n + 1);
    assert.equal(model.inputs.length, n + 1);
    assert.equal(model.inputs[n].ownerId, ownerId);
    assert.equal(model.inputs[n].callId, model.inputs[0].callId);
    if (bound) assert.equal(manager.currentVoiceCall?.(ownerId, requests[n]), model.inputs[n].callId);
    assert.deepEqual(model.inputs[n].segments, [text]);
    assert.equal(model.inputs[n].utterance, text);
  }
  async function pending() {
    await until(() => !!mac.freefall.view(ownerId) || (calls > 0 && owner.status === 'idle'));
    const activity = mac.freefall.view(ownerId);
    assert.ok(activity, JSON.stringify(trace));
    assert.equal(activity.phase, 'confirm');
    assert.equal(activity.requestId, requests.at(-1));
    assert.equal(activity.voice, true);
    return activity;
  }
  async function approveNote(scope: RegExp, action: RegExp, text: string) {
    const activity = await pending();
    assert.equal(activity.app, notes.name);
    assert.equal(activity.title, note.title);
    assert.equal(activity.input, text);
    assert.match(activity.action!, action);
    assert.match(activity.scopeLabel!, scope);
    assert.equal(activity.similarAction, undefined);
    assert.equal(computer.notebook.reads, noteReads);
    approvals.push(activity.action!);
    await mac.settings({ ownerId, action: 'freefallAllow', token: activity.token });
  }
  async function confirm(action: 'freefallAllow' | 'freefallStop', allowSimilar = false) {
    const activity = await pending();
    assert.equal(activity.app, app.name);
    assert.equal(activity.title, title);
    assert.equal(computer.state.posts, '');
    assert.deepEqual(computer.state.reads, []);
    approvals.push(allowSimilar ? 'allowSimilar' : action);
    await mac.settings({ ownerId, action, token: activity.token, ...(allowSimilar && { allowSimilar }) });
  }
  async function stopPrivate() {
    await until(() => mac.freefall.activity(ownerId)?.phase === 'private' || owner.status === 'idle');
    const activity = mac.freefall.activity(ownerId);
    assert.equal(activity?.phase, 'private', JSON.stringify(trace));
    assert.equal(activity.muted, true);
    approvals.push('stopPrivate');
    await mac.settings({ ownerId, action: 'freefallStop', token: activity.token });
    await until(() => owner.status === 'idle');
    assert.equal(replies.length, 0);
  }
  async function finish() {
    await until(() => {
      const activity = mac.freefall.view(ownerId);
      if (activity?.phase === 'confirm') assert.fail('Unexpected new approval for ' + activity.app);
      return owner.status === 'idle' && host.currentRequestId(ownerId) === requests.at(-1);
    });
    voice.changed(ownerId);
    await until(() => replies.length === requests.length);
    assert.ok(host.waitWorker(ownerId));
    const messages = host.view(ownerId).messages;
    assert.equal(messages.filter(m => m.role === 'user').length, requests.length);
    assert.equal(messages.at(-1)?.text, replies.at(-1));
    return replies.at(-1)!;
  }
  return { ...computer, say, confirm, approveNote, finish, stopPrivate, switches, trace, requests,
    hangUp: () => voice.close(), grant: () => mac.freefall.session(ownerId) };
}

function clickModel({ messages }: Request): Call | string {
  const last = messages.at(-1)!;
  const input = messages.findLast(m => m.role === 'user');
  assert.ok(input);
  const text = typeof input.content === 'string' ? input.content : input.content.map(part => part.text).join('');
  assert.ok(text.includes('【语音转写】'));
  if (last.role === 'user') return inspect;
  assert.equal(last.role, 'tool');
  if (!last.content.startsWith('{')) {
    const delivered = messages.some(m => m.role === 'tool' && m.content.includes('"route":"freefall"'));
    if (delivered) {
      assert.match(last.content, /变化|核对|不符|停止/u);
      return '尚未核实。';
    }
    assert.match(last.content, /停止|拒绝|取消|过期/u);
    return '未操作。';
  }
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
  const { pid, window } = result;
  // Bind the worker's simulated selection to a unique currently available
  // control in the actual user message, never a fixed coordinate or ID.
  const candidates = result.elements.filter((e:{canPress:boolean;label:string}) => e.canPress && text.includes(e.label));
  assert.equal(candidates.length, 1);
  const [key] = candidates;
  const action = result.inputMode === 'needsForeground' ? { action: 'bringToFront' } : { action: 'click', x: key.x, y: key.y };
  return { name: 'mac_input', args: { pid, window, ...action } };
}

// Simulate only the interpretation tool arguments. Host and native test
// adapter must independently resolve the target, calculate and read it back.
const firstClick = {operation:'operate',app:app.name,steps:[{kind:'click',input:'3'}]};
const multiply = {operation:'calculate',app:app.name,calculation:{left:120,operator:'×',right:36,unit:'元'}};
const split = (right:number) => ({operation:'calculate',followup:true,
  calculation:{left:'total',operator:'÷',right,share:'组'}});

test('Personal voice via Pi worker: one scoped foreground click and same-window readback (synthetic)', async t => {
  const f = await fixture(t, clickModel);
  await f.say('在计算器点击数字 3', firstClick);
  await f.confirm('freefallAllow');
  assert.equal(await f.finish(), '已核对显示值 3。');
  assert.equal(f.requests.length, 1);
  assert.equal(f.state.posts, '3');
  assert.deepEqual(f.state.reads, ['0', '0', '3']);
  assert.deepEqual(f.trace.slice(0, -1), ['mac_inspect', 'mac_input', 'mac_inspect', 'mac_input', 'mac_inspect']);
});

for (const bound of [false,true])
test('Only a new turn may reuse a spoken task grant, which ends with the call (synthetic, bound=' + bound + ')', async t => {
  const f = await fixture(t, clickModel, bound);
  await f.say('在计算器点击数字 3', firstClick);
  await f.confirm('freefallAllow', true);
  assert.equal(await f.finish(), '已核对显示值 3。');
  const grant = f.grant();
  assert.ok(grant);
  await f.say('再点 4', {operation:'operate',followup:true,steps:[{kind:'click',input:'4'}]});
  assert.equal(await f.finish(), '已核对显示值 34。');
  assert.equal(f.state.posts, '34');
  assert.equal(f.grant()?.token, grant.token);
  f.hangUp();
  assert.equal(f.grant(), undefined);
});

test('Personal voice cancellation reaches the worker before any controls or input (synthetic)', async t => {
  const f = await fixture(t, clickModel);
  await f.say('在计算器点击数字 3', firstClick);
  await f.confirm('freefallStop');
  assert.equal(await f.finish(), '未操作。');
  assert.equal(f.state.posts, '');
  assert.deepEqual(f.state.reads, []);
});

function budgetModel({ messages }: Request, turn: number): Call | string {
  const last = messages.at(-1)!;
  if (last.role === 'user') {
    const facts = messages.at(-2)!.content;
    const prompt = typeof facts === 'string' ? facts : facts.map(item => item.text).join('\n');
    assert.match(prompt, /mac_calculate/);
    const context = prompt.split('不授权操作。').at(-1)!;
    const record = context.startsWith('{') ? JSON.parse(context) : undefined;
    if (record?.note) {
      const { title, text, account, folder, action } = record.note;
      return { name: 'mac_note', args: { bundleId: notes.bundleId, action, title, text, account, folder } };
    }
    if (turn === 2) {
      assert.equal(record?.calculator?.expectedDisplay, 4320);
      assert.equal(record?.verified[0].value, 4320);
    }
    return inspect;
  }
  assert.equal(last.role, 'tool');
  assert.match(last.content, /"macAction"/u);
  const { macAction, result } = JSON.parse(last.content);
  if (macAction === 'mac_inspect') {
    const { pid, window } = result;
    return { name: 'mac_calculate', args: { pid, window } };
  }
  if (macAction === 'mac_note') {
    assert.doesNotMatch(last.content, /历史成本记录|另一条同名记录|local-id|cloud-id/);
    if (result.state === 'choose') {
      assert.deepEqual(result.candidates.map((v: {account: string}) => v.account), ['我的 Mac', 'iCloud']);
      assert.equal(result.verified, false);
      return '请指定账户。';
    }
    if (result.state === 'unknown' && !result.verified) return '追加结果待核对。';
    assert.equal(result.state, 'observed');
    assert.equal(result.verified, true);
    return '已核对原笔记。';
  }
  assert.equal(macAction, 'mac_calculate');
  assert.equal(result.window, target.window);
  assert.equal(result.pid, target.pid);
  assert.equal(result.verified, true);
  return '同窗读数 ' + result.value + ' 元。';
}

test('Personal voice keeps verified operands and window across arithmetic follow-ups (synthetic)', async t => {
  const f = await fixture(t, budgetModel);
  await f.say('用计算器算一下，120份物料，每份36元，一共多少钱？', multiply);
  await f.confirm('freefallAllow', true);
  assert.equal(await f.finish(), '同窗读数 4320 元。');
  assert.equal(f.state.posts, '120×36=');
  const consent = f.grant();
  assert.ok(consent);
  await f.say('那四组平摊呢？', split(4));
  assert.equal(await f.finish(), '同窗读数 1080 元。');
  assert.equal(f.state.posts, '120×36=÷4=');
  assert.equal(f.grant()?.token, consent.token);
  await f.say('分三组……等等，六组。', split(6));
  assert.equal(await f.finish(), '同窗读数 720 元。');
  assert.equal(f.state.posts, '120×36=÷4=4320÷6=');
  assert.equal(f.grant()?.token, consent.token);
});

test('Voice across apps: disambiguate, append once, recover missing readback without replay (synthetic)', async t => {
  const f = await fixture(t, budgetModel);
  await f.say('用计算器算一下，120份物料，每份36元，一共多少钱？', multiply);
  await f.confirm('freefallAllow', true);
  assert.equal(await f.finish(), '同窗读数 4320 元。');
  await f.say('那四组平摊呢？', split(4));
  assert.equal(await f.finish(), '同窗读数 1080 元。');
  const { notebook } = f;
  const text = '总额 4,320 元\n每组分摊 1,080 元';
  await f.say('把这两个数记到「校园活动」的预算备忘录里。', {operation:'note',note:{action:'append',...note}});
  await f.approveNote(/校园活动.*预算备忘录/u, /查找/u, text);
  assert.equal(await f.finish(), '请指定账户。');
  assert.equal(notebook.writes, 0);
  assert.equal(f.grant(), undefined);
  notebook.failReadback = true;
  await f.say('我的 Mac 那份', {operation:'note',followup:true,note:{action:'append',account:'我的 Mac'}});
  const scope = /我的 Mac.*校园活动.*预算备忘录/u;
  await f.approveNote(scope, /追加/u, text);
  assert.equal(await f.finish(), '追加结果待核对。');
  assert.equal(notebook.writes, 1);
  notebook.failReadback = false;
  await f.say('再来一次。', {operation:'note',followup:true,note:{action:'check'}});
  await f.approveNote(scope, /仅核对/u, text);
  assert.equal(await f.finish(), '已核对原笔记。');
  assert.equal(notebook.writes, 1);
  assert.equal(notebook.pages[0].body, original + '\n' + text);
  assert.equal(notebook.pages[1].body, '另一条同名记录');
});

for (const fault of ['unchanged', 'other-window'] as const)
  test('No verified result or second click after ' + fault + ' readback (synthetic)', async t => {
    const f = await fixture(t, clickModel);
    f.state.readback = fault;
    await f.say('在计算器点击数字 3', firstClick);
    await f.confirm('freefallAllow');
    assert.equal(await f.finish(), '尚未核实。');
    assert.equal(f.state.posts, '3');
    assert.equal(f.state.reads.length, 3);
  });

// A classified scene is encountered only at delivery. The synthetic native
// adapter refuses unless the Host forwards the current policy in the call.
for (const screen of [false, true]) for (const sensitive of [false, true])
  test('Voice task meets a sensitive scene, screen=' + screen + ', sensitive=' + sensitive + ' (synthetic)', async t => {
    const f = await fixture(t, clickModel);
    f.state.scene = 'sensitive';
    await f.switches(screen, sensitive);
    await f.say('在计算器点击数字 3', firstClick);
    await f.confirm('freefallAllow', true);
    if (sensitive) {
      assert.equal(await f.finish(), '已核对显示值 3。');
      assert.equal(f.state.posts, '3');
      assert.ok(f.grant());
    } else {
      await f.stopPrivate();
      assert.equal(f.state.posts, '');
      assert.equal(f.grant(), undefined);
    }
    assert.deepEqual(f.state.policyAtInput, [sensitive]);
    assert.equal(f.events.includes('screenshot'), false);
  });

test('OS-protected target still stops with both preferences granted (synthetic)', async t => {
  const f = await fixture(t, clickModel);
  f.state.scene = 'protected';
  await f.switches(true, true);
  await f.say('在计算器点击数字 3', firstClick);
  await f.confirm('freefallAllow', true);
  await f.stopPrivate();
  assert.deepEqual(f.state.policyAtInput, [true]);
  assert.equal(f.state.posts, '');
  assert.equal(f.grant(), undefined);
});
