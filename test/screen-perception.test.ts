import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import test from 'node:test';
import type { VoiceDesktopPlan } from '../src/pi/freefall-voice';
import { ScreenPerception, isPerceptionIntent, isPerceptionRequest } from '../src/pi/screen-perception';
import type { FreefallActivity } from '../src/pi/doro-mac-types';
import { defaultMacPolicy } from '../src/pi/doro-mac-policy';

const identity = { pid: 68, window: 'synthetic-document' };
const target = { ...identity, bundleId: 'test.synthetic', app: '资料预览', frontmost: true,
  title: 'title-never-disclosed', bounds: { x: -100, y: 15, width: 800, height: 640 } };
const region = { x: 40, y: 510, width: 690, height: 90 };
type Fields = Record<string, unknown>;

function fixture(screenPerception = true) {
  const status = { accessibility: true, screenCapture: true, inputMonitoring: false, inputPosting: false };
  const policy = { ...defaultMacPolicy(), screenPerception };
  const state = { valid: true, grant: true, time: 1000 };
  const controller = new AbortController();
  const events: FreefallActivity[] = [];
  const calls: { action: string; args: Fields }[] = [];
  const service = new ScreenPerception(() => state.time, owner => {
    const activity = service.activity(owner);
    if (activity) events.push(activity);
  });
  const model = { id: 'route', label: '本机 · 合成模型', valid: () => state.grant, images: true };
  const voicePlan:VoiceDesktopPlan = {reading:true,launch:false,steps:[{kind:'read',action:'查看窗口'}]};
  const data = {
    owner: 'owner', request: 'read', entryId: 'entry', text: '看看当前窗口的价格说明', voice: true, voicePlan,
    valid: () => state.valid, signal: controller.signal, model, policy: () => policy,
    notifyPrivate: () => { calls.push({ action: 'mute', args: {} }); },
    native: async (action: string, args: Fields): Promise<Fields> => {
      calls.push({ action, args });
      if (action === 'status') return { ...status };
      if (action === 'freefallTarget') return { ...target };
      if (action === 'inspect') return { ...target, windows: [{ title: 'unrelated-document' }],
        elements: [{ id: 'not-a-control-token', role: 'AXStaticText', label: '价目', value: '合成数值', x: 120 }] };
      if (action === 'screenshot') return { ...target, scope: args.scope, region: args.region,
        jpeg: '/9j/synthetic', width: 690, height: 90, recognized: '合成画面', extra: 'unrelated-document' };
      throw Error('unexpected native action');
    },
  };
  const read = (name: string, args: Fields = {}) => service.read({ ...data, name, args });
  const dispatch = (reply: Fields) => service.checkDispatch(data.owner, data.request, model.id, [String(reply.perceptionTicket)]);
  const inspect = () => read('mac_inspect');
  const capture = (options: Fields = { scope: 'region', region }) => read('mac_screenshot', { ...identity, ...options });
  const ready = async () => {
    const info = await inspect();
    assert.equal(await dispatch(info), true);
    return info;
  };
  const activity = () => service.activity(data.owner);
  return { state, policy, model, controller, status, calls, events, data, service, read, ready, inspect, capture, dispatch, activity };
}

test('只接受指向当前画面的查看意图，控制动作、否定、转述和普通问题不能当作看屏授权', () => {
  for (const text of ['帮我看看，这份报价含税吗？', '这屏幕上写了什么', '看看当前窗口', '只看页脚', '【语音转写】读取这张图片'])
    assert.equal(isPerceptionIntent(text), true, text);
  for (const text of ['不要看屏幕', '“看看屏幕”', '请点击窗口的按钮', '查看窗口后输入数字', '报价含税吗？', '如何查看屏幕', '屏幕可以调节亮度吗？', '不是让你看屏幕', '拒绝查看屏幕'])
    assert.equal(isPerceptionIntent(text), false, text);
  assert.equal(isPerceptionRequest('看看当前窗口', 'mac_input', {}), false);
});

