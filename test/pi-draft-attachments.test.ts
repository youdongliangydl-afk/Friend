import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DraftAttachmentStore, validDraftAttachmentPath } from '../src/pi/draft-attachments';

function scratch(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'friend-draft-attachments-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return { root, registry: join(root, 'state', 'draft-attachments.json') };
}

test('remembered files and directories verify after reload, but paths never selected are rejected', (t) => {
  const { root, registry } = scratch(t);
  const file = join(root, 'note.txt');
  const directory = join(root, 'folder');
  const unselected = join(root, 'not-selected.txt');
  writeFileSync(file, '外部附件正文');
  mkdirSync(directory);
  writeFileSync(unselected, '存在但从未被选择');

  const store = new DraftAttachmentStore(registry, sid => 'test-' + sid);
  store.remember('session', [file, directory]);
  assert.deepEqual(store.verify({ session: [file, directory], other: [file] }), {
    session: [file, directory],
    // A selection in another session cannot authorize this path.
  });
  // renderer localStorage is untrusted: existing paths that main never remembered must not verify.
  assert.deepEqual(store.verify({ forged: [unselected] }), {});
  assert.deepEqual(store.verify({ session: [unselected, directory] }), { session: [directory] });

  const reloaded = new DraftAttachmentStore(registry, sid => 'test-' + sid);
  assert.deepEqual(reloaded.verify({ session: [file, directory] }), {
    session: [file, directory],
  });
  assert.deepEqual(reloaded.verify({ forged: [unselected] }), {});
});

test('verify rejects a remembered file after content, mtime, or inode changes; remember refreshes its stat', (t) => {
  const { root, registry } = scratch(t);
  const file = join(root, 'note.txt');
  writeFileSync(file, 'original');
  const store = new DraftAttachmentStore(registry, sid => 'test-' + sid);
  store.remember('session', [file]);
  assert.deepEqual(store.verify({ session: [file] }), { session: [file] });

  // Content change (also changes size).
  writeFileSync(file, 'changed content with a different size');
  assert.deepEqual(store.verify({ session: [file] }), {});
  store.remember('session', [file]);
  assert.deepEqual(store.verify({ session: [file] }), { session: [file] });
  assert.deepEqual(new DraftAttachmentStore(registry, sid => 'test-' + sid).verify({ session: [file] }), {
    session: [file],
  });

  // mtime-only change (same size, different timestamp).
  const touched = new Date(Date.now() + 60_000);
  utimesSync(file, touched, touched);
  assert.deepEqual(store.verify({ session: [file] }), {});
  store.remember('session', [file]);
  assert.deepEqual(store.verify({ session: [file] }), { session: [file] });

  // Same path, same size, same mtime, but a different inode: it is not the selected object.
  const saved = JSON.parse(readFileSync(registry, 'utf8')).entries.find(
    (entry: { path: string }) => entry.path === file,
  ).identity;
  const replacement = join(root, 'replacement.txt');
  writeFileSync(replacement, 'x'.repeat('changed content with a different size'.length));
  utimesSync(replacement, touched, touched);
  renameSync(replacement, file);
  const current = statSync(file, { bigint: true });
  assert.equal(String(current.size), saved.size, '测试前提：替换文件尺寸应相同');
  assert.equal(String(current.mtimeNs), saved.mtimeNs, '测试前提：替换文件 mtime 应相同');
  assert.notEqual(String(current.ino), saved.ino, '测试前提：替换文件应有不同 inode');
  assert.deepEqual(store.verify({ session: [file] }), {});
  store.remember('session', [file]);
  assert.deepEqual(store.verify({ session: [file] }), { session: [file] });

  unlinkSync(file);
  assert.deepEqual(store.verify({ session: [file] }), {});
});

test('a remembered file replaced by a symlink is rejected and symlinks are never remembered', (t) => {
  const { root, registry } = scratch(t);
  const file = join(root, 'note.txt');
  const target = join(root, 'target.txt');
  const link = join(root, 'link.txt');
  writeFileSync(file, 'original');
  writeFileSync(target, 'imposter');
  symlinkSync(target, link);

  const store = new DraftAttachmentStore(registry, sid => 'test-' + sid);
  store.remember('session', [file, link]);
  assert.deepEqual(store.verify({ session: [file, link] }), { session: [file] });
  assert.deepEqual(store.verify({ session: [link] }), {});

  unlinkSync(file);
  symlinkSync(target, file);
  assert.deepEqual(store.verify({ session: [file] }), {});
  store.remember('session', [file]);
  assert.deepEqual(store.verify({ session: [file] }), {});
});

