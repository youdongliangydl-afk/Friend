import assert from 'node:assert/strict';
import test from 'node:test';
import { validatePointer } from '../src/pi/computer-input';

const bounds = { width: 800, height: 600 };
const base = { pid: 123, window: 'win-abcd' } as const;
const keyNames = [
  'tab',
  'return',
  'escape',
  'space',
  'backspace',
  'up',
  'down',
  'left',
  'right',
  'home',
  'end',
  'pageUp',
  'pageDown',
] as const;

test('accepts pointer actions and returns original fields', () => {
  for (const action of ['click', 'doubleClick', 'rightClick', 'move'] as const) {
    const args = { ...base, action, x: 0, y: 599 };
    assert.deepStrictEqual(validatePointer(args, bounds), args);
  }
  const click = { ...base, action: 'click', x: 799, y: 0 };
  assert.deepStrictEqual(validatePointer(click, bounds), click);
});

test('accepts drag and scroll within bounds', () => {
  const drag = { ...base, action: 'drag', x: 1, y: 2, toX: 798, toY: 598 };
  assert.deepStrictEqual(validatePointer(drag, bounds), drag);
  for (const dy of [-1200, -1, 1, 1200]) {
    const scroll = { ...base, action: 'scroll', x: 0, y: 0, dy };
    assert.deepStrictEqual(validatePointer(scroll, bounds), scroll);
  }
});

test('accepts type and key actions', () => {
  const typed = { ...base, action: 'type', text: '你好 Friend' };
  assert.deepStrictEqual(validatePointer(typed, bounds), typed);
  const longText = { ...base, action: 'type', text: 'a'.repeat(4000) };
  assert.deepStrictEqual(validatePointer(longText, bounds), longText);
  for (const key of keyNames) {
    const args = { ...base, action: 'key', key };
    assert.deepStrictEqual(validatePointer(args, bounds), args);
  }
});

test('rejects invalid pointer coordinates', () => {
  const invalid = [
    { ...base, action: 'click', x: -1, y: 0 },
    { ...base, action: 'click', x: 800, y: 0 },
    { ...base, action: 'click', x: 0, y: 600 },
    { ...base, action: 'move', x: 1.5, y: 0 },
    { ...base, action: 'doubleClick', x: 0 },
    { ...base, action: 'rightClick', y: 0, extra: 1 },
    { ...base, action: 'drag', x: 0, y: 0, toX: 800, toY: 0 },
    { ...base, action: 'drag', x: 0, y: 0, toX: 0 },
    { ...base, action: 'scroll', x: 0, y: 0, dy: 0 },
    { ...base, action: 'scroll', x: 0, y: 0, dy: 1201 },
    { ...base, action: 'scroll', x: 0, y: 0, dy: -1201 },
    { ...base, action: 'scroll', x: 0, y: 0, dy: 1.5 },
    { ...base, action: 'scroll', x: 0, y: 0 },
    { ...base, action: 'scroll', x: 800, y: 0, dy: 10 },
  ];
  for (const args of invalid) assert.throws(() => validatePointer(args, bounds), Error);
});

test('rejects invalid type and key payloads', () => {
  const invalid = [
    { ...base, action: 'type', text: '' },
    { ...base, action: 'type', text: 'a'.repeat(4001) },
    { ...base, action: 'type', text: 'line1\nline2' },
    { ...base, action: 'type', text: 'tab\there' },
    { ...base, action: 'type', text: 1 },
    { ...base, action: 'type', text: 'ok', x: 0 },
    { ...base, action: 'key', key: 'a' },
    { ...base, action: 'key', key: 'cmd+c' },
    { ...base, action: 'key', key: 'ctrl+tab' },
    { ...base, action: 'key', key: 'Meta' },
    { ...base, action: 'key', key: 'enter' },
    { ...base, action: 'key', key: 'tab', modifiers: ['cmd'] },
    { ...base, action: 'key', key: 13 },
  ];
  for (const args of invalid) assert.throws(() => validatePointer(args, bounds), Error);
});

test('rejects invalid envelope and bounds', () => {
  const invalid: unknown[] = [
    null,
    undefined,
    'click',
    [],
    { window: 'win-abcd', action: 'click', x: 0, y: 0 },
    { ...base, pid: '123', action: 'click', x: 0, y: 0 },
    { ...base, window: '   ', action: 'click', x: 0, y: 0 },
    { ...base, action: 'unknown' },
    { ...base, action: 'click', x: 0, y: 0, button: 'left' },
  ];
  for (const args of invalid) assert.throws(() => validatePointer(args, bounds), Error);
  assert.throws(
    () => validatePointer({ ...base, action: 'click', x: 10, y: 10 }, { width: 10, height: 10 }),
    Error,
  );
});
