import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  checkMacAction,
  defaultMacPolicy,
  parsePerceptionTarget,
  patchMacPolicy,
  restoreMacPolicy,
  type MacPolicy,
} from '../src/pi/doro-mac-policy';

const target = { pid: 301, window: 'Window1', element: 'Button1' };
const draft = { to: 'user@example.org', subject: '主题', body: '只生成草稿' };
const options = defaultMacPolicy();
const all = patchMacPolicy(options, { control: 'interact', mail: 'draft' });
test('Mac access requires explicit per-feature grants, rejects unsupported action names, and honors emergency stop', () => {
  assert.deepEqual(options, {
    control: 'off',
    mail: 'off',
    visual: false,
  });
  const actions: Record<string, Record<string, unknown>> = {
    mac_inspect: {},
    mac_press: target,
    mac_insert: { ...target, text: '自然语言\n第二行' },
    mail_list: { limit: 10 },
    mail_draft: draft,
  };
  for (const [name, args] of Object.entries(actions)) {
    assert.throws(() => checkMacAction(options, false, name, args));
    assert.throws(() => checkMacAction(all, true, name, args), /暂停/);
    assert.throws(() => checkMacAction(all, false, name, { ...args, unexpected: true }));
    const result = checkMacAction(all, false, name, args);
    assert.deepEqual(result, args);
    assert.notEqual(result, args);
  }
  for (const name of ['mail_send', 'mac_delete', 'calendar_write', 'press'])
    assert.throws(() => checkMacAction(all, false, name, {}));
  const read = patchMacPolicy(all, { control: 'read', mail: 'read' });
  assert.deepEqual(checkMacAction(read, false, 'mac_inspect', {}), {});
  assert.throws(() => checkMacAction(read, false, 'mail_draft', draft));
  assert.throws(() => checkMacAction(read, false, 'mac_press', target));
  assert.throws(() => checkMacAction(read, false, 'mac_insert', { ...target, text: 'a' }));
});
test('invalid or inherited settings, fields and header or address injection are rejected', () => {
  for (const value of [
    null,
    undefined,
    [],
    { control: 'any' },
    { mail: 'send' },
    { calendar: 1 },
    { watchCalendar: 'yes' },
    { calendar: true },
    { watchCalendar: true },
    Object.create({ mail: 'draft' }),
    { [Symbol()]: true },
    {
      get control() {
        throw Error('leak');
      },
    },
  ])
    assert.throws(
      () => patchMacPolicy(options, value),
      (e) => e instanceof Error && !e.message.includes('leak'),
    );
  for (const value of [
    '',
    'a,b@c.org',
    'two@example.org\nCc:x',
    'a@b.com,c@d.com',
    'a@example.org;another@example.org',
  ])
    assert.throws(() => checkMacAction(all, false, 'mail_draft', { ...draft, to: value }));
  for (const invalid of [{ subject: 'a\nb' }, { subject: 'a'.repeat(201) }, { body: 'a'.repeat(8001) }])
    assert.throws(() => checkMacAction(all, false, 'mail_draft', { ...draft, ...invalid }));
  for (const limit of [0, -1, 21, 2.5, '3', NaN, Infinity])
    assert.throws(() => checkMacAction(all, false, 'mail_list', { limit }));
  for (const invalid of [{ pid: 0 }, { window: '  ' }, { element: null }, { pid: 1.1 }])
    assert.throws(() => checkMacAction(all, false, 'mac_press', { ...target, ...invalid }));
  for (const text of ['', '\x00', 'a'.repeat(4001)])
    assert.throws(() => checkMacAction(all, false, 'mac_insert', { ...target, text }));
});
test('removed calendar policy keys are stripped on restore while other choices are kept', () => {
  const legacy: MacPolicy & { calendar: boolean; watchCalendar: boolean } = {
    control: 'read',
    mail: 'draft',
    calendar: true,
    watchCalendar: true,
    visual: true,
  };
  const restored = restoreMacPolicy(legacy);
  assert.deepEqual(restored, { control: 'read', mail: 'draft', visual: true });
  assert.ok(!('calendar' in restored) && !('watchCalendar' in restored));
  assert.deepEqual(patchMacPolicy(legacy, { mail: 'read' }), {
    control: 'read',
    mail: 'read',
    visual: true,
  });
  for (const patch of [
    { calendar: true },
    { calendar: false },
    { watchCalendar: true },
    { control: 'interact', calendar: true },
  ])
    assert.throws(() => patchMacPolicy(restored, patch));
  assert.throws(() => checkMacAction(legacy, false, 'calendar_list', { days: 1 }));
  assert.deepEqual(checkMacAction(legacy, false, 'mail_list', { limit: 2 }), { limit: 2 });
  assert.throws(() => patchMacPolicy(options, { ...options, calendar: true }));
});

