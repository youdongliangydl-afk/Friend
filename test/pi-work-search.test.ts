import assert from 'node:assert/strict';
import test from 'node:test';
import type { Session } from '../src/pi/shared';
import { fileKey, fileSources, indexWorkFiles, WorkVisits } from '../src/pi/renderer/work-search';

function session(id: string, workspace: string, patch: Partial<Session> = {}): Session {
  return { id, workspace, kind: 'chat', archived: false, ...patch } as Session;
}

test('recent Work items use real visit order, deduplicate and resolve only against available results', () => {
  const visits = new WorkVisits();
  const rows = Array.from({ length: 8 }, (_, n) => ({ id: 'chat:' + n, title: '会话' + n }));
  for (const row of rows) visits.remember(row.id);
  visits.remember(rows[3].id);
  visits.remember('cmd:schedule');
  assert.deepEqual(visits.resolve(rows.slice(0, -1)).map(row => row.title),
    ['会话3', '会话6', '会话5', '会话4', '会话2']);
  assert.deepEqual(visits.resolve([]), []);
});

test('recent files stay bound to their originating active project, even when moved or hidden', () => {
  const visits = new WorkVisits();
  const a = session('a', '/first');
  const file = { id: 'a', workspace: a.workspace, path: '内容/计划.md' };
  visits.rememberFile(file);
  visits.rememberFile({ ...file, path: '../other.md' });
  assert.deepEqual(visits.files([a]), [file]);
  assert.deepEqual(visits.files([{ ...a, workspace: '/other' }]), []);
  assert.deepEqual(visits.files([{ ...a, archived: true }]), []);
  assert.deepEqual(visits.files([]), []);
  assert.notEqual(fileKey(file), fileKey({ ...file, workspace: '/second' }));
});

test('file scopes prefer the current Work chat and exclude assistant, delegated, archived and task roots', () => {
  const active = session('current', '/a');
  const sessions = [
    session('b', '/b'), session('a', '/a'), active, session('d', '/assistant', { kind: 'assistant' }),
    session('e', '/archived', { archived: true }), session('f', '/children', { isChild: true }),
    session('g', '/work-task', { kind: 'task', taskId: 't' }), session('h', '/managed', { managed: true }),
  ];
  assert.deepEqual(fileSources(sessions, active), [{ id: 'current', workspace: '/a' }, { id: 'b', workspace: '/b' }]);
  assert.deepEqual(fileSources(sessions.slice(3), active), []);
});

test('file listing stays within returned folders and reports unreadable areas without hiding matches', async () => {
  const dirs: string[] = [];
  const sources = [{ id: 'current', workspace: '/a' }, { id: 'b', workspace: '/b' }];
  const result = await indexWorkFiles(sources, async (id, dir) => {
    dirs.push(id + ':' + dir);
    if (id === 'b') throw Error('no longer available');
    return dir ? ['日报/计划.pdf', 'other/path.txt'] : ['日报/', '.hidden/', '.private', '../', '计划.pdf'];
  }, () => false);
  assert.deepEqual(dirs, ['current:', 'b:', 'current:日报/']);
  assert.deepEqual(result.files.map(f => f.path), ['计划.pdf', '日报/计划.pdf']);
  assert.equal(result.skipped, 1);
  assert.equal(result.limited, false);
});

test('an obsolete file scan stops before the next directory and a large one reports its cap', async () => {
  const sources = [{ id: 'a', workspace: '/a' }];
  let calls = 0;
  const list = async () => {
    calls++;
    return Array.from({ length: 100 }, (_, i) => 'folder' + i + '/');
  };
  const result = await indexWorkFiles(sources, list, () => calls > 0);
  assert.equal(calls, 1);
  assert.equal(result.limited, true);
});
