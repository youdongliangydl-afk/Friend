import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { CompanionOutgoing } from '../src/pi/companion-outgoing';
import { outgoingSendIntent } from '../src/pi/companion-outgoing-dialogue';
import { companionSourceBinding } from '../src/pi/companion-sources';
import type { CompanionOutgoingDraft } from '../src/pi/companion-outgoing-contract';
import type { OutgoingResult, OutgoingTransport } from '../src/pi/companion-outgoing-transport';

const owner = 'mock-personal';
const first = 'oc_visitor1';
const second = 'oc_visitor2';
const actor = { identity: 'mock-identity', sender: 'ou_fixture', label: '许宁' };
const mailScope = '许宁/已发送';
const anchor = 'invitation:synthetic';
const spoken = '请用飞书给林晓说：今天我会晚十分钟。';
const mail = '帮我给 guest@example.invalid 发邮件，主题：迟到通知，正文：今天我会晚十分钟。';

function fixture(t: TestContext) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const writes: CompanionOutgoingDraft[] = [];
  const state = { active: true, automatic: true, ambiguous: false, current: true, outcome: 'accepted' as OutgoingResult['status'],
    beforeActor: undefined as (() => void) | undefined, unavailable: false };
  const transport: OutgoingTransport = {
    async actor(_, context) { state.beforeActor?.(); context.checkActor(actor); return actor; },
    async recipient(to, context) {
      context.check();
      if (state.unavailable && to === second) throw Error('模拟读取失败');
      return { to, peer: 'ou_' + to, label: to === first || state.ambiguous ? '林晓' : '小叶' };
    },
    async send(draft, sender, _, context) {
      context.checkActor(sender); writes.push(draft);
      return { status: state.outcome, ...(state.outcome === 'accepted' && { providerId: 'mock-accepted' }) };
    },
    async verify(_, context) { context.check(); return 'missing'; },
  };
  const options = {
    automatic: (who: string) => who === owner && state.automatic,
    grant(who: string, kind: 'lark' | 'mail') {
      if (who !== owner || !state.active) return;
      const scope = kind === 'mail' ? mailScope : `${first}\n${second}`;
      return { scope, revision: 1, binding: companionSourceBinding(who, kind, scope, actor.identity) };
    },
    sources: () => new Map<string, number>(), linkedCurrent: (_: string, id: string) => id === anchor,
    transports: { mail: transport, lark: transport },
  };
  let service = new CompanionOutgoing(db, options);
  const current = () => state.current;
  return { state, writes, current, get service() { return service; },
    send: (turn: string, text = spoken) => service.deliverDirect(owner, turn, text, current),
    reopen: () => { service = new CompanionOutgoing(db, options); } };
}

test('036 a literal ordinary send needs no review and its receipt survives a replay and restart', async t => {
  const f = fixture(t);
  assert.match((await f.send('speech-1'))!, /林晓.*飞书已接收/);
  f.reopen();
  assert.match((await f.send('speech-1'))!, /林晓.*飞书已接收/);
  assert.deepEqual(f.writes, [{ kind: 'lark', to: first, body: '今天我会晚十分钟。' }]);
  const view = f.service.view(owner);
  assert.equal(view.preview, undefined);
  assert.deepEqual(view.receipts[0].submission?.draft, f.writes[0]);
  assert.equal(view.receipts[0].submission?.recipient, '林晓');
});

test('036 ambiguous, partially resolved, draft-only and strict-mode turns do not send', async t => {
  const f = fixture(t);
  f.state.ambiguous = true;
  assert.match((await f.send('ambiguous'))!, /收件人待核对，未发送/);
  f.state.ambiguous = false;
  f.state.unavailable = true;
  assert.match((await f.send('incomplete'))!, /未发送/);
  f.state.unavailable = false;
  assert.equal(await f.send('draft', '请用飞书给林晓说：周二见，先给我看草稿。'), '未发送。');
  assert.equal(await f.send('no', '不要用飞书给林晓说：周二见。'), '未发送。');
  f.state.automatic = false;
  assert.equal(await f.send('strict'), undefined);
  assert.equal(outgoingSendIntent('核对发送内容'), false);
  assert.equal(outgoingSendIntent('把这封邮件发出去'), true);
  assert.equal(f.writes.length, 0);
});

