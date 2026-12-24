import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import {
  existsSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  linkSync,
  unlinkSync,
  writeFileSync,
  readFileSync,
  statSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { boundedRegion, CaptureCache } from '../src/pi/capture-cache';
import { MAX_INLINE_MATERIAL_BYTES } from '../src/contracts';

const bytes = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aSAAAAABJRU5ErkJggg==',
  'base64',
);
function setup(t: TestContext) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'friend-snapshot-')));
  const db = new DatabaseSync(':memory:');
  let now = 0;
  const cache = new CaptureCache(root, db, () => now);
  t.after(() => {
    db.close();
    rmSync(root, { recursive: true, force: true });
  });
  return {
    db,
    root,
    cache,
    tick: () => {
      now += 31 * 86400000;
    },
    add: () => cache.add('a', bytes, 'image/png', '截图'),
  };
}
test('only intact, session-bound pictures recover into drafts and held files survive cleanup', (t) => {
  const { root, db, cache, add, tick } = setup(t);
  const saved = add(),
    expired = add();
  assert.ok(cache.owns('a', saved));
  assert.ok(!cache.owns('b', saved));
  assert.equal(cache.copy, false);
  cache.setCopy(true);
  const restored = new CaptureCache(root, db, () => Date.now());
  assert.equal(restored.copy, true);
  tick();
  assert.deepEqual(restored.sync({ b: [saved], a: [saved, 'ignored'] }), { a: [saved] });
  assert.ok(!existsSync(expired));
  assert.equal(restored.clean(true).kept, 1);
  assert.ok(existsSync(saved));
  restored.sync({});
  assert.ok(!existsSync(saved));
});
test('untracked, modified, linked and replaced pictures are not read back or deleted', (t) => {
  const { cache, add, root } = setup(t);
  const edited = add(),
    replaced = add(),
    hard = add(),
    real = add(),
    privateFile = join(root, 'private.txt');
  writeFileSync(privateFile, 'private');
  writeFileSync(edited, 'other');
  const unrelated = join(cache.directory(), 'unrelated.jpg');
  writeFileSync(unrelated, bytes);
  unlinkSync(replaced);
  symlinkSync(privateFile, replaced);
  linkSync(hard, join(root, 'user-copy.png'));
  assert.deepEqual(cache.sync({ a: [edited, replaced, unrelated, hard] }), {});
  assert.equal(cache.clean(true).count, 0);
  assert.ok(!existsSync(real));
  for (const path of [edited, replaced, hard, unrelated]) assert.ok(existsSync(path));
  assert.equal(readFileSync(privateFile, 'utf8'), 'private');
});
test('capture region and formats bounded, reset removes only that assistant’s generated files', (t) => {
  const { cache, add } = setup(t);
  assert.throws(() => cache.add('a', bytes, 'image/jpeg', '截图'));
  assert.throws(() => cache.add('a', Buffer.alloc(11 * 1024 ** 2), 'image/png', '截图'));
  const rect = { x: 0, y: 3, width: 120, height: 31 };
  assert.deepEqual(boundedRegion(rect, 120, 80), rect);
  for (const patch of [{ x: -1 }, { x: 1 }, { x: 0.2 }, { height: 78 }, { width: 0 }, { height: Infinity }]) {
    assert.throws(() => boundedRegion({ ...rect, ...patch }, 120, 80));
  }
  const other = cache.add('b', bytes, 'image/png', '截图'),
    a = add();
  cache.forget('a');
  assert.ok(!existsSync(a));
  assert.ok(existsSync(other));
});

test('long pasted text becomes a numbered 0600 cache file that drafts own and cleanup can drop', (t) => {
  const { cache } = setup(t);
  const text = '长文本' + 'x'.repeat(4997);
  const first = cache.addText('a', text);
  const second = cache.addText('a', text + '!');
  assert.equal(first.endsWith('/pasted-text-1.txt'), true);
  assert.equal(second.endsWith('/pasted-text-2.txt'), true);
  assert.equal(readFileSync(first, 'utf8'), text);
  assert.equal(readFileSync(second, 'utf8'), text + '!');
  assert.equal(statSync(first).mode & 0o777, 0o600);
  assert.equal(cache.owns('a', first), true);
  assert.equal(cache.owns('b', first), false);
  assert.deepEqual(cache.sync({ a: [first, second] }), { a: [first, second] });
  cache.sync({ a: [first] });
  cache.clean(true);
  assert.equal(existsSync(first), true);
  assert.equal(existsSync(second), false);
  assert.throws(() => cache.addText('a', 'x'.repeat(MAX_INLINE_MATERIAL_BYTES + 1)), /96 KiB/);
});

test('a missing cache file from the DB does not block the next pasted-text filename', (t) => {
  const { cache } = setup(t);
  const text = 'pasted text ' + 'x'.repeat(5000);
  const first = cache.addText('a', text);
  unlinkSync(first);
  const next = cache.addText('a', text);
  assert.equal(first.endsWith('/pasted-text-1.txt'), true);
  assert.equal(next.endsWith('/pasted-text-2.txt'), true);
  assert.equal(existsSync(next), true);
});
