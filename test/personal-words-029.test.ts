import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { createElement as h } from 'react';
import { renderToStaticMarkup as render } from 'react-dom/server';
import type { PiHost } from '../src/pi/host';
import type { Message, Session, Task } from '../src/pi/shared';
import { TextMemoryBook } from '../src/pi/text-memory-book';
import { MEMORY_IDLE_MS, TextMemoryController } from '../src/pi/text-memory-controller';
import { explicitPreference, preferenceReceipts } from '../src/pi/personal-preference';
import { originalMatterMessage } from '../src/pi/renderer/personal-navigation';
import { matterTimeline, PersonalMatterStatus } from '../src/pi/renderer/PersonalMatterStatus';
import { groupTasksByMatter, type ReceiptCard } from '../src/pi/renderer/assistant-desk';
import { handoffTimeline, handoffId } from '../src/pi/renderer/handoff-projection';
import { MatterRail } from '../src/pi/renderer/MatterRail';

const styles = registerHooks({
  load(url, context, next) {
    return url.endsWith('.css') ? { format: 'module', source: '', shortCircuit: true } : next(url, context);
  },
});
const [{ PreferenceReceipt }, { ConversationReferenceReview }] = await Promise.all([
  import('../src/pi/renderer/PreferenceReceipt'),
  import('../src/pi/renderer/ConversationReferences'),
]).finally(() => styles.deregister());

const never = () => assert.fail('Rendering must not navigate or request access');
const phrase = '以后读书会尽量定在周六下午。';
function setup(t: TestContext, extractor?: ConstructorParameters<typeof TextMemoryController>[3]) {
  const root = mkdtempSync(join(tmpdir(), 'friend-029-preference-'));
  const db = new DatabaseSync(':memory:');
  const book = new TextMemoryBook(db, root);
  const session = { id: 'p', kind: 'assistant', workspace: root, status: 'running' } as Session;
  const messages: Message[] = [];
  const sessions = new Map([[session.id, session]]);
  const events = new Set<string>();
  const host = { root, catalog: { sessions, eventIds: () => events, queue: () => [], unresolved: () => [] },
    config: { model: () => ({ model: 'synthetic', baseUrl: 'https://example.invalid' }) },
    view: () => ({ messages }) } as unknown as PiHost;
  let now = Date.now();
  const controller = new TextMemoryController(host, book, () => now, extractor);
  t.after(() => { controller.close(); db.close(); rmSync(root, { recursive: true, force: true }); });
  function consume(id: string, change: Partial<Message> = {}) {
    const message: Message = { id: 'message-' + id, entryId: id, role: 'user', text: phrase, at: Date.now(), ...change };
    messages.push(message);
    controller.consumed(session, id);
    return message;
  }
  return { book, session, controller, consume, sessions, events, advance: () => { now += MEMORY_IDLE_MS; } };
}

test('P08 standalone durable statements only, with topic and no grant or model dependency in the parser', () => {
  assert.deepEqual(explicitPreference(phrase), { topic: '读书会', text: phrase });
  assert.equal(explicitPreference('今后例会优先选工作日。')?.topic, '例会');
  for (const text of ['周六下午读书会。', '以后读书会尽量定在周六下午？', '“' + phrase + '”', '以后如果下雨读书会尽量取消',
    '以后读书会尽量不要定在周六', '以后读书会尽量定在周六，仅限这次', '以后读书会尽量定在周六。再通知所有人。',
    '以后读书会尽量定在周六\n笔记', '他建议' + phrase, '以后读书会尽量定在周六〔会话1〕', '以后读书会尽量定在周六然后通知大家'])
    assert.equal(explicitPreference(text), undefined, text);
  assert.deepEqual(preferenceReceipts(undefined, 'p'), []);
});

