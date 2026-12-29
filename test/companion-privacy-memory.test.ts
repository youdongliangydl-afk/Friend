import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import type { PiHost } from '../src/pi/host';
import type { Message, Session } from '../src/pi/shared';
import { TextMemoryBook } from '../src/pi/text-memory-book';
import { MEMORY_IDLE_MS, TextMemoryController } from '../src/pi/text-memory-controller';
import type { NoteInput, NotePatch, NoteProposal } from '../src/pi/text-memory-types';

function setup(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'friend-companion-memory-'));
  const open = () => {
    const db = new DatabaseSync(join(root, 'memory.sqlite'));
    t.after(() => db.close());
    return new TextMemoryBook(db, root);
  };
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return { root, book: open(), open };
}

function note(topic: string, text: string, patch: Partial<NotePatch> = {}): NotePatch {
  return { topic, text, scope: 'global', scopeId: '*', state: 'accepted', kind: 'preference', evidence: [], ...patch };
}

function mirror(book: TextMemoryBook) {
  const path = join(book.root, '文字记忆');
  return readdirSync(path, { recursive: true, encoding: 'utf8' }).filter((file) => file.endsWith('.md'))
    .map((file) => readFileSync(join(path, file), 'utf8')).join('\n');
}

function harness(t: TestContext, book: TextMemoryBook, extract: (input: NoteInput) => Promise<NoteProposal[]>) {
  let now = Date.now();
  const session = { id: 'personal', title: '个人助理', kind: 'assistant', status: 'idle', workspace: '/synthetic' } as Session;
  const sessions = new Map([[session.id, session]]);
  const messages: Message[] = [];
  const host = {
    root: book.root,
    view: () => ({ messages }),
    catalog: { sessions, queue: () => [], unresolved: () => [], eventIds: () => new Set<string>() },
    config: { model: () => ({ model: 'synthetic-model', baseUrl: 'https://unused.example.test' }) },
  } as unknown as PiHost;
  const controller = new TextMemoryController(host, book, () => now, extract);
  t.after(() => controller.close());
  function turn(entryId: string, text: string, reply?: string) {
    now += 100;
    const message: Message = { id: 'message-' + entryId, role: 'user', text, entryId, at: now };
    messages.push(message);
    if (reply) messages.push({ id: 'reply-' + entryId, role: 'assistant', text: reply, entryId: 'reply-' + entryId, at: now });
    controller.consumed(session, entryId);
    controller.settled(session);
    now += MEMORY_IDLE_MS;
    return message;
  }
  return { controller, session, sessions, messages, turn };
}

test('a forbidden topic erases matching notes, their versions, evidence and mirrors across scopes', async (t) => {
  const { book, open } = setup(t);
  const first = book.apply(note('会议时段偏好', '优先辰初评审', {
    evidence: [{ sid: 'old-session', entryId: 'e1', text: '会前喜欢留下上午时间' }],
  }));
  const latest = book.apply({ ...first, text: '会议优先放上午' });
  const imported = book.apply(note('开会时间', '项目发布讨论一般放早晨', { scope: 'project', scopeId: '/synthetic' }));
  const unrelated = book.apply(note('出行偏好', '优先选择有电梯的路线'));
  const { controller } = harness(t, book, async () => []);

  await assert.rejects(controller.act({ op: 'forbidNote', id: first.id, version: first.version }), /记忆已更新/);
  assert.equal(book.list().length, 3);
  const result = await controller.act({ op: 'forbidNote', id: first.id, version: latest.version });
  assert.deepEqual(result.notes.map(({ id }) => id), [unrelated.id]);
  assert.deepEqual(result.forbidden.map(({ topic }) => topic), ['会议时段偏好']);
  assert.equal(book.get(imported.id), undefined);
  assert.deepEqual(book.history(first.id), []);
  assert.equal(book.db.prepare('SELECT COUNT(*) AS n FROM text_memory_fragments').get()?.n, 0);
  assert.doesNotMatch(mirror(book), /会议|讨论|上午|会前/);
  assert.match(mirror(book), /电梯/);

  const reopened = open();
  assert.equal(reopened.blocked('每次尽量把会排到下午'), true);
  assert.equal(reopened.blocked('Morning meetings are easier for me'), true);
  assert.equal(reopened.blocked('总是优先辰初评审'), true);
  assert.equal(reopened.blocked('每次到周五去散步'), false);
  assert.equal(reopened.recall('会议时段', 'synthetic', '/synthetic'), undefined);
  assert.deepEqual(reopened.search('开会时间', 'synthetic', '/synthetic'), []);
  assert.throws(() => reopened.apply(note('工作安排', '有时下午开会')), /以后不记/);
  assert.throws(() => reopened.apply(note('待发文件', '记录一条新的交付', {
    evidence: [{ sid: 'different-source', entryId: 'e2', text: '尽量下午开会' }],
  })), /以后不记/);
});