test('直接感知独立于控制和旧截图权限，先读单窗控件，不发可操作标识且不访问其他窗口', async () => {
  const f = fixture();
  f.status.screenCapture = false;
  f.model.images = false;
  const data = await f.ready();
  assert.equal(f.policy.control, 'off');
  assert.equal(f.policy.visual, false);
  assert.match(JSON.stringify(data), /合成数值/);
  assert.doesNotMatch(JSON.stringify(data), /unrelated-document|not-a-control-token|title-never-disclosed/);
  assert.deepEqual(f.calls.filter(c => c.action !== 'status'), [
    { action: 'freefallTarget', args: { perceptionTarget: true } },
    { action: 'inspect', args: { ...identity, bundleId: target.bundleId, singleWindow: true } },
    { action: 'freefallTarget', args: { perceptionTarget: true, pid: target.pid, bundleId: target.bundleId } },
  ]);
  assert.deepEqual(f.events.map(v => v.phase), ['active']);
  assert.equal(f.events[0].perception, 'controls');
  await assert.rejects(f.capture(), /模型/);
  assert.equal(f.calls.some(c => c.action === 'screenshot'), false);
});

test('范围逐级选择，预授免弹窗，局部原样裁剪，读图回执只能投递给原会话和原模型一次', async () => {
  const f = fixture();
  await f.ready();
  f.data.text = '比较屏幕上两个窗口的价格说明';
  f.data.voicePlan.region = 'screen';
  for (const scope of ['region', 'window', 'screen']) {
    const args = scope === 'region' ? { scope, region } : { scope };
    const reply = await f.capture(args);
    assert.equal(f.activity()?.perception, scope);
    assert.equal(f.activity()?.modelLabel, f.model.label);
    assert.deepEqual(f.calls.findLast(c => c.action === 'screenshot')?.args,
      { ...identity, ...args, bundleId: target.bundleId });
    assert.match(JSON.stringify(reply), /合成画面/);
    assert.doesNotMatch(JSON.stringify(reply), /title-never-disclosed|unrelated-document/);
    const ticket = [String(reply.perceptionTicket)];
    for (const [owner, request, route] of [['other', 'read', 'route'], ['owner', 'wrong', 'route'], ['owner', 'read', 'new']])
      assert.equal(await f.service.checkDispatch(owner, request, route, ticket), false);
    assert.equal(await f.dispatch(reply), true);
    assert.equal(await f.dispatch(reply), false);
  }
  assert.equal(f.events.some(v => v.phase === 'confirm'), false);
});

test('无持续授权时先只给窗口尺寸，一次确认核对模型去向、蓝框、本人和令牌，不能重用', async () => {
  const f = fixture(false);
  f.policy.visual = true;
  const info = await f.ready();
  assert.deepEqual(info.bounds, { width: 800, height: 640 });
  assert.doesNotMatch(JSON.stringify(info), /合成数值|title-never-disclosed|test.synthetic/);
  const pending = f.capture();
  await setImmediate();
  const view = f.activity()!;
  assert.equal(view.phase, 'confirm');
  assert.equal(view.modelLabel, f.model.label);
  assert.deepEqual(view.perceptionRegion, { ...region, windowWidth: 800, windowHeight: 640 });
  assert.equal(f.calls.some(c => ['inspect', 'screenshot'].includes(c.action)), false);
  assert.throws(() => f.service.answer('other', view.token, 'perceptionAllow'));
  assert.throws(() => f.service.answer('owner', 'stale', 'perceptionAllow'));
  f.service.answer('owner', view.token, 'perceptionAllow');
  assert.throws(() => f.service.answer('owner', view.token, 'perceptionAllow'));
  assert.equal(await f.dispatch(await pending), true);
  await assert.rejects(f.capture());
  assert.equal(f.calls.filter(c => c.action === 'screenshot').length, 1);
});

