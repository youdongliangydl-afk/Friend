import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  workProject,
  htmlPath,
  htmlChanges,
  beforePreview,
  earlierEdits,
} from '../src/pi/renderer/work-preview-model';
import type { Message, Session } from '../src/pi/shared';
const one: Message = {
  role: 'tool',
  tool: 'edit',
  file: 'site/index.html',
  at: 10,
  id: 'one',
  text: '',
  applied: true,
  before: 'A',
  beforeHash: 'a',
  after: 'B',
  hash: 'b',
  afterHash: 'b',
};
const two = { ...one, id: 'two', before: 'B', beforeHash: 'b', after: 'C', afterHash: 'c', hash: 'c' };
test('Work tools belong to the active independent session, not a projection', () => {
  const own = { kind: 'chat', archived: false } as Session;
  assert(workProject(own));
  for (const patch of [
    { kind: 'assistant' },
    { isChild: true },
    { parentId: 'p' },
    { managed: true },
    { taskId: 't' },
    { delegationRoot: '/project' },
    { archived: true },
    { takeover: true },
    { projectDiagnosis: true },
    { detachedAssignment: true },
  ])
    assert(!workProject({ ...own, ...patch } as Session));
});
test('preview requires a relative path, finished write and current workspace', () => {
  assert(htmlPath('首页/报名页.HTML'));
  for (const path of [
    '../demo.html',
    '/tmp/index.html',
    'file:///a.html',
    'a.html?text=x',
    '.git/index.html',
    'main.ts',
    'index.svg',
    'C:\\x.htm',
  ])
    assert(!htmlPath(path), path);
  for (const patch of [
    { applied: false },
    { running: true },
    { error: true },
    { priorWorkspace: true },
    { file: 'a.md' },
  ])
    assert.equal(htmlChanges([{ ...one, ...patch }]).size, 0);
  const receipts = htmlChanges([one, { ...one, file: 'index.html' }, two]);
  assert.deepEqual([...receipts.keys()], ['site/index.html', 'index.html']);
  assert.equal(receipts.get('site/index.html')?.id, 'two');
});
test('no fabricated prior version when current bytes differ or receipt is incomplete', () => {
  const disk = { hash: 'b', text: 'B' };
  assert.equal(beforePreview(one, disk).text, 'A');
  for (const file of [{ text: 'B' }, { text: 'B', hash: 'c' }, { text: 'other', hash: 'b' }])
    assert(beforePreview(one, file).reason);
  for (const patch of [
    { tool: 'run_shell' },
    { before: '' },
    { truncated: true },
    { priorWorkspace: true },
    { beforeHash: null },
    { hash: 'd' },
    { after: undefined },
  ])
    assert(beforePreview({ ...one, ...patch }, disk).reason);
});
test('earlier baseline only follows exact, contiguous edits, never a stale namesake', () => {
  assert.deepEqual(earlierEdits([one, two], one.file!, two), [one]);
  for (const patch of [
    { afterHash: 'x' },
    { truncated: true },
    { after: 'different' },
    { file: 'index.html' },
    { priorWorkspace: true },
    { error: true },
  ]) {
    assert.deepEqual(earlierEdits([{ ...one, ...patch }, two], one.file!, two), []);
  }
  assert.deepEqual(earlierEdits([one, { ...one, afterHash: 'x' }, two], one.file!, two), []);
});
