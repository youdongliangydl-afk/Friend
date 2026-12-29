import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { link, mkdir, mkdtemp, realpath, rm, symlink, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { canArchiveStorageSession, scanStorage, PreviewCache, storageCategories } from '../src/pi/storage';
import type { Session } from '../src/pi/shared';

test('storage counts logical files by app-owned path, ignores links and never reads transcripts', async (t) => {
  const sandbox = await realpath(await mkdtemp(join(tmpdir(), 'pi-storage-')));
  t.after(() => rm(sandbox, { recursive: true, force: true }));
  const root = join(sandbox, 'data');
  const id = randomUUID();
  const another = randomUUID();
  async function file(relative: string, bytes: number) {
    const path = join(root, relative);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, Buffer.alloc(bytes, 0xff));
    return path;
  }
  const transcript = await file(`pi-sessions/${id}/session.jsonl`, 123);
  await file(`pi-sessions/${id}/nested/batch`, 22);
  await file(`pi-sessions/${another}/broken-jsonl`, 4);
  await file('pi-sessions/orphan/evidence', 15);
  await file('staging/material', 80);
  await file('captures/picture.png', 110);
  const sparse = await file('workspaces/one/document', 0);
  await truncate(sparse, 2 * 1024 ** 3);
  await file('matters/id/copy', 200);
  await file('chromium/cache', 300);
  await file('pi-settings/browser-settings.json', 25);
  await file('pi-settings/preferences.json', 35);
  await file('friend-pi.sqlite', 50);
  await file('unknown', 2);
  await link(transcript, join(root, 'hardlink'));
  const external = join(sandbox, 'external');
  await mkdir(external);
  await writeFile(join(external, 'outside.bin'), Buffer.alloc(1024));
  await symlink(external, join(root, 'workspaces', 'outside'), 'dir');
  await symlink(root, join(root, 'staging', 'cycle'), 'dir');
  await symlink(join(external, 'outside.bin'), join(root, 'captures', 'outside.png'));
  await symlink(join(root, 'nonexistent'), join(root, 'broken'));
  const report = await scanStorage(root);
  assert.deepEqual(report.categories, {
    conversations: 164,
    cache: 190,
    files: 2 * 1024 ** 3 + 200,
    browser: 325,
    other: 210,
  });
  assert.deepEqual(report.sessionBytes, { [id]: 145, [another]: 4 });
  assert.equal(
    report.totalBytes,
    Object.values(report.categories).reduce((sum, value) => sum + value),
  );
  assert.equal(report.fileCount, 14);
  assert.equal(report.skippedLinks, 4);
  assert.equal(report.skippedSpecial, 0);
  assert.equal(report.errorCount, 0);
  assert.ok(report.calculatedAt <= Date.now());
  const rootAlias = join(sandbox, 'alias');
  await symlink(root, rootAlias);
  await assert.rejects(scanStorage(rootAlias), /应用数据目录无效/);
  await assert.rejects(scanStorage(join(sandbox, 'missing')));
  await writeFile(join(root, 'staging', 'extra'), Buffer.alloc(100));
  const refreshed = await scanStorage(root);
  assert.equal(refreshed.categories.cache, report.categories.cache + 100);
  assert.equal(refreshed.totalBytes, report.totalBytes + 100);
});

test('storage archival eligibility excludes active, archived, pinned, draft and managed sessions', () => {
  const ordinary: Session = {
    id: randomUUID(),
    kind: 'chat',
    title: 'Storage test',
    workspace: '/tmp/test-workspace',
    created: Date.now(),
    updated: Date.now(),
    model: 'fixture',
    permission: 'ask',
    pinned: false,
    archived: false,
    status: 'idle',
  };
  assert.equal(canArchiveStorageSession(ordinary), true);
  assert.equal(canArchiveStorageSession({ ...ordinary, workMode: 'normal' }), true);
  const protectedStates: Partial<Session>[] = [
    { status: 'starting' },
    { status: 'running' },
    { status: 'waiting' },
    { status: 'interrupted' },
    { status: 'failed' },
    { archived: true },
    { pinned: true },
    { isChild: true },
    { managed: true },
    { parentId: randomUUID() },
    { taskId: randomUUID() },
    { delegationRoot: '/tmp/assistant' },
    { takeover: true },
    { workMode: 'goal' },
    { workMode: 'plan' },
    { draft: 'unsent' },
    { kind: 'task' },
    { kind: 'assistant' },
  ];
  for (const patch of protectedStates)
    assert.equal(canArchiveStorageSession({ ...ordinary, ...patch }), false, JSON.stringify(patch));
});

test('容量下钻只显示分类汇总，并按占用排序，不泄露项目、会话或文件名', async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'pi-storage-details-')));
  t.after(() => rm(root, { recursive:true, force:true }));
  for (const [folder, bytes] of [['staging',3], ['captures',6], ['workspaces',4], ['matters',2]] as const) {
    await mkdir(join(root, folder));
    await writeFile(join(root, folder, 'private-name'), Buffer.alloc(bytes));
  }
  const report = await scanStorage(root);
  assert.deepEqual(report.details.cache, [
    {name:'截图与粘贴内容', count:1, bytes:6}, {name:'附件暂存', count:1, bytes:3},
  ]);
  for (const key of storageCategories) {
    assert.equal(report.details[key].reduce((total, entry) => total + entry.bytes, 0), report.categories[key]);
  }
  assert.doesNotMatch(JSON.stringify(report.details), /private-name/);
});

test('仅清理已核对容量的应用 HTTP 缓存，拒绝过期和重复确认', async () => {
  let bytes = 12, calls = 0;
  const cache = new PreviewCache({
    getCacheSize: async () => bytes,
    clearCache: async () => { calls++; bytes = 0; },
  });
  await assert.rejects(cache.clear(10), /占用已变化/);
  await assert.rejects(cache.clear(0), /重新统计/);
  assert.equal(calls, 0);
  const actual = await cache.measure();
  const cleaning = cache.clear(actual);
  await assert.rejects(cache.clear(actual), /正在清理/);
  await cleaning;
  assert.equal(calls, 1);
  assert.equal(await cache.measure(), 0);
  await assert.rejects(cache.clear(actual), /占用已变化/);
  assert.equal(calls, 1);
});