test('P08 current owner can correct, check the exact original and withdraw only the new version, with no delayed replay', async t => {
  const { controller, book, session, consume } = setup(t);
  const prior = book.apply({ topic: '读书会', kind: 'preference', scope: 'global', scopeId: '*', text: '默认周日',
    state: 'accepted', manual: true, origin: 'explicit' });
  let updates = 0;
  controller.afterLearning = () => { ++updates; };
  const input = consume('e1');
  controller.consumed(session, 'e1');
  assert.equal(updates, 1);
  assert.equal(controller.remember(session).status, 'saved');
  assert.deepEqual(preferenceReceipts(book, 'foreign'), []);
  assert.equal(book.search('读书会', 'foreign', '/foreign')[0].id, prior.id);
  const [alert] = preferenceReceipts(book, session.id);
  assert.equal(alert.read, true);
  assert.equal(alert.text, phrase);
  const receipt = render(h(PreferenceReceipt, { owner: session.id, id: 'card', alert }));
  assert.match(receipt, /已记住偏好.*以后读书会尽量定在周六下午。.*更正.*只用于这次/s);
  assert.doesNotMatch(receipt, /查看来源|主对话|展开原文|仅限读书会|原消息|memory-source/);
  assert.equal(book.search('读书会', 'p', book.root)[0].id, alert.id);
  await controller.act({ op: 'edit', id: alert.id, version: 1, text: '读书会优先周五' });
  await assert.rejects(controller.act({ op: 'forget', id: alert.id, version: 1 }), /已更新/);
  const corrected = preferenceReceipts(book, session.id)[0];
  assert.equal(corrected.preference?.corrected, true);
  assert.equal(corrected.text, '读书会优先周五');
  const source = { op: 'sources', id: alert.id, version: 2 } as const;
  const details = (await controller.act(source)).sourceDetails!;
  assert.equal(details[1].text, phrase);
  assert.equal(details[1].target?.messageId, input.id);
  input.text = 'changed';
  const removed = (await controller.act(source)).sourceDetails![1];
  assert.equal(removed.unavailable, true);
  assert.equal(removed.text, undefined);
  await controller.act({ op: 'forget', id: alert.id, version: 2 });
  input.text = phrase;
  controller.consumed(session, 'e1');
  assert.deepEqual(preferenceReceipts(book, session.id), []);
  assert.deepEqual(book.history(alert.id), []);
  assert.equal(book.db.prepare('SELECT count(*) AS n FROM memory_turns').get()?.n, 0);
  assert.deepEqual(book.search('读书会', session.id, book.root).map(n => n.id), [prior.id]);
});

test('P08 no automatic receipt for attachments, one-offs, delegated turns, disabled learning or forbidden topics', t => {
  const { controller, book, session, events, consume } = setup(t);
  events.add('background');
  consume('background');
  consume('transient', { text: '这次读书会尽量定在周六下午。' });
  consume('attachment', { materials: [{ name: 'schedule.txt' }] });
  consume('task', { taskOrigin: 'scheduled' });
  consume('reply', { replyTo: { id: 'a', role: 'user', text: '历史' } });
  consume('quote', { companionRef: { kind: 'goal', id: 'g', version: 1 } });
  controller.allowLearning = () => false;
  consume('disabled');
  controller.allowLearning = () => true;
  book.forbid('读书会');
  consume('forbidden');
  assert.deepEqual(preferenceReceipts(book, session.id), []);
});

test('D02 backend evidence still rechecks permission and loses the original upon revocation', async t => {
  const { controller, book, session, sessions, consume } = setup(t);
  const work = { ...session, id: 'work', kind: 'chat' as const, status: 'idle' as const };
  sessions.set(work.id, work);
  const original = consume('source', { text: '报名需要标注人数。' });
  const note = book.apply({ topic: '报名', kind: 'preference', scope: 'global', scopeId: '*', text: '注明人数',
    state: 'accepted', evidence: [{ sid: work.id, entryId: original.entryId!, text: original.text }] });
  const action = { op: 'sources', id: note.id, version: note.version } as const;
  const visible = (await controller.act(action, id => id === work.id)).sourceDetails![0];
  assert.equal(visible.text, original.text);
  const hidden = (await controller.act(action, () => false)).sourceDetails![0];
  assert.equal(hidden.unavailable, true);
  assert.equal(hidden.text, undefined);
  assert.equal(hidden.target, undefined);
});

