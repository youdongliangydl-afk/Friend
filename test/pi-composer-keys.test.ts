import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  composerKeys, defaultComposerKeys, enterChords, inputAction, inputActions, rebindComposer, validComposerKeys,
  type EnterChord,
} from '../src/pi/composer-keys';
import { desktopPatch, desktopPrefs, sendShortcut } from '../src/pi/preferences';
import { afterSelection, captureArea, withCapture } from '../src/pi/renderer/composer-capture';

const enter = {
  key: 'Enter', keyCode: 13, altKey: false, shiftKey: false, ctrlKey: false, metaKey: false,
  isComposing: false, defaultPrevented: false,
};

test('send, alternate, and newline are separate exact chords with IME protection', () => {
  const keys = composerKeys();
  assert.equal(inputAction(keys, enter), 'send');
  assert.equal(inputAction(keys, { ...enter, shiftKey: true }), 'newline');
  for (const mod of [{ metaKey: true }, { ctrlKey: true }]) {
    assert.equal(inputAction(keys, { ...enter, ...mod, shiftKey: true }), 'alternate');
    assert.equal(inputAction(keys, { ...enter, ...mod }), undefined);
  }
  for (const flags of [{ key: 'a' }, { keyCode: 229 }, { isComposing: true }, { defaultPrevented: true },
      { altKey: true }, { metaKey: true, ctrlKey: true, shiftKey: true }])
    assert.equal(inputAction(keys, { ...enter, ...flags }), undefined);
});

test('all three actions can move to any Enter chord, including exchanging two occupied keys', () => {
  const chords = Object.keys(enterChords) as EnterChord[];
  for (const action of inputActions) for (const chord of chords) {
    const keys = rebindComposer(defaultComposerKeys, action, chord);
    assert.ok(validComposerKeys(keys));
    assert.equal(keys[action], chord);
    assert.equal(inputAction(keys, {
      ...enter, altKey: /alt/i.test(chord), shiftKey: /shift/i.test(chord), metaKey: /mod/i.test(chord),
    }), action);
    const patch = desktopPatch(JSON.parse(JSON.stringify({ composerKeys: keys })));
    const desktop = desktopPrefs({ desktop: patch });
    assert.deepEqual(composerKeys({ desktop }), keys);
    assert.equal(sendShortcut({ desktop }), enterChords[keys.send]);
    const other = inputActions.find(key => defaultComposerKeys[key] === chord);
    if (other) assert.equal(keys[other], defaultComposerKeys[action]);
  }
  assert.deepEqual(defaultComposerKeys, { send: 'enter', newline: 'shiftEnter', alternate: 'modShiftEnter' });
});

test('legacy input preferences are inherited, invalid and ambiguous custom profiles are rejected', () => {
  const legacy = composerKeys({ desktop: { sendKey: 'modEnter' } });
  assert.equal(inputAction(legacy, enter), 'newline');
  assert.equal(inputAction(legacy, { ...enter, metaKey: true }), 'send');
  for (const custom of [null, {}, [], { send: 'enter' }, { ...legacy, send: 'enter' },
      { ...legacy, newline: 'ctrlR' }, { ...legacy, unrelated: true }, { ...legacy, alternate: 'toString' }])
    assert.throws(() => desktopPatch({ composerKeys: custom }));
});

test('retaking a screenshot replaces only the intended live draft item, even after reordering', () => {
  const files = ['original.png', 'notes.md'];
  assert.deepEqual(withCapture(files, 'new.png', 'original.png'), ['new.png', 'notes.md']);
  assert.deepEqual(withCapture([...files].reverse(), 'new.png', 'original.png'), ['notes.md', 'new.png']);
  assert.equal(withCapture(files, 'new.png', 'already-removed.png'), files);
  assert.deepEqual(withCapture(files, 'new.png'), ['original.png', 'notes.md', 'new.png']);
  assert.deepEqual(files, ['original.png', 'notes.md']);
});

test('window screenshot normalizes either drag direction and waits for a clean paint before requesting pixels', async () => {
  const a = { x: 309, y: 418 }, b = { x: 57, y: 112 };
  assert.deepEqual(captureArea(a, b), { x: 57, y: 112, width: 252, height: 306 });
  assert.deepEqual(captureArea(a, b), captureArea(b, a));
  let frames = 0;
  const calls: string[] = [];
  const paint = async () => { frames++; };
  const capture = async () => { calls.push('capture'); return 'result.png'; };
  assert.equal(await afterSelection(paint, () => frames === 2, capture), 'result.png');
  await assert.rejects(afterSelection(paint, () => false, capture), /重新截取/);
  assert.deepEqual(calls, ['capture']);
  await assert.rejects(afterSelection(paint, () => true, async () => { throw Error('read failed'); }), /read failed/);
});

test('retake survives a session switch or restart only for verified screenshot cache entries', async t => {
  const { CaptureCache } = await import('../src/pi/capture-cache');
  const { restoredCaptureSource } = await import('../src/pi/renderer/composer-capture');
  const { mkdtempSync, realpathSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { DatabaseSync } = await import('node:sqlite');
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'composer-capture-')));
  const db = new DatabaseSync(':memory:');
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const bytes = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aSAAAAABJRU5ErkJggg==', 'base64',
  );
  const cache = new CaptureCache(dir, db);
  const app = cache.add('a', bytes, 'image/png', '截图', 'app');
  const system = cache.add('a', bytes, 'image/png', '截图', 'system');
  const pasted = cache.add('a', bytes, 'image/png', '粘贴图片');
  const verified = new CaptureCache(dir, db).sync({ a: [app, system, pasted], b: [app, system] });
  assert.equal(restoredCaptureSource(app, verified.a), 'app');
  assert.equal(restoredCaptureSource(system, verified.a), 'system');
  assert.equal(restoredCaptureSource(app, verified.b), undefined);
  assert.equal(restoredCaptureSource(pasted, verified.a), undefined);
  assert.equal(restoredCaptureSource(system, []), undefined);
});