test('拒绝、停止、撤销、取消、模型切换或超时后，不读图、不转交，拒绝后给文字替代', async () => {
  for (const outcome of ['deny', 'stop', 'abort', 'expire', 'model', 'system', 'end']) {
    const f = fixture(false);
    await f.ready();
    const pending = f.capture();
    await setImmediate();
    const view = f.activity()!;
    if (outcome === 'abort') f.controller.abort();
    else if (outcome === 'system') f.service.invalidate('owner', { accessibility: true, screenCapture: false });
    else if (outcome === 'end') f.service.end('read');
    else if (outcome === 'stop') f.service.stop('owner');
    else {
      if (outcome === 'expire') f.state.time += 120_001;
      if (outcome === 'model') f.state.grant = false;
      f.service.answer('owner', view.token, outcome === 'deny' ? 'perceptionDeny' : 'perceptionAllow');
    }
    await assert.rejects(pending, /文字|感知/);
    assert.equal(f.activity(), undefined);
    await assert.rejects(f.inspect());
    assert.equal(f.calls.some(c => c.action === 'screenshot'), false);
  }
});

test('业务、用户、系统、模型任一在取图后变化，阻止下一次提交，重新打开不能让旧请求复活', async () => {
  for (const outcome of ['takeover', 'policy', 'abort', 'model', 'system', 'scope', 'expired', 'session']) {
    const f = fixture();
    await f.ready();
    const image = await f.capture();
    if (outcome === 'takeover') f.service.stop('owner');
    if (outcome === 'policy') f.policy.screenPerception = false;
    if (outcome === 'abort') f.controller.abort();
    if (outcome === 'model') f.state.grant = false;
    if (outcome === 'system') f.status.screenCapture = false;
    if (outcome === 'scope') f.model.images = false;
    if (outcome === 'expired') f.state.time += 120_000;
    if (outcome === 'session') f.state.valid = false;
    assert.equal(await f.dispatch(image), false, outcome);
    f.policy.screenPerception = f.model.images = f.state.valid = f.state.grant = f.status.screenCapture = true;
    assert.equal(await f.dispatch(image), false);
    await assert.rejects(f.inspect());
  }
});

test('越界、整窗伪装、额外授权字段、无前序观察以及目标变更均拒绝', async () => {
  for (const options of [{ scope: 'region', region: { ...region, x: 300 } },
    { scope: 'region', region: { x: 0, y: 0, width: 800, height: 640 } }, { scope: 'window' },
    { scope: 'screen' }, { scope: 'region', region, allowSensitive: true }]) {
    const f = fixture(false);
    await f.ready();
    await assert.rejects(f.capture(options));
    assert.equal(f.calls.some(c => c.action === 'screenshot'), false);
  }
  const f = fixture();
  await assert.rejects(f.capture());
  const g = fixture(false);
  await g.ready();
  const pending = g.capture();
  await setImmediate();
  // The same callback may be executing while the underlying app changes.
  const oldWindow = target.window;
  target.window = 'other-window';
  try {
    g.service.answer('owner', g.activity()!.token, 'perceptionAllow');
    await assert.rejects(pending, /窗口/);
    assert.equal(g.calls.some(c => c.action === 'screenshot'), false);
  } finally { target.window = oldWindow; }
});

test('即使原生替身返回迟到画面、错误裁剪或强保护，也不创建可派发的票据', async () => {
  for (const cause of ['late', 'wrong-region', 'protected']) {
    const f = fixture();
    await f.ready();
    const native = f.data.native;
    f.data.native = async (action, args) => {
      const reply = await native(action, args);
      if (action === 'screenshot') {
        if (cause === 'late') f.service.stop('owner');
        if (cause === 'wrong-region') reply.region = { ...region, y: 3 };
        if (cause === 'protected') reply.freefallPrivacy = 'protected';
      }
      return reply;
    };
    await assert.rejects(f.capture());
    assert.equal(f.calls.some(c => c.action === 'mute'), cause === 'protected');
    assert.equal(f.activity(), undefined);
  }
});

