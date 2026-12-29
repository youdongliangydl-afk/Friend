import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import type { StoredSession } from '../src/pi/catalog';
import { PiHost } from '../src/pi/host';
import { PiSchedule } from '../src/pi/schedule';
import { searchMessages } from '../src/pi/search';
import type { Pending, QueueItem, Settings } from '../src/pi/shared';

const settings: Settings = {
  profiles: [],
  defaultMode: 'steer',
  permission: 'ask',
  webProvider: 'duckduckgo',
  webConfigured: true,
};

function fixture(t: TestContext) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'pi-archived-delete-')));
  const host = new PiHost(
    root,
    '',
    {
      get: () => settings,
      model() {
        throw Error('archived deletion must not start a model');
      },
      web: () => ({ provider: 'duckduckgo' }),
    },
    () => {},
  );
  t.after(async () => {
    await host.close();
    rmSync(root, { recursive: true, force: true });
  });
  return { root, host };
}

function archive(host: PiHost, id: string) {
  host.update(id, { archived: true });
  assert.equal(host.catalog.get(id).archived, true);
}

function patch(host: PiHost, id: string, changes: Partial<StoredSession>) {
  const session = host.catalog.get(id);
  Object.assign(session, changes);
  host.catalog.save(session);
  return session;
}

function writeTranscript(host: PiHost, session: StoredSession, text: string) {
  const piSessionId = 'archived-delete-' + session.id;
  const directory = host.catalog.dir(session.id);
  mkdirSync(directory, { recursive: true });
  const file = join(directory, 'fixture_' + piSessionId + '.jsonl');
  const timestamp = new Date(session.created).toISOString();
  writeFileSync(
    file,
    [
      JSON.stringify({
        type: 'session',
        version: 3,
        id: piSessionId,
        timestamp,
        cwd: session.workspace,
      }),
      JSON.stringify({
        type: 'message',
        id: 'fixture-entry-1',
        parentId: null,
        timestamp,
        message: {
          role: 'user',
          content: [{ type: 'text', text }],
          timestamp: session.created,
        },
      }),
    ].join('\n') + '\n',
  );
  session.file = file;
  session.piSessionId = piSessionId;
  host.catalog.save(session);
  return file;
}

async function refused(host: PiHost, id: string, pattern: RegExp) {
  await assert.rejects(host.deleteArchivedSession(id), pattern);
  assert.ok(host.catalog.sessions.has(id), '拒绝永久删除后必须保留会话与目录');
}

