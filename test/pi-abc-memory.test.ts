import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { MEMORY_IDLE_MS, TextMemoryController } from '../src/pi/text-memory-controller';
import { TextMemoryBook } from '../src/pi/text-memory-book';
import type { PiHost } from '../src/pi/host';
import type { Message, Session } from '../src/pi/shared';
import type { NoteInput, NotePatch, NoteProposal } from '../src/pi/text-memory-types';

type Model = ReturnType<PiHost['config']['model']>;
type Extractor = (input: NoteInput, config: Model) => Promise<NoteProposal[]>;

const DAY = 24 * 60 * 60 * 1000;

function patch(overrides: Partial<NotePatch> = {}): NotePatch {
  return {
    scope: 'project',
    scopeId: '/w/a',
    topic: '回复语言',
    kind: 'preference',
    text: '默认使用中文回复',
    state: 'accepted',
    evidence: [{ sid: 's1', entryId: 'e1', text: '用户原话' }],
    ...overrides,
  };
}

function session(id: string, workspace: string): Session {
  return {
    id,
    kind: 'chat',
    title: id,
    workspace,
    created: 1,
    updated: 1,
    model: 'test-model',
    permission: 'ask',
    pinned: false,
    archived: false,
    status: 'idle',
  };
}

function createHost(root: string, sessions: Session[], messages: Record<string, Message[]>) {
  const byId = new Map(sessions.map((item): [string, Session] => [item.id, item]));
  return {
    root,
    workerPath: '',
    config: {
      model: (profileId?: string) => ({
        model: 'test-model',
        baseUrl: 'http://localhost',
        apiKey: 'test-key',
        ...(profileId ? { profileId } : {}),
      }),
    },
    catalog: {
      sessions: byId,
      queue: () => [],
      unresolved: () => [],
      eventIds: () => new Set<string>(),
    },
    view: (id: string) => ({
      session: byId.get(id),
      messages: messages[id] ?? [],
      delta: '',
      pending: [],
      queue: [],
      tools: [],
    }),
  } as unknown as PiHost;
}

