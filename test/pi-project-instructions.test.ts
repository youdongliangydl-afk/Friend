import assert from 'node:assert/strict';
import { linkSync, mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  loadProjectInstructions,
  MAX_PROJECT_INSTRUCTIONS_BYTES,
} from '../src/pi/project-instructions';

function directory(t: { after: (fn: () => void) => void }) {
  const created = mkdtempSync(join(tmpdir(), 'friend-pi-instructions-'));
  t.after(() => rmSync(created, { recursive: true, force: true }));
  return realpathSync.native(created);
}

test('project instructions prefer the override, then AGENTS.md, then CLAUDE.md', (t) => {
  const root = directory(t);
  writeFileSync(join(root, 'AGENTS.override.md'), 'override marker');
  writeFileSync(join(root, 'AGENTS.md'), 'agents marker');
  writeFileSync(join(root, 'CLAUDE.md'), 'claude marker');
  let loaded = loadProjectInstructions(root);
  assert.equal(loaded.files.length, 1);
  assert.equal(loaded.files[0].path, join(root, 'AGENTS.override.md'));
  assert.equal(loaded.files[0].content, 'override marker');
  rmSync(join(root, 'AGENTS.override.md'));
  loaded = loadProjectInstructions(root);
  assert.equal(loaded.files[0].path, join(root, 'AGENTS.md'));
  rmSync(join(root, 'AGENTS.md'));
  loaded = loadProjectInstructions(root);
  assert.equal(loaded.files[0].path, join(root, 'CLAUDE.md'));
  rmSync(join(root, 'CLAUDE.md'));
  assert.deepEqual(loadProjectInstructions(root), { files: [] });
});

test('project instructions stay at the exact workspace root when missing or in a parent', (t) => {
  const root = directory(t);
  writeFileSync(join(root, 'AGENTS.md'), 'PARENT-MUST-NOT-LEAK');
  const child = join(root, 'child');
  mkdirSync(child);
  assert.deepEqual(loadProjectInstructions(child), { files: [] });
  assert.deepEqual(loadProjectInstructions(join(root, 'missing')), {
    files: [],
    warning: '无法解析工作区目录，未加载。',
  });
});

test('project instructions reject symlinks, non-files, invalid UTF-8, NUL and oversized files', (t) => {
  const root = directory(t);
  const outside = join(directory(t), 'outside.md');
  writeFileSync(outside, 'OUTSIDE-MUST-NOT-LEAK');
  symlinkSync(outside, join(root, 'AGENTS.md'));
  const linked = loadProjectInstructions(root);
  assert.deepEqual(linked.files, []);
  assert.match(linked.warning ?? '', /符号链接/);
  rmSync(join(root, 'AGENTS.md'));

  writeFileSync(join(root, 'AGENTS.md'), Buffer.from([0xff, 0xfe, 0x00, 0x41]));
  const binary = loadProjectInstructions(root);
  assert.deepEqual(binary.files, []);
  assert.ok(binary.warning);
  rmSync(join(root, 'AGENTS.md'));

  linkSync(outside, join(root, 'AGENTS.md'));
  const hard = loadProjectInstructions(root);
  assert.deepEqual(hard.files, []);
  assert.match(hard.warning ?? '', /硬链接/);
  rmSync(join(root, 'AGENTS.md'));

  writeFileSync(join(root, 'AGENTS.md'), Buffer.from('nul\0marker'));
  const nul = loadProjectInstructions(root);
  assert.deepEqual(nul.files, []);
  assert.match(nul.warning ?? '', /空字节/);

  writeFileSync(join(root, 'AGENTS.md'), 'a'.repeat(MAX_PROJECT_INSTRUCTIONS_BYTES + 1));
  const oversized = loadProjectInstructions(root);
  assert.deepEqual(oversized.files, []);
  assert.match(oversized.warning ?? '', /64 KiB/);

  writeFileSync(join(root, 'AGENTS.md'), 'b'.repeat(MAX_PROJECT_INSTRUCTIONS_BYTES));
  assert.equal(loadProjectInstructions(root).files[0].content.length, MAX_PROJECT_INSTRUCTIONS_BYTES);

  rmSync(join(root, 'AGENTS.md'));
  mkdirSync(join(root, 'AGENTS.md'));
  const directoryNamed = loadProjectInstructions(root);
  assert.deepEqual(directoryNamed.files, []);
  assert.match(directoryNamed.warning ?? '', /不是普通文件/);
});

test('macOS case-folded AGENTS filenames are still loaded from the exact workspace root', { skip: process.platform !== 'darwin' }, (t) => {
  const root = directory(t);
  writeFileSync(join(root, 'agents.md'), 'lowercase marker');
  const loaded = loadProjectInstructions(root);
  assert.equal(loaded.files.length, 1);
  assert.equal(loaded.files[0].content, 'lowercase marker');
});
