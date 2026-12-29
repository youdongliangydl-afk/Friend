import assert from 'node:assert/strict';
import test from 'node:test';
import { FreefallConsent } from '../src/pi/freefall-consent';
import type { DesktopPlan } from '../src/pi/freefall-plan';

const owner = 'personal';
const windowA = { pid: 11, window: 'A', title: '计数', id: 'sheet-A' };
const bundle = 'test.arithmetic';
const click = (input: string) => ({ kind: 'click', action: '点击', input });
const simple = (kind: string) => ({ launch: false, steps: [{ kind, action: kind }] });
const single = { launch: false, steps: [click('7')] };
type Details = NonNullable<Parameters<FreefallConsent['authorize']>[7]>;
type Target = NonNullable<Parameters<FreefallConsent['authorize']>[6]>;
type Activity = NonNullable<ReturnType<FreefallConsent['view']>> & { allowOnce?: true; taskLabel?: string };
function arithmetic(left: number, right: number): DesktopPlan {
  const plan = { launch: false, steps: Array.from(left + '+' + right + '=', click),
    calculation: { left, right, expected: left + right, operator: '+' as const } };
  return plan;
}

function host() {
  let now = 5_000;
  let identity = 'local/model-A';
  const c = new FreefallConsent(() => now, () => {}, () => identity);
  const view = () => c.view(owner) as Activity | undefined;
  const ask = (request: string, details: Partial<Details> = {}, target: Target = windowA,
      appBundle = bundle, app = '计数器') => c.authorize(owner, request, appBundle, app, new AbortController().signal,
    () => true, target, { voice: true, calculator: true, entryId: request, taskId: 'budget', taskLabel: '费用核算',
      modelLabel: '本机 A', perception: 'controls', plan: single, ...details });
  const allow = (again = false) => c.answer(owner, view()!.token, 'freefallAllow', again);
  const inspect = (request: string, signal: AbortSignal) => {
    c.begin(request, signal, 'mac_inspect', {}, undefined, undefined, false);
    c.completed(request, signal, 'mac_inspect', windowA.pid);
    c.bind(request, bundle, windowA.pid, windowA.window, windowA.title);
  };
  const perform = (request: string, signal: AbortSignal, input: string) => {
    c.begin(request, signal, 'mac_input', { action: 'click' }, input, 480, true);
    c.completed(request, signal, 'mac_input');
    inspect(request, signal);
  };
  return { c, view, ask, allow, inspect, perform, advance: (delta: number) => { now += delta; },
    changeIdentity: () => { identity = 'cloud/model-B'; } };
}

test('different-length calculations share only the task deadline and category, never the operands or click count', async () => {
  const { c, view, ask, allow, perform, advance } = host();
  const first = arithmetic(12, 456);
  const pending = ask('initial', { plan: first });
  const expires = view()!.expiresAt;
  assert.equal(view()!.taskLabel, '费用核算');
  assert.equal(view()!.allowOnce, true);
  assert.equal(view()!.similarAction, '运算按键和读数');
  allow(true);
  const initial = await pending;
  for (const step of first.steps) perform('initial', initial, step.input!);
  c.end('initial');
  advance(34_000);
  c.admit(owner, 'next');
  const next = ask('next', { plan: arithmetic(9, 1) });
  assert.equal(view()!.reused, true);
  assert.equal(view()!.expiresAt, expires);
  const signal = await next;
  assert.throws(() => perform('next', signal, '1'));
  perform('next', signal, '9');
  advance(86_000);
  assert.equal(c.active('next'), false);
  assert.equal(c.session(owner), undefined);
  assert.throws(() => perform('next', signal, '+'));
  await assert.rejects(ask('next', { plan: arithmetic(9, 1) }));
  assert.ok(signal.aborted);
});

test('a new task, target, model, permission or source cannot reuse a previous click grant', async () => {
  const cases: [Partial<Details>?, Target?, string?, string?][] = [
    [{ taskId: 'new' }], [{ taskLabel: '新任务' }], [{ modelLabel: '云端' }], [{ voice: false }],
    [{ allowSensitive: true }], [{ perception: 'screen' }], [{}, { ...windowA, id: 'sheet-B' }],
    [{}, windowA, 'test.another'], [{}, windowA, bundle, '改名的应用'],
  ];
  for (const args of cases) {
    const { c, ask, allow, view } = host();
    const pending = ask('first');
    allow(true);
    await pending;
    const previous = c.session(owner)!;
    c.end('first');
    c.admit(owner, 'next');
    const next = ask('next', ...args);
    assert.equal(view()!.phase, 'confirm');
    assert.equal(c.session(owner), undefined);
    assert.throws(() => c.revoke(owner, previous.token));
    c.invalidate(owner);
    await assert.rejects(next);
  }
});