function count(host: PiHost, table: string, column: string, id: string) {
  return Number(
    (host.catalog.db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${column}=?`).get(id) as {
      n: number;
    }).n,
  );
}

test('deleting an archived standalone chat removes the catalog row, transcript, search hit and side records', async (t) => {
  const { host } = fixture(t);
  const chat = host.create({ title: '归档后清理' });
  const keep = host.create({ title: '保留的会话' });
  const secret = '丹顶鹤-永久删除-唯一词';
  const file = writeTranscript(host, chat, '请记住 ' + secret);
  const original = join(chat.workspace, '原文件.txt');
  writeFileSync(original, '工作区原文件不能删除');
  const queued: QueueItem = {
    id: randomUUID(),
    text: '已处理的消息',
    mode: 'steer',
    attachments: [],
    status: 'queued',
  };
  host.catalog.admit(chat, queued);
  host.catalog.mark(queued.id, chat.id, 'consumed', 'fixture-entry-1');
  host.catalog.annotate(chat.id, 'fixture-entry-1', 'reaction', ['👍']);
  host.catalog.db
    .prepare('INSERT INTO decisions VALUES(?,?,?,?,?,?)')
    .run('delete-fixture-decision', chat.id, Date.now(), 'user', 'run_shell', 1);
  host.catalog.db
    .prepare('INSERT INTO assistant_events VALUES(?,?,?)')
    .run('delete-fixture-event', chat.id, null);

  const before = await searchMessages(secret, [chat.id], (id) => host.view(id));
  assert.deepEqual(
    before.hits.map((hit) => hit.id),
    [chat.id],
    '删除前全局搜索必须能命中该会话',
  );
  assert.equal(count(host, 'commands', 'sid', chat.id), 1);
  assert.equal(count(host, 'decisions', 'sid', chat.id), 1);
  assert.equal(count(host, 'message_annotations', 'sid', chat.id), 1);
  assert.equal(count(host, 'assistant_events', 'sid', chat.id), 1);

  archive(host, chat.id);
  assert.ok(existsSync(host.catalog.dir(chat.id)));
  assert.ok(existsSync(file));
  await host.deleteArchivedSession(chat.id);

  assert.equal(host.catalog.sessions.has(chat.id), false);
  assert.equal(
    host.catalog.list().some((session) => session.id === chat.id),
    false,
  );
  assert.equal(existsSync(host.catalog.dir(chat.id)), false, '会话目录应在永久删除后移除');
  assert.equal(existsSync(file), false);
  assert.throws(() => host.view(chat.id), /找不到会话/);
  const after = await searchMessages(secret, [chat.id], (id) => host.view(id));
  assert.deepEqual(after.hits, []);
  assert.equal(after.skipped, 1, '已删除会话在全局搜索里应跳过而非命中');
  for (const table of ['commands', 'decisions', 'message_annotations', 'assistant_events'])
    assert.equal(count(host, table, 'sid', chat.id), 0, table + ' 应随会话清理');
  assert.equal(count(host, 'sessions', 'id', chat.id), 0);
  assert.ok(host.catalog.sessions.has(keep.id), '其他会话不受影响');
  assert.ok(existsSync(original), '永久删除不能动工作区原文件');
  await assert.rejects(host.deleteArchivedSession(chat.id), /会话不存在或已删除/);
});

test('permanent deletion refuses unarchived chats, other kinds and their identities', async (t) => {
  const { host } = fixture(t);
  const activeChat = host.create();
  await refused(host, activeChat.id, /只能永久删除已归档的会话/);

  for (const kind of ['assistant', 'task'] as const) {
    const session = host.create({ kind });
    patch(host, session.id, { archived: true });
    await refused(host, session.id, /只能永久删除普通会话/);
  }

  const guarded: [string, Partial<StoredSession>][] = [
    ['taskId', { taskId: randomUUID() }],
    ['takeover', { takeover: true }],
    ['parentId', { parentId: randomUUID() }],
    ['isChild', { isChild: true }],
    ['delegationRoot', { delegationRoot: '/tmp/delegated-root' }],
  ];
  for (const [name, changes] of guarded) {
    const session = host.create();
    patch(host, session.id, { archived: true, ...changes });
    await refused(host, session.id, /只能永久删除独立的已归档普通会话/);
    assert.ok(host.catalog.sessions.has(session.id), name + ' 必须保留');
  }

  for (const key of ['managed', 'isDelegatedChild'] as const) {
    const session = host.create();
    archive(host, session.id);
    host.extension = { [key]: () => true };
    try {
      await refused(host, session.id, /只能永久删除独立的已归档普通会话/);
    } finally {
      host.extension = {};
    }
    await host.deleteArchivedSession(session.id);
  }
});

test('permanent deletion refuses a chat that still has a child and succeeds once the child is gone', async (t) => {
  const { host } = fixture(t);
  const parent = host.create({ title: '父会话' });
  archive(host, parent.id);
  const child = host.create({ title: '子会话', parentId: parent.id });
  await refused(host, parent.id, /此会话还有子会话/);
  patch(host, child.id, { archived: true });
  await refused(host, child.id, /只能永久删除独立的已归档普通会话/);
  await host.forget(child.id);
  await host.deleteArchivedSession(parent.id);
  assert.equal(host.catalog.sessions.has(parent.id), false);
  assert.equal(host.catalog.sessions.has(child.id), false);
});

test('permanent deletion refuses active statuses, quota and a busy plugin lifecycle', async (t) => {
  const { host } = fixture(t);
  for (const status of ['starting', 'running', 'waiting'] as const) {
    const session = host.create();
    archive(host, session.id);
    patch(host, session.id, { status });
    await refused(host, session.id, /此会话正在运行或有待处理操作/);
    patch(host, session.id, { status: 'idle' });
    await host.deleteArchivedSession(session.id);
  }

  const quota = host.create();
  archive(host, quota.id);
  patch(host, quota.id, {
    quota: { state: 'waiting', queuedAt: Date.now(), resetAt: Date.now() + 60_000 },
  });
  await refused(host, quota.id, /此会话正在运行或有待处理操作/);
  patch(host, quota.id, { quota: undefined });
  await host.deleteArchivedSession(quota.id);

  const busy = host.create();
  archive(host, busy.id);
  const internals = host as unknown as { retiring: Set<string> };
  internals.retiring.add(busy.id);
  try {
    await refused(host, busy.id, /此会话正在运行或有待处理操作/);
  } finally {
    internals.retiring.delete(busy.id);
  }
  await host.deleteArchivedSession(busy.id);
});

test('permanent deletion refuses queued, unresolved and pending work and succeeds once cleared', async (t) => {
  const { host } = fixture(t);
  const queued = host.create();
  archive(host, queued.id);
  const item: QueueItem = {
    id: randomUUID(),
    text: '未完成的消息',
    mode: 'steer',
    attachments: [],
    status: 'queued',
  };
  host.catalog.admit(queued, item);
  await refused(host, queued.id, /此会话还有未完成的消息或待核实的操作/);
  host.catalog.mark(item.id, queued.id, 'discarded');
  await host.deleteArchivedSession(queued.id);

  const unresolved = host.create();
  archive(host, unresolved.id);
  host.catalog.db
    .prepare('INSERT INTO external_calls VALUES(?,?,?,?,?)')
    .run('delete-fixture-external', unresolved.id, 'call-fixture', 'fixture://target', Date.now());
  await refused(host, unresolved.id, /此会话还有未完成的消息或待核实的操作/);
  host.catalog.verified(unresolved.id, 'delete-fixture-external');
  await host.deleteArchivedSession(unresolved.id);

  const pending = host.create();
  archive(host, pending.id);
  const request: Pending = {
    id: 'delete-fixture-pending',
    kind: 'question',
    revision: 0,
    title: '待处理问题',
    detail: '',
    options: ['A', 'B'],
  };
  const originalPending = host.pending;
  host.pending = (id) => (id === pending.id ? [request] : originalPending.call(host, id));
  try {
    await refused(host, pending.id, /此会话还有未完成的消息或待核实的操作/);
  } finally {
    host.pending = originalPending;
  }
  await host.deleteArchivedSession(pending.id);
});

test('permanent deletion refuses chat schedules from both schedule tables and editing', async (t) => {
  const { host } = fixture(t);
  const chat = host.create({ title: '有定时任务的会话' });
  archive(host, chat.id);
  host.catalog.db.exec(
    'CREATE TABLE IF NOT EXISTS pi_chat_schedules(session_id TEXT PRIMARY KEY, workspace TEXT NOT NULL, prompt TEXT NOT NULL) STRICT',
  );
  host.catalog.db
    .prepare('INSERT INTO pi_chat_schedules VALUES(?,?,?)')
    .run(chat.id, chat.workspace, '每天检查日报');
  await refused(host, chat.id, /此会话还有定时任务/);
  host.catalog.db.prepare('DELETE FROM pi_chat_schedules WHERE session_id=?').run(chat.id);
  await host.deleteArchivedSession(chat.id);

  const scheduled = host.create({ title: '有 chat 定时计划会话' });
  archive(host, scheduled.id);
  const schedule = new PiSchedule(host.catalog.db);
  schedule.set('chat:' + scheduled.id, { kind: 'interval', everyMinutes: 5 });
  await refused(host, scheduled.id, /此会话还有定时任务/);
  schedule.remove('chat:' + scheduled.id);
  await host.deleteArchivedSession(scheduled.id);

  const editing = host.create({ title: '正在编辑的会话' });
  archive(host, editing.id);
  const internals = host as unknown as { editing: Set<string> };
  internals.editing.add(editing.id);
  try {
    await refused(host, editing.id, /此会话正在运行或有待处理操作/);
  } finally {
    internals.editing.delete(editing.id);
  }
  await host.deleteArchivedSession(editing.id);
});

test('permanent deletion refuses a missing id without touching unrelated sessions', async (t) => {
  const { host } = fixture(t);
  const survivor = host.create();
  await assert.rejects(host.deleteArchivedSession(randomUUID()), /会话不存在或已删除/);
  assert.ok(host.catalog.sessions.has(survivor.id));
});

test('归档恢复保留同一历史，目录不可用时仅经核对重选，权限回到询问', async (t) => {
  const { host, root } = fixture(t);
  const source = join(root, 'source'), destination = join(root, 'target');
  mkdirSync(source);
  mkdirSync(destination);
  const chat = host.create({ workspace: source });
  const file = writeTranscript(host, patch(host, chat.id, { permission:'auto', draft:'留存草稿' }), '历史正文');
  const original = readFileSync(file);
  const move = (workspace: string, check = () => {}) =>
    host.switchProject(chat.id, { workspace, temporary:false, restoreArchived:true }, check);
  archive(host, chat.id);
  await assert.rejects(move(destination), /恢复到原项目/);
  host.update(chat.id, {archived:false});
  assert.equal(host.catalog.get(chat.id).workspace, source);
  archive(host, chat.id);
  const epoch = host.catalog.get(chat.id).effectEpoch;
  renameSync(source, source + '-moved');
  assert.throws(() => host.update(chat.id, {archived:false}), /原项目目录不可用/);
  await assert.rejects(move(source), /有效的项目文件夹/);
  symlinkSync(destination, source, 'dir');
  assert.throws(() => host.update(chat.id, {archived:false}), /原项目目录不可用/);
  await assert.rejects(move(source), /有效的项目文件夹/);
  await assert.rejects(host.switchProject(chat.id, {workspace:destination, temporary:false}, () => {}), /不支持/);
  let checks = 0;
  await assert.rejects(move(destination, () => {
    if (++checks === 2) {
      renameSync(destination, destination + '-moved');
      mkdirSync(destination);
    }
  }), /项目目录已变化/);
  assert.equal(host.catalog.get(chat.id).archived, true);
  assert.equal(host.catalog.get(chat.id).workspace, source);
  await move(destination);
  const current = host.catalog.get(chat.id);
  assert.equal(current.archived, false);
  assert.equal(current.workspace, destination);
  assert.equal(current.permission, 'ask');
  assert.equal(current.effectEpoch, (epoch ?? 0) + 1);
  assert.equal(current.projectTransfer, undefined);
  assert.equal(current.transcriptCwd, source);
  assert.equal(current.draft, '留存草稿');
  assert.equal(current.file, file);
  assert.deepEqual(readFileSync(file), original);
  assert.match(JSON.stringify(host.view(chat.id).messages), /历史正文/);
  await assert.rejects(move(destination), /不支持/);
});
