import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkMacAction, defaultMacPolicy, patchMacPolicy } from '../src/pi/doro-mac-policy';

const target = { pid: 301, window: 'Window1', element: 'Button1' };
const draft = { to: 'user@example.org', subject: '主题', body: '只生成草稿' };
const options = defaultMacPolicy();
const all = patchMacPolicy(options, { control: 'interact', calendar: true, mail: 'draft' });
test('Mac access requires explicit per-feature grants, rejects unsupported action names, and honors emergency stop', () => {
  assert.deepEqual(options, {
    control: 'off',
    calendar: false,
    mail: 'off',
    watchCalendar: false,
    visual: false,
  });
  const actions: Record<string, Record<string, unknown>> = {
    mac_inspect: {},
    mac_press: target,
    mac_insert: { ...target, text: '自然语言\n第二行' },
    mail_list: { limit: 10 },
    mail_draft: draft,
    calendar_list: { days: 4 },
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
  for (const days of [0, 8, 1.1, NaN])
    assert.throws(() => checkMacAction(all, false, 'calendar_list', { days }));
  for (const invalid of [{ pid: 0 }, { window: '  ' }, { element: null }, { pid: 1.1 }])
    assert.throws(() => checkMacAction(all, false, 'mac_press', { ...target, ...invalid }));
  for (const text of ['', '\x00', 'a'.repeat(4001)])
    assert.throws(() => checkMacAction(all, false, 'mac_insert', { ...target, text }));
});