test('同模型追问绑定同窗局部并读取新画面，不回传外围控件或沿用旧图', async () => {
  const f = fixture();
  await f.ready();
  assert.equal(await f.dispatch(await f.capture()), true);
  f.service.end('read');
  f.data.voicePlan.followup = true;
  const text = f.service.followup('owner', 'again', '这次呢？', 'route', f.data.voicePlan);
  assert.ok(text);
  Object.assign(f.data, { request: 'again', entryId: 'again-entry', text });
  const info = await f.ready();
  assert.deepEqual(info.allowedRegion, region);
  assert.equal('elements' in info, false);
  const native = f.data.native;
  f.data.native = async (action, args) => {
    const reply = await native(action, args);
    if (action === 'screenshot') reply.recognized = '合成第二版';
    return reply;
  };
  const next = await f.capture();
  assert.equal(next.recognized, '合成第二版');
  assert.equal(await f.dispatch(next), true);
  await assert.rejects(f.capture({ scope: 'window' }), /上次核对范围/);
  assert.equal(f.calls.filter(c => c.action === 'screenshot').length, 2);
});

test('单次授权再问同一局部仍要本人确认，拒绝时不获取第二帧', async () => {
  const f = fixture(false);
  await f.ready();
  const first = f.capture();
  await setImmediate();
  f.service.answer('owner', f.activity()!.token, 'perceptionAllow');
  assert.equal(await f.dispatch(await first), true);
  f.service.end('read');
  f.data.voicePlan.followup = true;
  const text = f.service.followup('owner', 'again', '现在呢', 'route', f.data.voicePlan);
  assert.ok(text);
  Object.assign(f.data, { request: 'again', entryId: 'again-entry', text });
  await f.ready();
  const second = f.capture();
  await setImmediate();
  assert.equal(f.activity()?.phase, 'confirm');
  f.service.answer('owner', f.activity()!.token, 'perceptionDeny');
  await assert.rejects(second, /直接口述/);
  assert.equal(f.calls.filter(c => c.action === 'screenshot').length, 1);
});

test('模型范围只准局部时省略控件原文，不接受越界像素，撤销和切换模型使追问失效', async () => {
  for (const cause of ['outside', 'route', 'expired', 'revoke']) {
    const f = fixture();
    Object.assign(f.model, { region });
    const info = await f.ready();
    assert.equal('elements' in info, false);
    assert.equal(await f.dispatch(await f.capture()), true);
    if (cause === 'outside') {
      await assert.rejects(f.capture({ scope: 'region', region: { ...region, x: region.x + 1 } }));
    } else {
      f.service.end('read');
      if (cause === 'expired') f.state.time += 120_001;
      f.data.voicePlan.followup = true;
      const text = f.service.followup('owner', 'another', '这次呢', cause === 'route' ? 'different' : 'route',f.data.voicePlan);
      if (cause === 'revoke') {
        assert.ok(text);
        f.service.stop('owner');
        Object.assign(f.data, { request: 'another', entryId: 'another-entry', text });
        await assert.rejects(f.inspect());
      } else assert.equal(text, undefined);
    }
    assert.equal(f.calls.filter(c => c.action === 'screenshot').length, 1);
  }
});

test('直接授权尊重本人限定的页脚、页眉和窗口范围，不能扩大到外围', async () => {
  for (const [text, y, position] of [['只看当前窗口页脚', 0, 'bottom'], ['只看当前窗口页眉', 460, 'top']] as const) {
    const f = fixture();
    f.data.text = text;
    f.data.voicePlan.region = position;
    await f.ready();
    await assert.rejects(f.capture({ scope: 'region', region: { ...region, y } }), /超出本人指定/);
    assert.equal(f.calls.some(c => ['inspect', 'screenshot'].includes(c.action)), false);
  }
  const g = fixture();
  await g.ready();
  await assert.rejects(g.capture({ scope: 'screen' }), /窗口/);
  assert.equal(g.calls.some(c => c.action === 'screenshot'), false);
});

test('取图后提交前复查目标身份，原窗口变化即使系统权限仍在也不派发', async () => {
  const f = fixture();
  await f.ready();
  const native = f.data.native;
  let changed = false;
  f.data.native = async (action, args) => {
    const reply = await native(action, args);
    return changed && action === 'freefallTarget' ? { ...reply, window: 'replacement' } : reply;
  };
  const image = await f.capture();
  changed = true;
  assert.equal(await f.dispatch(image), false);
  assert.equal(f.calls.filter(c => c.action === 'screenshot').length, 1);
});