test('backup restore merges protected topics and release only permits new source evidence', (t) => {
  const { book, open } = setup(t);
  const { book: restored } = setup(t);
  const original = book.apply(note('茶饮偏好', '休息时泡乌龙茶', { sourceAt: Date.now() - 20_000 }));
  book.forbidNote(original.id, original.version);
  const active = book.forbiddenRules();
  restored.apply({ ...original, version: undefined });
  restored.restoreForbiddenRules(active);
  assert.equal(restored.get(original.id), undefined);
  assert.equal(restored.canStore(original), false);
  assert.throws(() => restored.apply({ ...original, version: undefined }), /以后不记/);

  book.allow(active[0].id);
  const releaseAt = book.forbiddenRules()[0].releasedAt!;
  assert.ok(Number.isSafeInteger(releaseAt));
  book.restoreForbiddenRules(active); // A backup predating the release must not re-enable the rule.
  const next = open();
  assert.equal(next.blocked('茶饮偏好'), false);
  assert.equal(next.canStore(original), false);
  assert.throws(() => next.apply(note('茶饮偏好', original.text, { sourceAt: original.sourceAt })), /早于禁记解除/);
  assert.throws(() => next.apply(note('茶饮偏好', original.text, {
    sourceAt: releaseAt + 1, sources: [{ at: releaseAt - 1, name: '旧对话' }],
  })), /早于禁记解除/);
  const fresh = next.apply(note('茶饮偏好', '休息时泡乌龙茶', { sourceAt: releaseAt + 1 }));
  assert.equal(next.get(fresh.id)?.text, '休息时泡乌龙茶');

  restored.restoreForbiddenRules(next.forbiddenRules()); // An imported release cannot lift an active local rule.
  assert.equal(restored.blocked('茶饮偏好'), true);
  restored.clear();
  assert.equal(restored.blocked('茶饮偏好'), true);
});

test('nested data restore publishes no uncommitted notes or changes in the memory mirror', (t) => {
  const { book } = setup(t);
  book.db.exec('BEGIN IMMEDIATE');
  const created = book.apply(note('语言偏好', '答复使用中文'));
  assert.equal(book.get(created.id)?.text, '答复使用中文');
  assert.doesNotMatch(mirror(book), /答复使用中文/);
  book.db.exec('ROLLBACK');
  book.refreshMirror();
  assert.equal(book.get(created.id), undefined);

  book.db.exec('BEGIN IMMEDIATE');
  book.apply(note('语言偏好', '答复使用中文'));
  book.db.exec('COMMIT');
  book.refreshMirror();
  assert.match(mirror(book), /答复使用中文/);
});

test('learning skips forbidden user and assistant turns before model input', async (t) => {
  const { book } = setup(t);
  let seen: NoteInput | undefined;
  const { controller, turn } = harness(t, book, async (input) => {
    seen = input;
    return [];
  });
  turn('old', '会议时段偏好是尽量上午');
  book.forbid('会议时段偏好');
  turn('new', '以后尽量把会排到下午');
  turn('safe', '解释时请用通俗中文', '我记得你偏好在下午开会。');
  await controller.drain();
  assert.deepEqual(seen?.turns.map(({ entryId }) => entryId), ['safe']);
  assert.equal(book.db.prepare('SELECT COUNT(*) AS n FROM memory_turns').get()?.n, 0);
});

