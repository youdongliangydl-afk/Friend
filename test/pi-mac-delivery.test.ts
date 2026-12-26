import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { PersonalBoardService } from '../src/pi/personal-board-service';
import type { LocalReviewStore } from '../src/pi/local-review-store';
import { PersonalDecisionService } from '../src/pi/personal-decision-service';
import { MacDelivery, deliveryIntent, localDeliveryActivity, type MacDeliveryDecisions } from '../src/pi/mac-delivery';
import { PiHost } from '../src/pi/host';
import { Coordinator } from '../src/pi/coordinator';
import type { DesktopActions } from '../src/pi/desktop-actions';
import type { Message, Settings } from '../src/pi/shared';

const binding = { ownerId: 'personal', requestId: 'request-1', matterId: 'matter-1' };
const content = { recipient: 'reader@friend.invalid', subject: '本地验收', body: '报告已准备。\n只有测试数据。' };
const approve = { kind: 'choice', choiceId: 'deliver' } as const;
type Card = Parameters<MacDeliveryDecisions['publish']>[0];

function fixture(db: DatabaseSync, mode = { stamp: 'scope-1' as string | undefined }) {
  const cards = new Map<string, Card>();
  const delivery = new MacDelivery(db, {
    stamp: ref => ref.ownerId === binding.ownerId ? mode.stamp : undefined,
    visible: ref => ref.ownerId === binding.ownerId,
    changed() {},
  });
  delivery.bindRequest(binding);
  delivery.connect({ publish: input => {
    if (!cards.has(input.key)) cards.set(input.key, input);
    return { id: input.key, token: 'panel-token' };
  } }, binding.ownerId);
  const prepare = (extra = content) => delivery.prepare(binding, extra, 'simulate', 'user-entry');
  const review = (draft = prepare()) => delivery.review(binding, { draftId: draft.draftId, version: draft.version });
  const count = () => db.prepare('SELECT count(*) AS n FROM mac_simulated_inbox').get()?.n;
  return { delivery, cards, prepare, review, count, mode };
}

test('explicit local and simulated requests require the literal .invalid address', () => {
  assert.equal(deliveryIntent('请模拟投递至 reader@friend.invalid。', content.recipient), 'simulate');
  assert.equal(deliveryIntent('请做本地草稿给 reader@friend.invalid。', content.recipient), 'draft');
  assert.equal(deliveryIntent('请发邮件给 reader@friend.invalid。', content.recipient), undefined);
  assert.equal(deliveryIntent('请模拟投递至 reader@friend.invalid.example。', content.recipient), undefined);
  assert.equal(deliveryIntent('请模拟投递至 reader@real.example。', 'reader@real.example'), undefined);
  assert.equal(deliveryIntent('请模拟投递至 reader@friend.invalid。', 'other@friend.invalid'), undefined);
  assert.equal(deliveryIntent('不要模拟投递至 reader@friend.invalid。', content.recipient), undefined);
  assert.equal(deliveryIntent('如何模拟投递至 reader@friend.invalid？', content.recipient), undefined);
  assert.equal(deliveryIntent('> 请模拟投递至 reader@friend.invalid\n概括上面的要求', content.recipient), undefined);
  assert.equal(deliveryIntent('为 reader@friend.invalid 保存本地草稿，不要模拟投递。', content.recipient), 'draft');
});

test('looking up an existing draft or receipt does not authorize a new local request', () => {
  for (const input of [
    '请只核对模拟收件箱里 reader@friend.invalid 的收件回执。',
    '请核对最后一次模拟投递给 reader@friend.invalid 的回执。',
    '请确认 reader@friend.invalid 的模拟投递是否成功。',
    '请回读 reader@friend.invalid 的本地草稿，别再模拟投递。',
    'reader@friend.invalid 的模拟投递成功了吗？',
    '帮我查看发给 reader@friend.invalid 的本地草稿。',
    'Please check the mock inbox for reader@friend.invalid.',
  ]) {
    assert.equal(deliveryIntent(input, content.recipient), undefined, input);
    assert.equal(deliveryIntent(input), undefined, input);
  }
  assert.equal(deliveryIntent('请只保存本地草稿给 reader@friend.invalid，主题是「模拟收件箱说明」。', content.recipient), 'draft');
  assert.equal(deliveryIntent('查看模拟收件箱，再给 reader@friend.invalid 保存本地草稿。', content.recipient), 'draft');
  assert.equal(deliveryIntent('请预览并交给模拟收件箱，地址 reader@friend.invalid。', content.recipient), 'simulate');
  assert.equal(deliveryIntent('核对库存后模拟投递至 reader@friend.invalid。', content.recipient), 'simulate');
  assert.equal(deliveryIntent('核对库存后给 reader@friend.invalid 写一份本地草稿。', content.recipient), 'draft');
  assert.equal(deliveryIntent('给 check@friend.invalid 保存本地草稿。', 'check@friend.invalid'), 'draft');
});