function tempDir(t: { after(fn: () => void): void }): string {
  const dir = mkdtempSync(join(tmpdir(), 'abc-memory-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('全局偏好与项目例外并存，局部优先且各项目查询互不干扰', (t) => {
  const dir = tempDir(t);
  const db = new DatabaseSync(join(dir, 'memory.sqlite'));
  t.after(() => db.close());
  const book = new TextMemoryBook(db, join(dir, 'root'));
  const now = Date.now();

  const global = book.apply(
    patch({ scope: 'global', scopeId: '*', text: '默认使用中文回复', sourceAt: now }),
  );
  const projectA = book.apply(
    patch({ scope: 'project', scopeId: '/w/a', text: '项目A内使用英文回复', sourceAt: now + 1 }),
  );
  const projectB = book.apply(
    patch({ scope: 'project', scopeId: '/w/b', text: '项目B内使用日文回复', sourceAt: now + 2 }),
  );

  // 三者并存，没有互相覆盖或误晋升。
  assert.equal(book.list().length, 3);
  assert.equal(book.get(global.id)?.scope, 'global');
  assert.equal(book.get(projectA.id)?.scopeId, '/w/a');
  assert.equal(book.get(projectB.id)?.scopeId, '/w/b');

  // 项目内查询被局部例外遮蔽，不返回全局旧值或其他项目偏好。
  assert.deepEqual(
    book.search('回复语言', 's', '/w/a').map((note) => note.id),
    [projectA.id],
  );
  assert.deepEqual(
    book.search('回复语言', 's', '/w/b').map((note) => note.id),
    [projectB.id],
  );
  assert.deepEqual(
    book.search('回复语言', 's', '/w/other').map((note) => note.id),
    [global.id],
  );

  const recalledA = book.recall('英文 回复', 's', '/w/a');
  assert.ok(recalledA);
  assert.match(recalledA, /项目A内使用英文回复/);
  assert.doesNotMatch(recalledA, /默认使用中文回复|项目B/);
  const recalledOther = book.recall('回复语言', 's', '/w/other');
  assert.ok(recalledOther);
  assert.match(recalledOther, /默认使用中文回复/);
  assert.doesNotMatch(recalledOther, /项目A|项目B/);
});

test('项目例外不会被误晋升覆盖全局，手改与遗忘优先且查询立即反映', async (t) => {
  const dir = tempDir(t);
  const db = new DatabaseSync(join(dir, 'memory.sqlite'));
  t.after(() => db.close());
  const book = new TextMemoryBook(db, join(dir, 'root'));
  let current = Date.now() + DAY;
  const clock = {
    now: () => current,
    add: (ms: number) => {
      current += ms;
    },
  };

  const messages: Message[] = [];
  const s = session('s1', '/ws/app');
  const host = createHost(dir, [s], { s1: messages });
  const global = book.apply(
    patch({
      scope: 'global',
      scopeId: '*',
      topic: '回复语言',
      text: '默认使用中文回复',
      sourceAt: 1,
    }),
  );
  const exception = book.apply(
    patch({
      scope: 'project',
      scopeId: '/ws/app',
      topic: '回复语言',
      text: '本项目使用英文回复',
      sourceAt: 2,
    }),
  );

  let pending: NoteProposal[] = [];
  const extractor: Extractor = () => Promise.resolve(pending);
  const controller = new TextMemoryController(host, book, clock.now, extractor);
  t.after(() => controller.close());

  const turn = async (entryId: string, text: string) => {
    messages.push({ id: entryId, role: 'user', text, at: 1, entryId });
    controller.consumed(s, entryId);
    controller.settled(s);
    clock.add(MEMORY_IDLE_MS);
    await controller.drain();
  };

  // 试图把项目例外晋升为全局：目标全局已有同一主题，必须拒绝。
  pending = [
    {
      topic: '回复语言',
      kind: 'preference',
      text: '所有项目都用英文回复',
      entryIds: ['u1'],
      scope: 'global',
      promotes: exception.id,
    },
  ];
  await turn('u1', '所有项目都用英文回复');
  assert.equal(book.get(exception.id)?.scope, 'project');
  assert.equal(book.get(exception.id)?.text, '本项目使用英文回复');
  assert.equal(book.get(global.id)?.text, '默认使用中文回复');
  assert.equal(book.list().length, 2);

  // 即时手动编辑：查询立即反映新内容，并标记为手改。
  const edited = await controller.act({
    op: 'edit',
    id: exception.id,
    version: exception.version,
    text: '本项目使用韩文回复',
  });
  const manualNow = book.get(exception.id)!;
  assert.equal(manualNow.manual, true);
  assert.equal(manualNow.text, '本项目使用韩文回复');
  assert.ok(edited.notes.some((note) => note.id === exception.id && note.text === '本项目使用韩文回复'));
  assert.deepEqual(
    book.search('回复语言', 's', '/ws/app').map((note) => note.id),
    [exception.id],
  );
  assert.match(book.recall('韩文', 's', '/ws/app')!, /本项目使用韩文回复/);
  assert.equal(book.recall('中文', 's', '/ws/app'), undefined);

  // 后台提取不得覆盖手改记忆。
  pending = [
    {
      topic: '回复语言',
      kind: 'preference',
      text: '本项目使用英文回复',
      entryIds: ['u2'],
      scope: 'project',
      replaces: exception.id,
    },
  ];
  await turn('u2', '本项目使用英文回复');
  assert.equal(book.get(exception.id)?.text, '本项目使用韩文回复');
  assert.equal(book.get(exception.id)?.version, manualNow.version);

  // 明确遗忘后，旧时间点的提取不会悄悄恢复；新的原话可以重新记忆。
  const forgotten = await controller.act({
    op: 'forget',
    id: exception.id,
    version: book.get(exception.id)!.version,
  });
  assert.equal(
    forgotten.notes.some((note) => note.id === exception.id),
    false,
  );
  assert.equal(book.get(exception.id), undefined);
  pending = [
    {
      topic: '回复语言',
      kind: 'preference',
      text: '本项目使用英文回复',
      entryIds: ['u3'],
      scope: 'project',
    },
  ];
  await turn('u3', '本项目使用英文回复');
  assert.equal(
    book.list().some((note) => note.scopeId === '/ws/app'),
    false,
  );

  clock.add(DAY);
  pending = [
    {
      topic: '回复语言',
      kind: 'preference',
      text: '本项目使用英文回复',
      entryIds: ['u4'],
      scope: 'project',
    },
  ];
  await turn('u4', '本项目使用英文回复');
  const recreated = book.list().find((note) => note.scopeId === '/ws/app');
  assert.ok(recreated);
  assert.equal(recreated.text, '本项目使用英文回复');
  assert.equal(book.get(global.id)?.text, '默认使用中文回复');
});

test('陈旧且不相关的偏好被合理降权', (t) => {
  const dir = tempDir(t);
  const db = new DatabaseSync(join(dir, 'memory.sqlite'));
  t.after(() => db.close());
  const book = new TextMemoryBook(db, join(dir, 'root'));
  const now = Date.now();

  const fresh = book.apply(
    patch({
      scope: 'project',
      scopeId: '/w/x',
      topic: '新配置说明',
      text: 'alpha beta',
      sourceAt: now,
    }),
  );
  // 旧偏好正文更短，原始匹配分更高；按时间降权后应排在新偏好之后。
  const stale = book.apply(
    patch({
      scope: 'project',
      scopeId: '/w/x',
      topic: '旧',
      text: 'alpha beta',
      sourceAt: now - 400 * DAY,
    }),
  );
  const irrelevant = book.apply(
    patch({
      scope: 'project',
      scopeId: '/w/x',
      topic: '咖啡',
      text: '用户喜欢咖啡',
      sourceAt: now,
    }),
  );

  const found = book.search('alpha beta', 's', '/w/x', 10);
  assert.equal(found[0]?.id, fresh.id);
  assert.ok(found.some((note) => note.id === stale.id));
  assert.ok(!found.some((note) => note.id === irrelevant.id));
  const recalled = book.recall('alpha beta', 's', '/w/x');
  assert.ok(recalled);
  assert.ok(recalled.indexOf('alpha beta') >= 0);
});