test('036 compound direct turns with drafts, revocation, changed recipients or uncertain account are consumed without dispatch', async t => {
  const f = fixture(t);
  const rest = [
    '，只拟不发。', '，暂时别发。', '，取消发送。', '，发之前给我看。', ' 等我确认再发。',
    '。改发给小叶。', ' 发件账号还没确定。', '，换成用邮件发。', '。然后把正文给我检查。',
    '别急着发。', '到明天再发。', '我说好再发送。', '只是草稿。',
  ];
  for (const [index, suffix] of rest.entries()) {
    const id = `lark-${index}`;
    assert.equal(await f.send(id, `请用飞书给林晓说：今天晚十分钟${suffix}`), '未发送。', suffix);
    assert.equal(f.service.hasDirectReceipt(owner, id), false);
  }
  for (const [index, suffix] of rest.entries()) {
    const id = `mail-${index}`;
    assert.equal(await f.send(id, `${mail.slice(0, -1)}${suffix}`), '未发送。', suffix);
    assert.equal(f.service.hasDirectReceipt(owner, id), false);
  }
  assert.equal(await f.send('ambiguous-route', '请用飞书给林晓和小叶说：周六见。'), '未发送。');
  assert.equal(f.service.view(owner).receipts.length, 0);
  assert.equal(f.writes.length, 0);
  assert.match((await f.send('quoted-payload', '请用飞书给林晓说：“周六 13:30 见，晚了十分钟。”'))!, /飞书已接收/);
  assert.match((await f.send('normal-punctuation', '请用飞书给林晓说：周六展览开始了，东馆南门见！'))!, /飞书已接收/);
  assert.deepEqual(f.writes, [
    { kind: 'lark', to: first, body: '周六 13:30 见，晚了十分钟。' },
    { kind: 'lark', to: first, body: '周六展览开始了，东馆南门见！' },
  ]);
});

test('036 native grant and current-turn changes prevent dispatch; unknown blocks new sends', async t => {
  const f = fixture(t);
  f.state.active = false;
  assert.match((await f.send('no-grant', mail))!, /应用与服务/);
  f.state.active = true;
  let calls = 0;
  f.state.beforeActor = () => { if (++calls === 2) f.state.active = false; };
  assert.match((await f.send('changed', mail))!, /发送身份已变化/);
  assert.equal(f.writes.length, 0);
  f.state.active = true;
  f.state.beforeActor = undefined;
  f.state.outcome = 'unknown';
  assert.match((await f.send('uncertain', mail))!, /发给guest@example.invalid.*待核实/);
  assert.match((await f.send('another', mail))!, /前一次.*核实/);
  assert.equal(f.writes.length, 1);
  const [receipt] = f.service.view(owner).receipts;
  assert.equal(receipt.status, 'unknown');
  await f.service.command(owner, { op: 'outgoingVerify', id: receipt.id });
  assert.equal(f.service.view(owner).receipts[0].verification, 'missing');
  assert.equal(f.writes.length, 1);
});

test('036 prepared invitation resolves an exact name and preserves the exclusion and one-time receipt', async t => {
  const f = fixture(t);
  const body = '周六 13:30 东馆南门碰面。';
  const rules = { addressee: '林晓', noEntryCode: true as const, requiresVerifiedRecipient: true as const };
  f.service.prepareLinkedDraft(owner, anchor, { kind: 'lark', to: '', body: `${body} 入场码 AB1234` }, rules);
  assert.match((await f.service.deliverPrepared(owner, f.current, anchor))!, /入场码/);
  assert.equal(f.writes.length, 0);
  f.service.prepareLinkedDraft(owner, anchor, { kind: 'lark', to: '', body }, rules);
  assert.match((await f.service.deliverPrepared(owner, f.current, anchor))!, /飞书已接收/);
  assert.match((await f.service.deliverPrepared(owner, f.current, anchor))!, /飞书已接收/);
  assert.deepEqual(f.writes, [{ kind: 'lark', to: first, body }]);
  assert.equal(f.service.view(owner).preview, undefined);
});

test('036 awaiting user input revokes a prepared automatic operation before transport writes', async t => {
  const f = fixture(t);
  f.state.beforeActor = () => { f.state.current = false; };
  await assert.rejects(f.send('superseded', mail), /失效/);
  assert.equal(f.writes.length, 0);
  assert.equal(f.service.view(owner).preview, undefined);
});

test('036 only a definite refusal offers direct retry and the exact original sends once', async t => {
  const f = fixture(t);
  f.state.outcome = 'rejected';
  assert.match((await f.send('send-denied'))!, /未发送/);
  const [denied] = f.service.view(owner).receipts;
  assert.equal(denied.canRetry, true);
  f.state.active = false;
  assert.equal(f.service.view(owner).receipts[0].canRetry, undefined);
  await assert.rejects(f.service.command(owner, { op: 'outgoingRetry', id: denied.id }), /失效/);
  f.state.active = true;
  f.state.outcome = 'accepted';
  await f.service.command(owner, { op: 'outgoingRetry', id: denied.id });
  f.reopen();
  await f.service.command(owner, { op: 'outgoingRetry', id: denied.id });
  assert.deepEqual(f.writes, Array.from({ length: 2 }, () => ({ kind: 'lark', to: first, body: '今天我会晚十分钟。' })));
  assert.equal(f.service.view(owner).receipts.find(item => item.id === denied.id)?.canRetry, undefined);
});
