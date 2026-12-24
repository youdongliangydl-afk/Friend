import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
  renameSync,
  existsSync,
  chmodSync,
  statSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { applyRewind, previewRewind } from '../src/pi/rewind';
import type { Message } from '../src/pi/shared';

const hash = (s: string) => createHash('sha256').update(s).digest('hex');
function user(id: string): Message {
  return { id, role: 'user', text: '修改文件', at: Date.now() };
}
function change(id: string, path: string, before: string, after: string, tool = 'edit'): Message {
  return {
    id,
    role: 'tool',
    tool,
    text: JSON.stringify({ status: 'applied', path, sha256: hash(after) }),
    file: path,
    before,
    after,
    at: Date.now(),
  };
}
function project(run: (root: string) => Promise<void>) {
  return async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'friend-pi-rewind-')));
    try {
      await run(root);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  };
}

test(
  'rewind aggregates repeated edits, preserves metadata and removes a first-created file',
  project(async (root) => {
    writeFileSync(join(root, 'updated.txt'), 'v3');
    chmodSync(join(root, 'updated.txt'), 0o640);
    writeFileSync(join(root, 'new.txt'), 'edited after create');
    writeFileSync(join(root, 'earlier.txt'), 'earlier');
    const messages = [
      user('old-turn'),
      change('old-write', 'earlier.txt', 'before', 'earlier'),
      user('selected'),
      change('edit-1', 'updated.txt', 'v1', 'v2'),
      change('create', 'new.txt', '', 'initial', 'write'),
      user('later-turn'),
      change('edit-2', 'updated.txt', 'v2', 'v3'),
      change('edit-new', 'new.txt', 'initial', 'edited after create'),
    ];
    const preview = await previewRewind(root, messages, 'selected');
    assert.deepEqual(
      preview.map(({ path, action }) => [path, action]),
      [
        ['updated.txt', 'restore'],
        ['new.txt', 'delete'],
      ],
    );
    assert.deepEqual(await applyRewind(root, messages, 'selected', preview), preview);
    assert.equal(readFileSync(join(root, 'updated.txt'), 'utf8'), 'v1');
    assert.equal(statSync(join(root, 'updated.txt')).mode & 0o777, 0o640);
    assert.equal(existsSync(join(root, 'new.txt')), false);
    assert.equal(readFileSync(join(root, 'earlier.txt'), 'utf8'), 'earlier');
    assert.ok((await applyRewind(root, messages, 'selected', preview)).every((row) => row.action === 'skip'));
  }),
);

test(
  'rewind skips conflicting chains, errors, missing receipts, and external content changes',
  project(async (root) => {
    for (const [path, content] of [
      ['chain.txt', 'last'],
      ['unknown.txt', 'new'],
      ['changed.txt', 'user'],
      ['receipt.txt', 'new'],
    ]) {
      writeFileSync(join(root, path), content);
    }
    const messages = [
      user('selected'),
      change('a', 'chain.txt', 'old', 'first'),
      change('b', 'chain.txt', 'untracked', 'last'),
      { ...change('c', 'unknown.txt', 'old', 'new'), error: true },
      change('d', 'changed.txt', 'old', 'new'),
      { ...change('e', 'receipt.txt', 'old', 'new'), text: 'unknown' },
    ];
    const preview = await previewRewind(root, messages, 'selected');
    assert.equal(preview.length, 4);
    assert.ok(preview.every((row) => row.action === 'skip'));
    assert.deepEqual(await applyRewind(root, messages, 'selected', preview), preview);
    assert.equal(readFileSync(join(root, 'changed.txt'), 'utf8'), 'user');
  }),
);

test(
  'rewind refuses symlinks, parent substitution, path escape, and unapproved versions',
  project(async (root) => {
    const workspace = join(root, 'workspace');
    mkdirSync(workspace);
    mkdirSync(join(workspace, 'dir'));
    mkdirSync(join(root, 'other'));
    writeFileSync(join(root, 'other', 'file.txt'), 'new');
    writeFileSync(join(workspace, 'dir', 'file.txt'), 'new');
    symlinkSync(join(root, 'other', 'file.txt'), join(workspace, 'link.txt'));
    const messages = [
      user('selected'),
      change('a', 'dir/file.txt', 'old', 'new'),
      change('b', 'link.txt', 'old', 'new'),
      change('c', '../other/file.txt', 'old', 'new'),
    ];
    const preview = await previewRewind(workspace, messages, 'selected');
    assert.deepEqual(
      preview.map((row) => row.action),
      ['restore', 'skip', 'skip'],
    );
    renameSync(join(workspace, 'dir'), join(workspace, 'renamed'));
    symlinkSync(join(root, 'other'), join(workspace, 'dir'));
    const outcome = await applyRewind(workspace, messages, 'selected', preview);
    assert.ok(outcome.every((row) => row.action === 'skip'));
    assert.equal(readFileSync(join(root, 'other', 'file.txt'), 'utf8'), 'new');
    assert.equal(readFileSync(join(workspace, 'renamed', 'file.txt'), 'utf8'), 'new');
    assert.equal(
      (await applyRewind(workspace, messages, 'selected', [{ path: 'dir/file.txt', action: 'delete' }]))[0].action,
      'skip',
    );
  }),
);

test(
  'rewind rechecks file identity and content after approval, including same-content replacement',
  project(async (root) => {
    writeFileSync(join(root, 'file.txt'), 'new');
    const messages = [user('selected'), change('a', 'file.txt', 'old', 'new')];
    const [preview] = await previewRewind(root, messages, 'selected');
    assert.equal(preview.action, 'restore');
    writeFileSync(join(root, 'swap.txt'), 'new');
    renameSync(join(root, 'swap.txt'), join(root, 'file.txt'));
    const [result] = await applyRewind(root, messages, 'selected', [preview]);
    assert.equal(result.action, 'skip');
    assert.equal(readFileSync(join(root, 'file.txt'), 'utf8'), 'new');
  }),
);