test('an approved plan is a snapshot. A late replacement or interleaved inspection cannot move its cursor', async () => {
  const { c, view, ask, allow } = host();
  const plan = { launch: false, steps: [click('3')] };
  const target = { ...windowA };
  const pending = ask('request', { plan }, target);
  plan.steps[0].input = '8';
  target.window = 'other';
  assert.equal(view()!.input, '3');
  allow();
  const signal = await pending;
  assert.equal(c.window('request')?.window, windowA.window);
  c.begin('request', signal, 'mac_inspect', {}, undefined, undefined, false);
  assert.throws(() => c.begin('request', signal, 'mac_input', { action: 'click' }, '3', 10, true));
  assert.throws(() => c.completed('request', signal, 'mac_input'));
  await assert.rejects(ask('request', { plan }));
  assert.ok(signal.aborted);
  assert.throws(() => c.completed('request', signal, 'mac_inspect'));
});

test('an app handoff requires a verified final action, invalidates the old device and asks for a fresh scope', async () => {
  const { c, view, ask, allow, inspect, advance } = host();
  const first = ask('task');
  allow(true);
  const signal = await first;
  const deadline = view()!.expiresAt;
  advance(30_000);
  assert.equal(c.switchTarget('task'), false);
  c.begin('task', signal, 'mac_input', { action: 'click' }, '7', 100, true);
  assert.equal(c.switchTarget('task'), false);
  c.completed('task', signal, 'mac_input');
  assert.equal(c.switchTarget('task'), false);
  inspect('task', signal);
  assert.ok(c.switchTarget('task'));
  assert.ok(signal.aborted);
  assert.equal(c.session(owner), undefined);
  const second = ask('task', { oneShot: true, calculator: false, plan: simple('read') },
    { ...windowA, pid: 22, window: 'B' }, 'test.text', '文稿');
  assert.equal(view()!.phase, 'confirm');
  assert.equal(view()!.expiresAt, deadline, 'a handoff cannot extend the original request');
  assert.equal(view()!.similarAction, undefined);
  assert.throws(() => allow(true));
  allow();
  const next = await second;
  assert.notEqual(next, signal);
  assert.throws(() => c.begin('task', signal, 'mac_inspect', {}, undefined, 100, false));
  c.end('task');
  await assert.rejects(ask('task'));
});

test('a handoff cannot restart an earlier app or continue past stop, hangup, identity or deadline changes', async () => {
  for (const reason of ['stop', 'hangup', 'identity', 'expire', 'replay', 'entry']) {
    const { c, ask, allow, perform, changeIdentity, advance } = host();
    const first = ask('task');
    allow();
    perform('task', await first, '7');
    assert.ok(c.switchTarget('task'));
    if (reason === 'stop') assert.ok(c.takeOver(owner));
    if (reason === 'hangup') c.endVoice(owner, []);
    if (reason === 'identity') changeIdentity();
    if (reason === 'expire') advance(120_000);
    await assert.rejects(ask('task', reason === 'entry' ? { entryId: 'new' } : {}, windowA,
      reason === 'replay' ? bundle : 'test.another'));
    assert.equal(c.stopped('task'), true);
  }
});

test('screen perception neither launches an app nor authorizes control. One-shot reads cannot enroll a task', async () => {
  const { c, view, ask } = host();
  await assert.rejects(ask('click', { preauthorized: true }));
  await assert.rejects(ask('launch', { preauthorized: true, plan: { ...simple('read'), launch: true } }));
  const signal = await ask('read', { preauthorized: true, plan: simple('read') });
  assert.equal(view()!.phase, 'active');
  assert.throws(() => c.begin('read', signal, 'mac_focus', {}, undefined, 100, false));
  assert.throws(() => c.begin('read', signal, 'mac_input', { action: 'click' }, '7', 100, true));
  assert.equal(c.session(owner), undefined);
  c.invalidate(owner);
  assert.ok(signal.aborted);
  assert.throws(() => c.begin('read', signal, 'mac_inspect', {}, undefined, 100, false));
});

test('compact confirmation allows read or calculator keys only. Append and capture are one-shot even in the main window', async () => {
  for (const details of [{}, { calculator: false }, { allowSensitive: true }, { oneShot: true },
    { plan: simple('read') }, { plan: simple('append') }, { plan: simple('capture') }]) {
    const { c, ask, allow, view } = host();
    const pending = ask('task', details);
    const kind = details.plan?.steps[0].kind;
    const eligible = kind === 'read' || !Object.keys(details).length;
    assert.equal(view()!.allowOnce, eligible ? true : undefined);
    if (kind === 'append' || kind === 'capture' || details.oneShot) assert.throws(() => allow(true));
    c.invalidate(owner);
    await assert.rejects(pending);
  }
});