test('exact owner, request and content version reach the approved simulated inbox once', () => {
  using db = new DatabaseSync(':memory:');
  const f = fixture(db);
  assert.deepEqual(f.delivery.requestBinding(binding.ownerId, binding.requestId), binding);
  assert.throws(() => f.prepare({ ...content, recipient: 'real@example.com' }), /\.invalid/);
  const draft = f.prepare();
  assert.equal(f.prepare().draftId, draft.draftId);
  assert.throws(() => f.prepare({ ...content, body: '新内容' }), /草稿原有范围已变化/);
  assert.throws(() => f.delivery.review({ ...binding, ownerId: 'other' }, { draftId: draft.draftId, version: draft.version }));
  assert.throws(() => f.delivery.review(binding, { draftId: draft.draftId, version: '0'.repeat(64) }));
  const queued = f.review(draft);
  assert.equal(queued.state, 'review');
  assert.equal(f.count(), 0);
  const [card] = f.cards.values();
  assert.equal(card.matterId, binding.matterId);
  assert.ok(card.detail.includes(content.body));
  assert.equal(f.review(draft).state, 'review');
  assert.equal(f.cards.size, 1);
  assert.equal(card.current(), true);
  assert.equal(card.resolve(approve), undefined);
  assert.equal(f.count(), 1);
  assert.equal(card.current(), false);
  assert.throws(() => card.resolve(approve), /已变化/);
  const receipt = f.delivery.status(binding.ownerId, { draftId: draft.draftId });
  assert.equal(receipt.state, 'sent');
  assert.equal(receipt.receipt?.id, draft.draftId);
  assert.equal(receipt.externalSent, false);
  assert.equal(f.delivery.views(binding.ownerId, binding.matterId)[0].reportId, receipt.reportId);
  assert.throws(() => f.delivery.status('other', { draftId: draft.draftId }), /找不到/);
  assert.equal(f.delivery.views('other', binding.matterId).length, 0);
});

test('changed scope, stop and rejection never deliver already displayed previews', () => {
  using db = new DatabaseSync(':memory:');
  const f = fixture(db);
  f.review();
  const [card] = f.cards.values();
  f.mode.stamp = 'scope-2';
  assert.equal(card.current(), false);
  assert.throws(() => card.resolve(approve), /已变化/);
  f.delivery.stop({ ownerId: binding.ownerId, matterId: binding.matterId });
  const other = { ...binding, requestId: 'another-authenticated-request' };
  const draft = f.delivery.prepare(other, content, 'simulate');
  f.delivery.review(other, { draftId: draft.draftId, version: draft.version });
  [...f.cards.values()].at(-1)!.resolve({ kind: 'reject' });
  assert.equal(f.delivery.status(binding.ownerId, { draftId: draft.draftId }).state, 'cancelled');
  assert.equal(f.count(), 0);
});