test('a late model result cannot rebuild a topic blocked after extraction began', async (t) => {
  const { book } = setup(t);
  let finish: ((value: NoteProposal[]) => void) | undefined;
  let seen: NoteInput | undefined;
  const { controller, turn } = harness(t, book, (input) => {
    seen = input;
    return new Promise((resolve) => { finish = resolve; });
  });
  const original = turn('utterance', '我常把团队讨论放在九点半。');
  const running = controller.drain();
  assert.equal(seen?.turns[0]?.entryId, 'utterance');
  book.forbid('会议时段偏好');
  assert.ok(finish);
  finish([{ topic: '会议时段偏好', kind: 'preference', scope: 'global', text: original.text, entryIds: ['utterance'] }]);
  await running;
  assert.deepEqual(book.list(), []);
});

test('the learning grant is checked before dispatch and again before saving', async (t) => {
  const { book } = setup(t);
  let permitted = false;
  let finish: ((value: NoteProposal[]) => void) | undefined;
  let calls = 0;
  const { controller, session, turn } = harness(t, book, () => {
    calls++;
    return new Promise((resolve) => { finish = resolve; });
  });
  controller.allowLearning = (current) => current.id === session.id && permitted;
  turn('unauthorized', '我喜欢使用通俗中文。');
  await controller.drain();
  assert.equal(calls, 0);

  permitted = true;
  const original = turn('permitted', '我喜欢使用通俗中文。');
  const running = controller.drain();
  assert.equal(calls, 1);
  permitted = false;
  assert.ok(finish);
  finish([{ topic: '回答风格', kind: 'preference', scope: 'global', text: original.text, entryIds: ['permitted'] }]);
  await running;
  assert.deepEqual(book.list(), []);
});

test('provenance verifies original message identity and retains only the location metadata after deletion', async (t) => {
  const { book } = setup(t);
  const { controller, session, turn } = harness(t, book, async ({ turns }) => [{
    topic: '回复方式', text: turns[0].text, scope: 'global', kind: 'preference', origin: 'explicit', entryIds: [turns[0].entryId],
  }]);
  const original = turn('source', '请在回复里先给出结论。');
  await controller.drain();
  const learned = book.list()[0];
  assert.equal(learned.origin, 'explicit');
  const sources = { op: 'sources', id: learned.id, version: learned.version } as const;
  assert.deepEqual((await controller.act(sources)).sourceDetails, [{
    at: original.at, sid: session.id, entryId: original.entryId, name: '主对话', text: original.text,
    target: { sid: session.id, entryId: original.entryId, messageId: original.id },
  }]);

  original.text = '修改过的对话内容。';
  const editedSource = (await controller.act(sources)).sourceDetails?.[0];
  assert.equal(editedSource?.unavailable, true);
  assert.equal(editedSource?.text, undefined);
  assert.equal(editedSource?.target, undefined);

  book.forgetSession(session.id);
  const clearedSource = (await controller.act(sources)).sourceDetails?.[0];
  assert.deepEqual(clearedSource, { at: original.at, name: '主对话', unavailable: true });
  assert.deepEqual(book.get(learned.id)?.evidence, []);
  assert.doesNotMatch(mirror(book), /修改过的对话内容/);
});

test('a direct correction is recalled ahead of a narrower inference and survives later inference', async (t) => {
  const { book } = setup(t);
  let noteId = '';
  const { controller, turn } = harness(t, book, async ({ turns }) => [{
    topic: '编辑器选择', text: turns[0].text, scope: 'global', kind: 'preference',
    origin: 'inferred', entryIds: [turns[0].entryId], replaces: noteId,
  }]);
  const result = await controller.act({ op: 'add', topic: '编辑器选择', text: '默认使用 Vim', kind: 'preference' });
  const explicit = result.notes[0];
  noteId = explicit.id;
  assert.equal(explicit.origin, 'explicit');
  const edited = (await controller.act({ op: 'edit', id: explicit.id, version: explicit.version, text: '默认使用 Helix' })).notes[0];
  assert.equal(edited.origin, 'corrected');
  const source = await controller.act({ op: 'sources', id: edited.id, version: edited.version });
  assert.equal(source.sourceDetails?.[0]?.name, '你在关于你中修正');
  book.apply(note('编辑器选择', '使用 Nano', { scope: 'session', scopeId: 'personal', origin: 'inferred' }));

  turn('later', '我刚才用了 Vim。');
  await controller.drain();
  assert.equal(book.get(explicit.id)?.text, '默认使用 Helix');
  assert.match(book.recall('编辑器选择', 'personal', '/synthetic')!, /Helix/);
  assert.doesNotMatch(book.recall('编辑器选择', 'personal', '/synthetic')!, /Nano/);
});