test('hanging up invalidates pending, active and even much older queued speech turns, leaving typed control intact', async () => {
  for (const phase of ['confirm', 'active', 'idle', 'text']) {
    const { c, ask, allow, view } = host();
    const pending = ask('task', { voice: phase !== 'text' });
    const token = view()!.token;
    if (phase !== 'confirm') allow(true);
    const signal = phase === 'confirm' ? undefined : await pending;
    if (phase === 'idle') c.end('task');
    c.endVoice(owner, new Set(Array.from({ length: 320 }, (_, i) => 'queued-' + i)));
    await assert.rejects(ask('queued-0'));
    assert.throws(() => c.answer(owner, token, 'freefallAllow'));
    if (phase === 'text') {
      assert.ok(!signal!.aborted && c.session(owner));
      c.end();
      continue;
    }
    if (!signal) await assert.rejects(pending);
    else assert.ok(signal.aborted);
    assert.equal(c.session(owner), undefined);
    await assert.rejects(ask('task'));
  }
});

test('a claimed click and an inspection with no matching window title cannot release an app handoff', async () => {
  const { c, ask, allow } = host();
  const request = 'task';
  const pending = ask(request);
  allow(true);
  const signal = await pending;
  c.begin(request, signal, 'mac_input', { action: 'click' }, '7', 420, true);
  c.completed(request, signal, 'mac_input', windowA.pid, true);
  assert.equal(c.switchTarget(request), false);
  c.begin(request, signal, 'mac_inspect', {}, undefined, undefined, false);
  c.completed(request, signal, 'mac_inspect', windowA.pid);
  assert.equal(c.switchTarget(request), false);
  assert.throws(() => c.bind(request, bundle, windowA.pid, windowA.window));
  assert.ok(signal.aborted);
  assert.equal(c.session(owner), undefined);
  assert.equal(c.activity(owner)?.uncertain, true);
  assert.equal(c.switchTarget(request), false);
});

test('a takeover with sensitive operation enabled wins before approval, before post and before readback', async () => {
  for (const phase of ['confirm', 'beforePost', 'readback']) {
    const { c, ask, allow, view } = host();
    const pending = ask('task', { allowSensitive: true });
    const token = view()!.token;
    if (phase !== 'confirm') allow(true);
    const signal = phase === 'confirm' ? undefined : await pending;
    if (phase === 'readback') {
      c.begin('task', signal!, 'mac_input', { action: 'click' }, '7', 420, true);
      c.completed('task', signal!, 'mac_input');
    }
    assert.ok(c.takeOver(owner));
    assert.throws(() => c.answer(owner, token, 'freefallAllow'));
    assert.ok(c.stopped('task') && !c.session(owner));
    if (!signal) await assert.rejects(pending);
    else {
      assert.ok(signal.aborted);
      assert.throws(() => c.begin('task', signal, 'mac_input', { action: 'click' }, '7', 420, true));
      assert.throws(() => c.completed('task', signal, 'mac_input'));
      if (phase === 'readback') assert.equal(c.activity(owner)?.uncertain, true);
    }
    await assert.rejects(ask('task'));
  }
});

test('a hard OS block still closes input and stopping during recheck invalidates a late successful probe', async () => {
  const { c, ask, allow } = host();
  c.setPrivacyHandler(() => true);
  const pending = ask('task', { allowSensitive: true });
  allow(true);
  const signal = await pending;
  c.begin('task', signal, 'mac_input', { action: 'click' }, '7', 420, true);
  c.protect('task', signal, true);
  assert.ok(signal.aborted);
  assert.equal(c.session(owner), undefined);
  assert.equal(c.activity(owner)?.phase, 'private');
  assert.equal(c.activity(owner)?.input, undefined);
  const token = c.activity(owner)!.token;
  const waiting = c.waitForDecision('task', new AbortController().signal);
  const probe = c.recheck(owner, token, async target => {
    c.invalidate(owner);
    return target;
  });
  await assert.rejects(probe);
  assert.equal(await waiting, false);
  assert.equal(c.activity(owner), undefined);
  await assert.rejects(ask('task'));
});

test('the same sequence of clicks and typing cannot borrow approval for a different set of fields', async () => {
  const { c, view, ask, allow } = host();
  function form(field: string, text: string) {
    const plan = { launch: false, steps: [
      { ...click(field), action: '聚焦字段', field: true as const },
      { kind: 'type', input: text, action: '填写并核对', field: true as const },
    ] };
    return { plan, calculator: false, allowSensitive: true };
  }
  const initial = ask('first', form('说明', '合成文稿'));
  assert.equal(view()!.similarAction, '聚焦并填写指定字段');
  allow(true);
  await initial;
  assert.doesNotMatch(JSON.stringify(c.session(owner)), /说明|合成文稿/);
  c.end('first');
  c.admit(owner, 'second');
  const next = ask('second', form('金额', '135'));
  assert.equal(view()!.phase, 'confirm');
  assert.equal(c.session(owner), undefined);
  c.takeOver(owner);
  await assert.rejects(next);
});
