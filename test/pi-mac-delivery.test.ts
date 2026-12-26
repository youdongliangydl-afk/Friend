import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { MacDelivery, deliveryIntent, type MacDeliveryDecisions } from '../src/pi/mac-delivery';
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