test('old inferred preferences remain editable and lose recall priority over equally relevant recent observations', (t) => {
  const { book } = setup(t);
  const stale = book.apply(note('写作方向', '写作使用样例甲', {
    sourceAt: Date.now() - 400 * 86_400_000, origin: 'inferred',
  }));
  const recent = book.apply(note('写作习惯', '写作使用样例乙', { sourceAt: Date.now(), origin: 'inferred' }));
  const recalled = book.search('写作', 'personal', '/synthetic');
  assert.deepEqual(recalled.map(({ id }) => id), [recent.id, stale.id]);
  assert.equal(book.get(stale.id)?.text, '写作使用样例甲');
});

test('legacy personal background migrates once and a released rule never replays it', async (t) => {
  const { book, root, open } = setup(t);
  mkdirSync(join(root, 'pi-settings'));
  const file = join(root, 'pi-settings', 'preferences.json');
  writeFileSync(file, JSON.stringify({ personalization: { about: '我做公交线路规划。' } }));
  const { controller } = harness(t, book, async () => []);
  const migrated = book.get('personalization_about_v1')!;
  assert.equal(migrated.text, '我做公交线路规划。');
  assert.equal(migrated.origin, 'explicit');
  assert.equal(migrated.sources?.[0]?.name, '原个性化设置');

  await controller.act({ op: 'forbidNote', id: migrated.id, version: migrated.version });
  book.allow(book.forbiddenRules()[0].id);
  writeFileSync(file, JSON.stringify({ personalization: { instructions: '先给结论', about: '我做公交线路规划。' } }));
  const reopened = open();
  harness(t, reopened, async () => []);
  assert.equal(reopened.get(migrated.id), undefined);
});

test('禁记预览按实际同义主题包含跨范围的记忆，预览后新命中会阻止旧确认', async t => {
  const { book } = setup(t);
  const primary = book.apply(note('会议时段偏好', '会议优先放上午'));
  const project = book.apply(note('开会时间', '项目发布讨论一般放早晨', { scope: 'project', scopeId: '/example' }));
  const unrelated = book.apply(note('居住环境', '看重安静'));
  const { controller } = harness(t, book, async () => []);
  const read = async () => (await controller.act({ op: 'previewForbid', topic: primary.topic })).restriction!;
  const first = await read();
  assert.deepEqual(first.ids.sort(), [primary.id, project.id].sort());
  assert.equal(book.forbiddenRules().length, 0);
  assert.equal(book.list().length, 3);
  book.apply(note('例会安排', '周会时间最好是上午'));
  await assert.rejects(controller.act({ op: 'forbidNote', id: primary.id, version: primary.version,
    preview: first.preview }), /重新查看范围/);
  assert.equal(book.list().length, 4);
  const current = await read();
  assert.equal(current.ids.length, 3);
  const result = await controller.act({ op: 'forbidNote', id: primary.id, version: primary.version, preview: current.preview });
  assert.deepEqual(result.notes.map(item => item.id), [unrelated.id]);
});

test('来源字段缺失的旧推测只有明确确认后才升级，保存原文仍保留原版本', async t => {
  const { book } = setup(t);
  const inferred = book.apply(note('写作习惯', '喜欢分段写作'));
  const { controller } = harness(t, book, async () => []);
  const edit = { op: 'edit' as const, id: inferred.id, version: inferred.version, text: inferred.text };
  assert.equal((await controller.act(edit)).notes[0].version, inferred.version);
  const confirmed = (await controller.act({...edit, confirmInference: true})).notes[0];
  assert.equal(confirmed.version, inferred.version + 1);
  assert.equal(confirmed.origin, 'corrected');
  assert.equal(confirmed.sources?.[0]?.name, '你在关于你中确认');
});