test('D01 Personal does not render a review dialog, Work retains its own controls', () => {
  const source = { id: 'ref', version: '1', updated: 1, project: '准备资料', title: '活动人数' };
  const options = { id: 'personal', rows: [{ tag: '@〔活动人数〕', start: 0, end: 7, selected: { source, origin: 'link' as const } }],
    valid: () => true, back: never, remove: never, open: never };
  const html = render(h(ConversationReferenceReview, { ...options, personal: true }));
  assert.equal(html, '');
  assert.match(render(h(ConversationReferenceReview, { ...options, personal: false })), /打开原会话/);
  assert.doesNotMatch(render(h(ConversationReferenceReview, { ...options, personal: true, valid: () => false })),
    /准备资料|查看引用全文|打开原会话/);
});

const task = {
  id: 't1', matterId: 'm', topic: '报名', title: '内部步骤', goal: '内部目标', summary: '内部信息',
  sessionId: 's', workspace: '/test', created: 2, updated: 4, status: 'done', takeover: false, delegationId: 'd',
  personalOriginEntryId: 'entry-1', currentRunId: 'r1', runs: [], pending: [],
  files: [{ version: 'v', at: 3, path: '名单.xlsx', sessionId: 's', runId: 'r1', snapshotAvailable: true }],
} satisfies Task;

test('P04 only current delivered files appear with the verified result and the outstanding next step', () => {
  const waiting = { ...task, id: 't2', status: 'waiting' as const, files: [], dependencyState: 'waiting' as const };
  const groups = groupTasksByMatter([task, waiting]);
  const card: ReceiptCard = { task, files: task.files, status: 'done', runId: 'r1',
    verification: { state: 'verified', conclusion: '名单已按报名时间排序。', limitations: ['场地还没有确认。'],
      nextStep: '需要再核对座位数量。', evidence: [], basis: [], repairTaskIds: [], fingerprint: 'f' } };
  const view = () => {
    const feed = matterTimeline([], groups, new Map([['receipt', [card]]]), new Map([['receipt', 5]]), []);
    return render(h(PersonalMatterStatus, { card: [...feed.cards.values()][0], onFile: never, onOpen: never, onQuote: never }));
  };
  assert.match(view(), /名单已按报名时间排序.*名单.xlsx.*场地还没有确认.*需要再核对座位数量/s);
  assert.doesNotMatch(view(), /内部|已完成 1|分工/);
  card.runId = 'other';
  assert.doesNotMatch(view(), /名单.xlsx|名单已按报名时间排序/);
});

test('D04 original anchor requires one live owner message or the matching handoff receipt, never the task name', () => {
  const [group] = groupTasksByMatter([task]);
  const message = { id: 'entry-1', entryId: 'entry-1', text: '报名', role: 'user' as const, at: 1 };
  const same = { ...message, id: 'other', entryId: 'other' };
  const readable = new Set([message.id, same.id]);
  assert.equal(originalMatterMessage(group, [same, message], readable), message.id);
  assert.equal(originalMatterMessage(group, [same], readable), undefined);
  assert.equal(originalMatterMessage(group, [message, message], readable), undefined);
  assert.equal(originalMatterMessage(group, [message], new Set()), undefined);
  const transfer = { ...task, handoff: { project: '活动目录', branch: true, permissions: [] } };
  const handoff = groupTasksByMatter([transfer]);
  const cards = handoffTimeline([], [transfer]).cards;
  assert.equal(originalMatterMessage(handoff[0], [], readable, cards), handoffId(task));
  const rail = () => render(h(MatterRail, { tab: 'matters', groups: handoff, reportTimes: new Map(),
    expanded: false, decisions: [], handoffCards: cards, setTab: never, onOpenReport: never,
    onLocate: never, onClose: never, onExpand: never, onQuote: never }));
  assert.match(rail(), /活动目录 · 来自原对话分支.*回到原消息/s);
  assert.doesNotMatch(rail(), /历史汇报|交付文件|正在处理，结果会在主对话更新|pa-rail__title/);
  assert.equal(rail().match(/aria-label="搜索事项"/g)?.length, 1);
  cards.clear();
  assert.doesNotMatch(rail(), /回到原消息/);
  assert.match(rail(), /查看事项.*活动目录 · 来自原对话分支/s);
});