test('screen perception and sensitive-scene preferences are independent of each other and desktop control', () => {
  for (const screenPerception of [false, true]) {
    for (const allowSensitive of [false, true]) {
      const policy = patchMacPolicy(options, { screenPerception, allowSensitive });
      assert.equal(policy.screenPerception === true, screenPerception);
      assert.equal(policy.allowSensitive === true, allowSensitive);
      assert.equal(policy.visual, false);
      assert.equal(policy.control, 'off');
      assert.equal(policy.foreground, undefined);
      assert.deepEqual(restoreMacPolicy(policy), policy);
      assert.deepEqual(patchMacPolicy(policy, { screenPerception: false, allowSensitive: false }), options);
      assert.throws(() => checkMacAction(policy, false, 'mac_inspect', {}));
      assert.throws(() => checkMacAction(policy, false, 'mac_press', target));
      assert.throws(() => checkMacAction(policy, false, 'mail_draft', draft));
      const inspect = () => checkMacAction(policy, false, 'mac_inspect', {}, 'personalPerception');
      if (screenPerception) assert.deepEqual(inspect(), {});
      else assert.throws(inspect);
    }
  }
  const old = { ...all, foreground: true, visual: true };
  const granted = patchMacPolicy(old, { allowSensitive: true, screenPerception: true });
  assert.deepEqual(patchMacPolicy(granted, { screenPerception: false }), { ...old, allowSensitive: true });
  assert.deepEqual(patchMacPolicy(granted, { allowSensitive: false }), { ...old, screenPerception: true });
  assert.deepEqual(patchMacPolicy(granted, { control: 'off' }), {
    control: 'off', visual: true, mail: 'draft', screenPerception: true, allowSensitive: true,
  });
});

test('policy restore and patch reject malformed, inherited and accessor grants', () => {
  for (const key of ['screenPerception', 'allowSensitive']) {
    for (const invalid of [undefined, 1, 'true', null, [], {}]) {
      assert.throws(() => patchMacPolicy(all, { [key]: invalid }), /策略无效/);
      assert.throws(() => restoreMacPolicy({ ...all, [key]: invalid }), /策略无效/);
    }
    const inherited = Object.assign(Object.create({ [key]: true }), all);
    assert.throws(() => restoreMacPolicy(inherited), /策略无效/);
    const getter = Object.defineProperty({ ...all }, key, { get() { throw Error('getter'); } });
    assert.throws(() => patchMacPolicy(all, getter), /策略无效/);
    assert.throws(() => restoreMacPolicy(getter), /策略无效/);
  }
});

const windowTarget = { pid: 42, window: 'quote-window' };
const region = { x: 0, y: 10, width: 60, height: 20 };
const localTarget = { ...windowTarget, scope: 'region', region };

test('only the trusted Personal route can apply screen perception, and it cannot authorize input', () => {
  const legacy = { ...all, visual: true, foreground: true };
  const direct = patchMacPolicy(options, { screenPerception: true });
  assert.deepEqual(checkMacAction(legacy, false, 'mac_screenshot', windowTarget), windowTarget);
  assert.throws(() => checkMacAction(legacy, false, 'mac_screenshot', windowTarget, 'personalPerception'));
  assert.throws(() => checkMacAction(legacy, false, 'mac_screenshot', localTarget));
  assert.throws(() => checkMacAction(direct, false, 'mac_screenshot', windowTarget));
  const once = (args: unknown) => checkMacAction(options, false, 'mac_screenshot', args, 'personalRegionOnce');
  const checked = once(localTarget);
  assert.deepEqual(checked, localTarget);
  assert.notEqual(checked.region, region);
  for (const args of [windowTarget, { ...windowTarget, scope: 'window' }, { ...windowTarget, scope: 'screen' }]) {
    assert.throws(() => once(args));
    assert.deepEqual(checkMacAction(direct, false, 'mac_screenshot', args, 'personalPerception'), args);
  }
  const allGrants = patchMacPolicy(legacy, { screenPerception: true, allowSensitive: true });
  for (const route of ['personalPerception', 'personalRegionOnce'] as const) {
    assert.throws(() => checkMacAction(allGrants, true, 'mac_screenshot', localTarget, route), /暂停/);
    assert.throws(() => checkMacAction(allGrants, false, 'mac_press', target, route));
    assert.throws(() => checkMacAction(allGrants, false, 'mail_draft', draft, route));
  }
  assert.throws(() => checkMacAction(allGrants, false, 'mac_inspect', {}, 'personalRegionOnce'));
  for (const fake of [{ allowSensitive: true }, { screenPerception: true }, { perception: 'personalRegionOnce' }]) {
    assert.throws(() => once({ ...localTarget, ...fake }));
    assert.throws(() => checkMacAction(allGrants, false, 'mac_apps', fake, 'personalPerception'));
    assert.throws(() => checkMacAction(allGrants, false, 'mac_press', { ...target, ...fake }));
  }
});

test('a malformed or incomplete region never expands into a window or screen capture', () => {
  for (const args of [
    { ...localTarget, pid: 0 },
    { ...localTarget, pid: 2 ** 31 },
    { ...localTarget, window: ' ' },
    { ...localTarget, window: 'w'.repeat(401) },
    { ...windowTarget, scope: 'region' },
    { ...localTarget, scope: 'screen' },
    { ...windowTarget, region },
    { ...windowTarget, scope: 'full' },
    { ...localTarget, region: { ...region, x: -1 } },
    { ...localTarget, region: { ...region, y: 0.5 } },
    { ...localTarget, region: { ...region, height: 0 } },
    { ...localTarget, region: { ...region, x: 1, width: Number.MAX_SAFE_INTEGER } },
    { ...localTarget, region: { ...region, allowSensitive: true } },
    { ...localTarget, region: Object.create(region) },
  ]) assert.throws(() => parsePerceptionTarget(args));
});