test('validDraftAttachmentPath accepts only bounded absolute paths without control characters', () => {
  assert.equal(validDraftAttachmentPath('/tmp/plain.txt'), true);
  assert.equal(validDraftAttachmentPath('/tmp/中文 文件.txt'), true);
  assert.equal(validDraftAttachmentPath('/' + 'a'.repeat(4095)), true);
  assert.equal(validDraftAttachmentPath('/' + 'a'.repeat(4096)), false);
  for (const invalid of [
    '',
    'relative.txt',
    './relative.txt',
    ' /tmp/leading-space',
    '/tmp/tab\tinside',
    '/tmp/newline\ninside',
    '/tmp/nul\0inside',
    '/tmp/del\u007finside',
    '/tmp/unit\u001fseparator',
  ]) {
    assert.equal(validDraftAttachmentPath(invalid), false, JSON.stringify(invalid));
  }
  for (const invalid of [null, undefined, 0, 42, {}, []]) {
    assert.equal(validDraftAttachmentPath(invalid), false, String(invalid));
  }
});

test('remember ignores invalid paths and verify filters crafted drafts', (t) => {
  const { root, registry } = scratch(t);
  const good = join(root, 'good.txt');
  writeFileSync(good, 'ok');
  const store = new DraftAttachmentStore(registry, sid => 'test-' + sid);
  store.remember('session', [good, 'relative.txt', '/tmp/control\npath', 42, null]);
  assert.deepEqual(store.verify({ session: [good, 'relative.txt', '/tmp/control\npath', 42, null] }), {
    session: [good],
  });
  const saved = readFileSync(registry, 'utf8');
  assert.equal(saved.includes('relative.txt'), false);
  assert.equal(saved.includes('control'), false);
  assert.equal(saved.includes('good.txt'), true);
});

test('retain drops remembered paths that are no longer present in any draft', (t) => {
  const { root, registry } = scratch(t);
  const kept = join(root, 'kept.txt');
  const dropped = join(root, 'dropped.txt');
  const directory = join(root, 'dropped-directory');
  writeFileSync(kept, 'kept');
  writeFileSync(dropped, 'dropped');
  mkdirSync(directory);
  const store = new DraftAttachmentStore(registry, sid => 'test-' + sid);
  store.remember('session', [kept, dropped, directory]);
  assert.deepEqual(store.verify({ session: [kept, dropped, directory] }), {
    session: [kept, dropped, directory],
  });
  store.retain({session: [kept]});
  assert.deepEqual(store.verify({ session: [kept, dropped, directory] }), { session: [kept] });
  assert.deepEqual(new DraftAttachmentStore(registry, sid => 'test-' + sid).verify({ session: [kept, dropped, directory] }), {
    session: [kept],
  });
  store.retain({session: ['relative.txt', '']});
  assert.deepEqual(store.verify({ session: [kept] }), {});
});

test('missing or corrupt registry JSON never throws and behaves like an empty store', (t) => {
  const { root, registry } = scratch(t);
  const file = join(root, 'note.txt');
  writeFileSync(file, 'ok');

  const missing = new DraftAttachmentStore(registry, sid => 'test-' + sid);
  assert.deepEqual(missing.verify({ session: [file] }), {});
  assert.deepEqual(missing.verify({}), {});
  missing.remember('session', [file]);
  assert.deepEqual(new DraftAttachmentStore(registry, sid => 'test-' + sid).verify({ session: [file] }), {
    session: [file],
  });

  for (const payload of [
    '',
    '{',
    'null',
    '[]',
    '{"version":2,"entries":[]}',
    '{"version":1,"entries":"not-an-array"}',
    '{"version":1,"entries":[null,{"path":"relative","identity":{}}]}',
    '{"version":1,"entries":[{"path":"' + file + '","identity":null}]}',
  ]) {
    writeFileSync(registry, payload);
    const store = new DraftAttachmentStore(registry, sid => 'test-' + sid);
    assert.deepEqual(store.verify({ session: [file] }), {}, 'corrupt registry: ' + payload);
    store.remember('session', [file]);
    assert.deepEqual(store.verify({ session: [file] }), { session: [file] });
  }
});