test('D04 side rail only offers file and report navigation for available records', () => {
  const groups = groupTasksByMatter([task]);
  const rail = (files: Task['files']) => render(h(MatterRail, {
    tab: 'matters', groups, reportTimes: new Map([['receipt', 4]]),
    reports: new Map<string, ReceiptCard[]>([['receipt', [{ task, files, runId: 'r1', status: 'done' }]]]),
    expanded: false, decisions: [], setTab: never, onOpenReport: never, onHistory: never,
    onClose: never, onExpand: never, onQuote: never,
  }));
  assert.match(rail(task.files), /查找历史成果.*交付文件.*历史汇报/s);
  assert.match(rail([]), /历史汇报/);
  assert.doesNotMatch(rail([]), /交付文件/);
});

test('P08 service projection updates the main timeline after a direct committed turn, with no reminder, access or outgoing event', async t => {
  const [{ PiHost }, { Manager }, { PiSchedule }, { CompanionService }, { modelIdentity }, { companionChatEntries }] =
    await Promise.all([import('../src/pi/host'), import('../src/pi/manager'), import('../src/pi/schedule'),
      import('../src/pi/companion-service'), import('../src/pi/companion-policy'), import('../src/pi/renderer/useCompanion')]);
  const root = mkdtempSync(join(tmpdir(), 'friend-029-projection-'));
  const profile = { id: 'synthetic', baseUrl: 'https://example.invalid/v1', model: 'fixture', active: true, locked: false };
  const host = new PiHost(root, '', {
    get: () => ({ profiles: [profile], defaultMode: 'followUp', permission: 'ask', webProvider: 'duckduckgo', webConfigured: false }),
    model: () => ({ ...profile, modelProfileId: profile.id, apiKey: 'synthetic' }),
    web: () => ({ provider: 'duckduckgo' }),
  }, () => {});
  const session = host.create({ kind: 'assistant', profileId: profile.id });
  const owner = session.id, manager = new Manager(host, new PiSchedule(host.catalog.db));
  const service = new CompanionService(host, manager, {
    owner: () => owner, available: () => true, locked: () => false, busy: () => false,
    openOverlay: never, shortcut() {}, login: () => false, tray: () => false,
    afterClear: never, changed() {}, urgent: never, pickScope: never,
  });
  t.after(async () => {
    await service.close();
    manager.close();
    await host.close();
    rmSync(root, { recursive: true, force: true });
  });
  await service.command({ owner, revision: service.policy.revision(owner), command: {
    op: 'model', identity: modelIdentity(host, profile.id), allow: ['chat', 'memory'],
  } });
  host.enableMemory();
  const controller = host.curation!;
  controller.allowLearning = s => service.allows(s, s.profileId, ['memory', 'chat']);
  const messages: Message[] = [];
  const original = host.view.bind(host);
  t.mock.method(host, 'view', (sid: string) => ({ ...original(sid), messages }));
  const view = () => service.command({ owner, command: { op: 'view' } });
  const before = await view();
  service.send(owner, 'request-1', phrase, () => {
    messages.push({ id: 'user-1', entryId: 'user-1', text: phrase, at: Date.now(), role: 'user' });
    controller.consumed(session, 'user-1');
  }, { allowPreference: true });
  const after = await view();
  const card = after.alerts.find(item => item.preference);
  assert.ok(card?.preference);
  assert.deepEqual(before.prefs, after.prefs);
  assert.deepEqual(before.watches, after.watches);
  assert.deepEqual(before.outgoing, after.outgoing);
  assert.ok(companionChatEntries(after).some(item => item.id === 'companion-alert-' + card.id));
  assert.ok(!service.events.list(owner, after.prefs).some(item => item.id === card.id));
  await controller.act({ op: 'forget', id: card.id, version: card.preference.version });
  assert.deepEqual((await view()).alerts, before.alerts);
});

test('P08 delayed extraction cannot turn an explicitly one-off arrangement into a preference', async t => {
  let attempts = 0;
  const { book, session, controller, consume, advance } = setup(t, async input => {
    attempts++;
    assert.equal(input.turns[0].entryId, 'once');
    return [{ topic: '读书会', text: '读书会优先周日', scope: 'global', kind: 'preference',
      origin: 'explicit', entryIds: ['once'] }];
  });
  consume('once', { text: '这次读书会尽量定在周日。' });
  session.status = 'idle';
  controller.settled(session);
  advance();
  await controller.drain();
  assert.equal(attempts, 1);
  assert.deepEqual(book.list(), []);
  assert.equal(book.db.prepare('SELECT count(*) AS n FROM memory_turns').get()?.n, 0);
});