test('restart recovers a pending decision and a committed receipt using the original draft', () => {
  const dir = mkdtempSync(join(tmpdir(), 'friend-local-inbox-'));
  try {
    const path = join(dir, 'fixture.sqlite');
    let draftId: string;
    {
      using db = new DatabaseSync(path);
      const f = fixture(db);
      draftId = f.review().draftId;
    }
    {
      using db = new DatabaseSync(path);
      const f = fixture(db);
      assert.equal(f.cards.size, 1);
      assert.equal(f.count(), 0);
      const [card] = f.cards.values();
      card.resolve(approve);
      db.prepare("UPDATE mac_delivery_drafts SET state='sending' WHERE id=?").run(draftId);
    }
    {
      using db = new DatabaseSync(path);
      const f = fixture(db);
      const status = f.delivery.status(binding.ownerId, { draftId });
      assert.equal(status.state, 'sent');
      assert.equal(status.receipt?.id, draftId);
      assert.equal(f.cards.size, 0);
      assert.equal(f.count(), 1);
      const repeated = { ...binding, requestId: 'after-restart' };
      const draft = f.delivery.prepare(repeated, content, 'simulate');
      assert.throws(() => f.delivery.review(repeated, { draftId: draft.draftId, version: draft.version }), /相同内容/);
      assert.equal(f.count(), 1);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a lost result survives restart without gaining a second attempt', () => {
  const dir = mkdtempSync(join(tmpdir(), 'friend-local-inbox-unknown-'));
  try {
    const path = join(dir, 'fixture.sqlite');
    let draftId: string;
    {
      using db = new DatabaseSync(path);
      const f = fixture(db);
      draftId = f.review().draftId;
      db.exec(`CREATE TRIGGER receiver_offline BEFORE INSERT ON mac_simulated_inbox
        BEGIN SELECT RAISE(ABORT,'simulated receive failure'); END`);
      const [card] = f.cards.values();
      assert.equal(card.resolve(approve), 'uncertain');
      assert.equal(card.reconcile(), 'uncertain');
      assert.throws(() => card.resolve(approve), /已变化/);
      assert.equal(f.count(), 0);
    }
    {
      using db = new DatabaseSync(path);
      db.exec('DROP TRIGGER receiver_offline');
      const f = fixture(db);
      assert.equal(f.delivery.status(binding.ownerId, { draftId }).state, 'unknown');
      const repeated = { ...binding, requestId: 'repeat-unknown' };
      const draft = f.delivery.prepare(repeated, content, 'simulate');
      assert.throws(() => f.delivery.review(repeated, { draftId: draft.draftId, version: draft.version }), /相同内容/);
      assert.equal(f.cards.size, 1);
      const [card] = f.cards.values();
      assert.equal(card.initialState, 'uncertain');
      assert.deepEqual(card.choices, []);
      assert.equal(card.reconcile(), 'uncertain');
      assert.throws(() => card.resolve(approve), /已变化/);
      assert.equal(f.count(), 0);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('one terminal draft report, with preview and model progress suppressed only for its own turn', () => {
  using db = new DatabaseSync(':memory:');
  const f = fixture(db);
  const draft = f.delivery.prepare(binding, content, 'draft', 'first');
  const messages: Message[] = [
    { id: 'first', role: 'user', text: '请写本地草稿', at: 1 },
    { id: 'early', role: 'assistant', text: '准备草稿中', at: 2 },
    { id: 'progress', role: 'tool', tool: 'local_delivery_draft', text: content.body, at: 3 },
    { id: 'model-final', role: 'assistant', text: '草稿已生成', at: 4 },
    { id: 'delivery-report', role: 'assistant', text: '独立事项已验收', at: 4,
      personalDelivery: { id: 'delivery-report', delegationId: 'independent-request', at: 4, items: [] } },
    { id: 'other-report', role: 'assistant', text: '独立后台交付', at: 5, backgroundStart: 5 },
    { id: 'second', role: 'user', text: '另一个问题', at: 6 },
    { id: 'normal-reply', role: 'assistant', text: '回答另一个问题', at: 7 },
  ];
  assert.deepEqual(f.delivery.projectConversation(binding.ownerId, messages).map(m => m.id),
    ['first', 'delivery-report', 'other-report', 'second', 'normal-reply', draft.reportId]);
  assert.deepEqual(f.delivery.projectConversation(binding.ownerId, messages).at(-1)?.localDeliveryReport,
    { id: draft.reportId, matterId: binding.matterId });
  assert.deepEqual(f.delivery.projectConversation(binding.ownerId, messages), f.delivery.projectConversation(binding.ownerId, messages));
  assert.throws(() => f.review(draft), /只要求保存本地草稿/);
  assert.equal(f.cards.size, 0);
  assert.equal(f.count(), 0);
});

test('real coordinator tool admission binds a Personal matter and closes the panel card on a scope revision', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'friend-local-inbox-manager-')));
  const settings: Settings = {
    profiles: [{ id: 'fixture', model: 'fixture', baseUrl: '', active: true, locked: false }],
    permission: 'ask', defaultMode: 'steer', webProvider: 'duckduckgo', webConfigured: false,
  };
  const host = new PiHost(root, '', {
    get: () => settings,
    model() { throw Error('should never reach a model'); },
    web: () => ({ provider: 'duckduckgo' }),
  }, () => {});
  const coordinator = new Coordinator(host, { tools: () => [] } as unknown as DesktopActions);
  try {
    const manager = coordinator.manager;
    const ownerId = manager.ensure();
    const current = host.catalog.get(ownerId);
    const matterId = manager.createMatter({ type: 'createMatter', id: ownerId, requestId: 'new-matter',
      title: '演练', goal: '核对收件箱', projects: [], files: [], dispatch: false });
    let requestId: string | undefined;
    let input = '';
    host.send = request => {
      requestId = request.requestId;
      input = request.text;
      return requestId!;
    };
    host.currentRequestId = () => requestId;
    host.currentInput = () => input;
    host.currentUserEntryId = () => 'user-entry';
    const signal = new AbortController().signal;
    const call = (name: string, args: Record<string, unknown>) => host.extension.call!(current, name, args, signal, 0);
    await assert.rejects(call('local_delivery_draft', content), /本人/);
    const work = host.catalog.get(host.create({ title: 'Work' }).id);
    assert.ok(!host.extension.tools?.(work).some(tool => tool.name.startsWith('local_delivery_')));
    await assert.rejects(async () => host.extension.call!(work, 'local_delivery_draft', content, signal, 0));
    const cards = new Map<string, Card>();
    manager.setMacDeliveryDecisions({ publish: card => {
      cards.set(card.key, card);
      return { id: card.key, token: 'one-time-panel-token' };
    } });
    manager.input({ type: 'send', id: ownerId, matterId, requestId: 'receipt-inquiry',
      text: '请只核对模拟收件箱里 ' + content.recipient + ' 的回执。' });
    await assert.rejects(call('local_delivery_draft', content), /本次消息/);
    assert.equal(manager.macDeliveryViews(ownerId, matterId).length, 0);
    assert.equal(cards.size, 0);
    manager.input({ type: 'send', id: ownerId, matterId, requestId: 'first-matter-request',
      text: `请模拟投递到 ${content.recipient}` });
    await assert.rejects(call('local_delivery_draft', { ...content, recipient: 'other@friend.invalid' }), /本次消息/);
    const draft = await call('local_delivery_draft', content) as ReturnType<MacDelivery['prepare']>;
    assert.equal(draft.matterId, matterId);
    await call('local_delivery_review', { draftId: draft.draftId, version: draft.version });
    const [card] = cards.values();
    assert.equal(card.current(), true);
    assert.equal(card.matterId, matterId);
    manager.updateMatter({ type: 'updateMatter', id: ownerId, matterId, patch: { goal: '暂停当前版本' } });
    assert.equal(card.current(), false);
    assert.throws(() => card.resolve(approve));
    assert.equal(host.catalog.db.prepare('SELECT count(*) AS n FROM mac_simulated_inbox').get()?.n, 0);
    assert.equal(manager.macDeliveryViews(ownerId, matterId)[0].state, 'cancelled');
    manager.input({ type: 'send', id: ownerId, matterId, requestId: 'next-matter-request',
      text: `请模拟投递到 ${content.recipient}` });
    const pending = await call('local_delivery_draft', content) as ReturnType<MacDelivery['prepare']>;
    await call('local_delivery_review', { draftId: pending.draftId, version: pending.version });
    const stale = [...cards.values()].at(-1)!;
    assert.equal(stale.current(), true);
    manager.input({ type: 'send', id: ownerId, matterId, requestId: 'read-existing',
      text: '查询 ' + content.recipient + ' 的模拟投递状态。' });
    const status = await call('local_delivery_status', { draftId: pending.draftId }) as ReturnType<MacDelivery['status']>;
    assert.equal(status.state, 'review');
    await assert.rejects(call('local_delivery_draft', content), /本次消息/);
    assert.equal(stale.current(), true);
    const nextOwner = await manager.reset(ownerId);
    assert.notEqual(nextOwner, ownerId);
    assert.equal(stale.current(), false);
    assert.throws(() => stale.resolve(approve));
    assert.equal(host.catalog.db.prepare('SELECT count(*) AS n FROM mac_simulated_inbox').get()?.n, 0);
  } finally {
    coordinator.close();
    await host.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('task preview, scope, draft bytes and terminal readback stay bound to the same request', async () => {
  using db = new DatabaseSync(':memory:');
  const task = { ...binding, taskId: 'writer' };
  const finished: string[] = [];
  let visible = true;
  const delivery = new MacDelivery(db, {
    stamp: () => 'same-stamp', visible: () => visible, changed() {},
    context: () => ({ title: '事项 报告 · 分工 起草', standalone: false }),
    handlingFinished: ref => finished.push(ref.taskId!),
  });
  const panel = new PersonalDecisionService(id => id === task.ownerId);
  delivery.connect(panel, task.ownerId);
  delivery.bindRequest(task);
  const draft = delivery.prepare(task, content, 'simulate', 'user-entry');
  const args = { draftId: draft.draftId, version: draft.version };
  assert.throws(() => delivery.review(binding, args));
  assert.throws(() => delivery.review({ ...task, matterId: 'other' }, args));
  assert.throws(() => delivery.prepare(task, content, 'simulate', 'other-entry'));
  delivery.review(task, args);
  delivery.review(task, args);
  const [card] = panel.pending(task.ownerId);
  assert.equal(panel.count(task.ownerId), 1);
  assert.match(card.detail, /事项 报告 · 分工 起草/);
  assert.ok(card.detail.includes(draft.version.slice(0, 12)));
  assert.equal(localDeliveryActivity(delivery.views(task.ownerId, task.matterId)[0]).local?.taskId, task.taskId);
  await assert.rejects(panel.stopChecking(task.ownerId, card.id, card.token));
  await panel.resolve(task.ownerId, card.id, card.token, { kind: 'reject' });
  await assert.rejects(panel.resolve(task.ownerId, card.id, card.token, approve));
  const [cancelled] = delivery.taskViews(task.ownerId, task.taskId);
  assert.equal(cancelled.reason, 'rejected');
  assert.equal(cancelled.reportId, undefined);
  assert.equal(cancelled.body, content.body);
  assert.match(localDeliveryActivity(cancelled).label, /已拒绝/);
  assert.deepEqual(finished, [task.taskId]);
  assert.equal(panel.count(task.ownerId), 0);
  visible = false;
  assert.throws(() => delivery.review(task, args));
  assert.throws(() => delivery.status(task.ownerId, { draftId: draft.draftId }));
  assert.deepEqual(delivery.views(task.ownerId, task.matterId), []);
  assert.deepEqual(delivery.taskViews(task.ownerId, task.taskId), []);
  visible = true;
  const second = { ...task, requestId: 'new-request' };
  const next = delivery.prepare(second, content, 'simulate');
  delivery.review(second, { draftId: next.draftId, version: next.version });
  const [preview] = panel.pending(task.ownerId);
  db.prepare('UPDATE mac_delivery_drafts SET content=? WHERE id=?')
    .run(JSON.stringify({ ...content, body: '审核后被换掉' }), next.draftId);
  await assert.rejects(panel.resolve(task.ownerId, preview.id, preview.token, approve));
  assert.equal(panel.count(task.ownerId), 0);
  assert.equal(db.prepare('SELECT count(*) AS n FROM mac_simulated_inbox').get()?.n, 0);
});

test('restart before review preserves only the draft, never invents approval or repeats a finished-task report', () => {
  using db = new DatabaseSync(':memory:');
  const hooks = {
    stamp: () => 'scope', visible: () => true, changed() {},
    context: () => ({ title: '已完成分工', standalone: true }),
  };
  const task = { ...binding, taskId: 'finished-task' };
  const original = new MacDelivery(db, hooks);
  original.bindRequest(task);
  const draft = original.prepare(task, content, 'simulate', 'user-entry');
  const saved = original.prepare({ ...task, requestId: 'save-only' }, content, 'draft', 'other-entry');
  const panel = new PersonalDecisionService(() => true);
  for (let restart = 0; restart < 2; restart++) {
    const reopened = new MacDelivery(db, hooks);
    reopened.connect(panel, task.ownerId);
    assert.deepEqual(reopened.requestBinding(task.ownerId, task.requestId), task);
    const interrupted = reopened.status(task.ownerId, { draftId: draft.draftId });
    assert.equal(interrupted.reason, 'interrupted');
    assert.equal(interrupted.body, content.body);
    assert.equal(reopened.review(task, { draftId: draft.draftId, version: draft.version }).state, 'cancelled');
    assert.equal(panel.count(task.ownerId), 0);
    assert.equal(db.prepare('SELECT count(*) AS n FROM mac_simulated_inbox').get()?.n, 0);
    const reports = reopened.projectConversation(task.ownerId, []);
    assert.equal(reports.length, 2);
    assert.match(reports.find(m => m.id === interrupted.reportId)!.text, /审核前中断/);
    assert.match(reports.find(m => m.id === saved.reportId)!.text, /已保存本地草稿/);
  }
});

test('missing receipt after confirmed delivery reopens only a check, closing preserves unknown and prevents reuse', async () => {
  using db = new DatabaseSync(':memory:');
  const f = fixture(db);
  const { ownerId } = binding;
  const draft = f.review();
  const [approval] = f.cards.values();
  approval.resolve(approve);
  const receipt = f.delivery.status(ownerId, { draftId: draft.draftId });
  assert.ok(receipt.receipt);
  db.prepare('UPDATE mac_simulated_inbox SET content=? WHERE id=?').run('mismatched', draft.draftId);
  const panel = new PersonalDecisionService(id => id === ownerId);
  const reopened = fixture(db);
  reopened.delivery.connect(panel, ownerId);
  const [check] = panel.pending(ownerId);
  assert.equal(check.state, 'uncertain');
  assert.equal(check.canStopChecking, true);
  assert.deepEqual(check.choices, []);
  assert.equal(reopened.delivery.projectConversation(ownerId, []).length, 0);
  await assert.rejects(panel.resolve(ownerId, check.id, check.token, approve));
  await assert.rejects(panel.stopChecking(ownerId, check.id, 'stale-token'));
  assert.equal((await panel.check(ownerId, check.id, check.token)).status, 'uncertain');
  const stop = panel.stopChecking(ownerId, check.id, check.token);
  await assert.rejects(panel.stopChecking(ownerId, check.id, check.token));
  assert.equal((await stop).status, 'resolved');
  assert.equal(panel.count(ownerId), 0);
  const after = fixture(db);
  assert.equal(after.cards.size, 0);
  const closed = after.delivery.status(ownerId, { draftId: draft.draftId });
  assert.equal(closed.state, 'unknown');
  assert.equal(closed.reason, 'unchecked');
  assert.equal(closed.receipt, undefined);
  assert.equal(closed.reportId, receipt.reportId);
  const [report] = after.delivery.projectConversation(ownerId, []);
  assert.match(report.text, /结果仍不明/);
  assert.doesNotMatch(report.text, /已收到|未投递/);
  const other = { ...binding, requestId: 'duplicate-unknown' };
  const second = after.delivery.prepare(other, content, 'simulate');
  assert.throws(() => after.delivery.review(other, { draftId: second.draftId, version: second.version }), /相同内容/);
  assert.equal(after.delivery.status(ownerId, { draftId: second.draftId }).reason, 'duplicate');
  assert.equal(after.count(), 1);
  assert.equal(db.prepare('SELECT content FROM mac_simulated_inbox').get()?.content, 'mismatched');
  db.prepare('UPDATE mac_simulated_inbox SET content=? WHERE id=?').run(JSON.stringify(content), draft.draftId);
  const later = fixture(db);
  assert.equal(later.cards.size, 0);
  assert.equal(later.delivery.status(ownerId, { draftId: draft.draftId }).reason, 'unchecked');
});

test('a sent row without an original receipt time stays unverified after migration without creating a stale decision', () => {
  using db = new DatabaseSync(':memory:');
  const { ownerId, matterId } = binding;
  const original = fixture(db);
  const { draftId } = original.review();
  const [approval] = original.cards.values();
  approval.resolve(approve);
  const report = original.delivery.status(ownerId, { draftId });
  assert.ok(report.receipt);
  db.exec('ALTER TABLE mac_delivery_drafts DROP COLUMN receiptAt');
  db.prepare('UPDATE mac_simulated_inbox SET received=received+100 WHERE id=?').run(draftId);
  const before = db.prepare('SELECT * FROM mac_simulated_inbox').get();
  for (let restart = 0; restart < 2; restart++) {
    const reopened = fixture(db);
    reopened.delivery.refreshReceipts(ownerId);
    const view = reopened.delivery.status(ownerId, { draftId });
    assert.equal(view.state, 'unknown');
    assert.equal(view.reason, 'unchecked');
    assert.equal(view.receipt, undefined);
    assert.equal(view.reportId, report.reportId);
    const activity = localDeliveryActivity(reopened.delivery.views(ownerId, matterId)[0]);
    assert.equal(activity.state, 'unchecked');
    assert.match(activity.local!.note, /收件时间/);
    const history = reopened.delivery.projectConversation(ownerId, []);
    assert.deepEqual(history.map(m => m.id), [report.reportId]);
    assert.match(history[0].text, /无法核实/);
    assert.doesNotMatch(history[0].text, /已收到|未投递/);
    assert.equal(reopened.cards.size, 0);
    assert.equal(db.prepare('SELECT receiptAt FROM mac_delivery_drafts WHERE id=?').get(draftId)?.receiptAt, null);
    assert.deepEqual(db.prepare('SELECT * FROM mac_simulated_inbox').get(), before);
    assert.equal(reopened.count(), 1);
  }
  const after = fixture(db);
  const retry = { ...binding, requestId: 'retry-after-migration' };
  const next = after.delivery.prepare(retry, content, 'simulate');
  assert.throws(() => after.delivery.review(retry, { draftId: next.draftId, version: next.version }), /相同内容/);
  assert.equal(after.cards.size, 0);
  assert.equal(after.count(), 1);
});

test('late exact task receipt is read once on restart and only wakes its own review', () => {
  using db = new DatabaseSync(':memory:');
  const task = { ...binding, taskId: 'writer' };
  const finished: string[] = [];
  const hooks = {
    stamp: () => 'scope', visible: () => true, changed() {},
    handlingFinished: (ref: { taskId?: string }) => finished.push(ref.taskId!),
  };
  const delivery = new MacDelivery(db, hooks);
  const panel = new PersonalDecisionService(() => true);
  delivery.connect(panel, task.ownerId);
  const draft = delivery.prepare(task, content, 'simulate');
  delivery.review(task, { draftId: draft.draftId, version: draft.version });
  db.exec("UPDATE mac_delivery_drafts SET state='sending'");
  db.prepare('INSERT INTO mac_simulated_inbox VALUES(?,?,?,?,?)')
    .run(draft.draftId, task.ownerId, draft.version, JSON.stringify(content), 127);
  for (let restart = 0; restart < 2; restart++) {
    const reopened = new MacDelivery(db, hooks);
    const next = new PersonalDecisionService(() => true);
    reopened.connect(next, task.ownerId);
    assert.equal(next.count(task.ownerId), 0);
    const [verified] = reopened.taskViews(task.ownerId, task.taskId);
    assert.equal(verified.receipt?.received, 127);
    assert.equal(verified.state, 'sent');
    assert.equal(verified.reportId, undefined);
    assert.equal(db.prepare('SELECT count(*) AS n FROM mac_simulated_inbox').get()?.n, 1);
  }
  assert.deepEqual(finished, [task.taskId]);
});

test('pending drafts outlive the history preview limit and explicit stop never reopens an uncertain send', () => {
  using db = new DatabaseSync(':memory:');
  const f = fixture(db);
  const { ownerId, matterId } = binding;
  const draft = f.review();
  db.prepare('UPDATE mac_delivery_drafts SET updated=0 WHERE id=?').run(draft.draftId);
  for (let i = 0; i < 31; i++) {
    f.delivery.prepare({ ...binding, requestId: 'saved-' + i }, { ...content, subject: '草稿' + i }, 'draft');
  }
  const views = f.delivery.views(ownerId, matterId);
  assert.equal(views.length, 31);
  assert.equal(views.at(-1)?.state, 'review');
  const [card] = f.cards.values();
  db.exec(`CREATE TRIGGER reject_delivery BEFORE INSERT ON mac_simulated_inbox
    BEGIN SELECT RAISE(ABORT,'unavailable'); END`);
  assert.equal(card.resolve(approve), 'uncertain');
  f.delivery.stop({ ownerId, matterId });
  assert.equal(card.current(), false);
  const restored = fixture(db);
  assert.equal(restored.cards.size, 0);
  const outcome = restored.delivery.status(ownerId, { draftId: draft.draftId });
  assert.equal(outcome.reason, 'unchecked');
  assert.equal(outcome.state, 'unknown');
  assert.equal(restored.count(), 0);
});

test('live receipt loss is discovered from the count alone and repeated subscription reads stay read-only', async () => {
  using db = new DatabaseSync(':memory:');
  const { ownerId, matterId } = binding;
  let visible = true;
  let notifications = 0;
  let observing = false;
  let finished = 0;
  const delivery = new MacDelivery(db, {
    stamp: () => 'scope', visible: () => visible, changed() {}, handlingFinished: () => { finished++; },
  });
  const panel = new PersonalDecisionService(id => id === ownerId, () => {
    if (!observing) return;
    assert.ok(++notifications < 8, 'a subscription read must not publish another card');
    assert.equal(board.handle({ op: 'decisionCount', ownerId }).count, 1);
    assert.equal(delivery.views(ownerId, matterId)[0].state, 'unknown');
  });
  const board: PersonalBoardService = new PersonalBoardService({} as LocalReviewStore, {
    snapshot: () => assert.fail('decision refresh must not build the board'),
    messages: () => assert.fail('decision refresh must not read a conversation'),
    enabled: () => true, refreshReceipts: owner => delivery.refreshReceipts(owner),
  }, panel);
  const count = () => board.handle({ op: 'decisionCount', ownerId }).count;
  const cards = () => board.handle({ op: 'decisions', ownerId }).decisions;
  delivery.connect(panel, ownerId);
  delivery.bindRequest(binding);
  const draft = delivery.prepare(binding, content, 'simulate', 'origin');
  const { draftId, version } = draft;
  delivery.review(binding, { draftId, version });
  const [approval] = cards();
  await panel.resolve(ownerId, approval.id, approval.token, approve);
  assert.equal(count(), 0);
  const read = () => delivery.status(ownerId, { draftId });
  const original = read();
  assert.ok(original.receipt);
  const stored = () => db.prepare('SELECT * FROM mac_delivery_drafts WHERE id=?').get(draftId);
  const before = stored();
  db.prepare('DELETE FROM mac_simulated_inbox WHERE id=?').run(draftId);
  db.exec('PRAGMA query_only=ON');
  observing = true;
  assert.equal(count(), 1);
  const [check] = cards();
  assert.equal(check.state, 'uncertain');
  assert.equal(check.canStopChecking, true);
  assert.deepEqual(check.choices, []);
  assert.notEqual(check.token, approval.token);
  assert.equal(read().state, 'unknown');
  assert.equal(delivery.projectConversation(ownerId, []).length, 0);
  for (let i = 0; i < 4; i++) {
    assert.equal(count(), 1);
    assert.equal(cards()[0].token, check.token);
  }
  assert.equal(notifications, 1);
  observing = false;
  await assert.rejects(panel.resolve(ownerId, check.id, check.token, approve));
  await assert.rejects(panel.check(ownerId, approval.id, approval.token));
  assert.equal((await panel.check(ownerId, check.id, check.token)).status, 'uncertain');
  assert.equal(db.prepare('SELECT count(*) AS n FROM mac_simulated_inbox').get()?.n, 0);
  assert.deepEqual(stored(), before);

  db.exec('PRAGMA query_only=OFF');
  db.prepare('INSERT INTO mac_simulated_inbox VALUES(?,?,?,?,?)')
    .run(draftId, ownerId, version, JSON.stringify(content), original.receipt.received + 1);
  db.exec('PRAGMA query_only=ON');
  assert.equal((await panel.check(ownerId, check.id, check.token)).status, 'uncertain');
  assert.equal(cards()[0].token, check.token);
  db.exec('PRAGMA query_only=OFF');
  db.prepare('UPDATE mac_simulated_inbox SET received=? WHERE id=?').run(original.receipt.received, draftId);
  db.exec('PRAGMA query_only=ON');
  assert.equal(count(), 1);
  assert.equal(read().state, 'unknown', 'refresh cannot confirm for the user');
  assert.equal((await panel.check(ownerId, check.id, check.token)).status, 'resolved');
  assert.equal(count(), 0);
  assert.deepEqual(read(), original);
  assert.deepEqual(stored(), before);
  assert.deepEqual(delivery.projectConversation(ownerId, []).map(m => m.id), [original.reportId]);
  assert.equal(finished, 1, 'verifying an old receipt must not wake the task a second time');

  db.exec('PRAGMA query_only=OFF');
  db.prepare('UPDATE mac_simulated_inbox SET received=received+1 WHERE id=?').run(draftId);
  db.exec('PRAGMA query_only=ON');
  assert.equal(read().state, 'unknown', 'a timestamp-only replacement also requires a check');
  const [next] = cards();
  assert.notEqual(next.token, check.token);
  await assert.rejects(panel.stopChecking(ownerId, check.id, check.token));
  visible = false;
  assert.equal(count(), 0);
  assert.deepEqual(cards(), []);
  assert.deepEqual(delivery.views(ownerId, matterId), []);
  assert.throws(read);
  await assert.rejects(panel.check(ownerId, next.id, next.token));
  await assert.rejects(panel.stopChecking(ownerId, next.id, next.token));
  assert.deepEqual(stored(), before);
});

test('refresh never replays or settles an already uncertain approval, even after a late matching receipt', async () => {
  using db = new DatabaseSync(':memory:');
  const { ownerId } = binding;
  const delivery = new MacDelivery(db, { stamp: () => 'scope', visible: () => true, changed() {} });
  const panel = new PersonalDecisionService(id => id === ownerId);
  delivery.connect(panel, ownerId);
  const { draftId, version } = delivery.prepare(binding, content, 'simulate');
  delivery.review(binding, { draftId, version });
  db.exec(`CREATE TRIGGER offline BEFORE INSERT ON mac_simulated_inbox BEGIN SELECT RAISE(ABORT,'offline'); END`);
  const [ticket] = panel.pending(ownerId);
  assert.equal((await panel.resolve(ownerId, ticket.id, ticket.token, approve)).status, 'uncertain');
  db.exec('DROP TRIGGER offline');
  db.prepare('INSERT INTO mac_simulated_inbox VALUES(?,?,?,?,?)')
    .run(draftId, ownerId, version, JSON.stringify(content), 452);
  db.exec('PRAGMA query_only=ON');
  for (let i = 0; i < 3; i++) delivery.refreshReceipts(ownerId);
  assert.equal(delivery.status(ownerId, { draftId }).state, 'unknown');
  assert.equal(panel.count(ownerId), 1);
  assert.equal(panel.pending(ownerId)[0].token, ticket.token);
  assert.equal(db.prepare('SELECT state FROM mac_delivery_drafts').get()?.state, 'unknown');
  db.exec('PRAGMA query_only=OFF');
  assert.equal((await panel.check(ownerId, ticket.id, ticket.token)).status, 'resolved');
  assert.equal(delivery.status(ownerId, { draftId }).receipt?.received, 452);
  assert.equal(db.prepare('SELECT count(*) AS n FROM mac_simulated_inbox').get()?.n, 1);
});
