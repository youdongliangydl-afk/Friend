import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { CompanionOutgoing, type CompanionOutgoingOptions } from '../src/pi/companion-outgoing';
import { dialogueDrafts } from '../src/pi/companion-outgoing-cards';
import type { CompanionOutgoingDraft } from '../src/pi/companion-outgoing-contract';
import type { OutgoingTransport } from '../src/pi/companion-outgoing-transport';
import { companionSourceBinding } from '../src/pi/companion-sources';
import { voiceDeliveryIntent } from '../src/pi/mac-delivery';
import type { Message } from '../src/pi/shared';

const owner = 'voice-mock';
const nextId = () => 'voice-' + randomUUID();
const actor = { identity: 'local-test', sender: 'sender@example.invalid', label: '合成账号' };
const mail = { op: 'direct', channel: 'mail', recipient: 'zhou@example.invalid', subject: '改期', body: '改到周二。' };
const text = '「改到周二。」这几个字立刻寄往 zhou@example.invalid，题目用改期。';
const lark = { op: 'direct', channel: 'lark', recipient: '林晓', body: '东门碰面。' };
const chat = '东门碰面。让林晓马上在飞书收到这句话。';

function setup(t: TestContext) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(`CREATE TABLE pi_input_handoffs(sid,request_id,entry_id,phase,revision,action);
    CREATE TABLE commands(sid,id,state);`);
  const messages: Message[] = [];
  const writes: CompanionOutgoingDraft[] = [];
  const state = { automatic: true, authorized: true, active: true, duplicate: false, missing: false,
    unknown: false, checks: 0, reads: 0, changedPeer: false, revoke: false, stopAfterWrite: false };
  let release: (() => void) | undefined;
  let gate: Promise<void> | undefined;
  const transport: OutgoingTransport = {
    async actor(_, context) {
      if (++state.checks === 2 && state.revoke) state.authorized = false;
      context.checkActor(actor);
      return actor;
    },
    async recipient(to, context) {
      await gate;
      context.checkActor(actor);
      if (state.missing && to === 'oc_two2') return;
      return { to, label: state.duplicate || to === 'oc_one1' ? '林晓' : '小张',
        peer: state.changedPeer && state.checks > 1 ? 'different' : 'peer-' + to };
    },
    async send(draft, sender, _id, context) {
      context.checkActor(sender);
      writes.push(draft);
      if (state.stopAfterWrite) state.active = false;
      return state.unknown ? { status: 'unknown' } : { status: 'accepted', providerId: 'synthetic' };
    },
    async verify() { ++state.reads; return 'missing'; },
  };
  const options: CompanionOutgoingOptions = {
    automatic: id => id === owner && state.automatic,
    grant(id, kind) {
      if (id !== owner || !state.authorized) return;
      const scope = kind === 'mail' ? '合成账号/已发送' : 'oc_one1\noc_two2';
      return { scope, binding: companionSourceBinding(owner, kind, scope, actor.identity), revision: 1 };
    },
    messages: () => messages,
    sources: () => new Map(messages.filter(item => item.role === 'assistant').map(item => [item.id, item.at])),
    transports: { lark: transport, mail: transport },
  };
  let service = new CompanionOutgoing(db, options);
  const current = () => state.active;
  const run = (args: Record<string, unknown> | undefined, raw: string, request = nextId()) =>
    service.voiceTurn(owner, request, raw, current, args, messages);
  function append(request: string, raw: string, response: string) {
    const id = randomUUID();
    db.prepare("INSERT INTO pi_input_handoffs VALUES(?,?,?,'received',1,'send')").run(owner, request, id);
    db.prepare("INSERT INTO commands VALUES(?,?,'consumed')").run(owner, request);
    messages.push({ id, at: Date.now(), role: 'user', text: '【语音转写】' + raw, voiceInput: true },
      { id: randomUUID(), at: Date.now(), role: 'assistant', finalAnswer: true, text: response });
  }
  const active = () => dialogueDrafts(messages, service.view(owner)).active;
  const draft = async (args: Record<string, unknown>, raw: string, response: string) => {
    const request = nextId();
    assert.equal(await run(args, raw, request), undefined);
    append(request, raw, response);
    return active()!;
  };
  return { state, messages, writes, run, draft, active, append, db, current, get service() { return service; },
    reopen() { service = new CompanionOutgoing(db, options); },
    hold() { gate = new Promise<void>(resolve => { release = resolve; }); return () => release!(); } };
}

test('037 direct takes only the structured operation, literal envelope and verified recipient; status never retries', async t => {
  const f = setup(t);
  const request = nextId();
  assert.match((await f.run(mail, text, request))!, /邮件已提交/);
  f.reopen();
  assert.match((await f.run(mail, text, request))!, /邮件已提交/);
  f.state.unknown = true;
  assert.match((await f.run(lark, chat))!, /待核实/);
  assert.match((await f.run({ op: 'status', channel: 'lark' }, '给我翻翻投递记录'))!, /待核实/);
  assert.match((await f.run(lark, chat))!, /核实/);
  assert.equal(f.state.reads, 0);
  assert.deepEqual(f.writes, [
    { kind: 'mail', to: mail.recipient, subject: mail.subject, body: mail.body },
    { kind: 'lark', to: 'oc_one1', body: lark.body },
  ]);
});

test('037 malformed, hallucinated, partial and ambiguous envelopes cannot reach transport', async t => {
  const f = setup(t);
  const keyboard = '请用飞书给林晓说：东门碰面。';
  for (const args of [undefined, {}, { op: 'approve' }, { ...mail, recipient: 'hou@example.invalid' },
    { ...mail, subject: '改明天' }, { ...mail, from: 'other@example.invalid' }, { ...mail, body: '改到周三' },
    { ...mail, changeRecipient: true }, { ...mail, channel: 'lark' }, { ...mail, grant: true }]) {
    assert.equal(await f.run(args, args ? text : keyboard), '未发送。');
  }
  assert.equal(await f.run(mail, text + ' second@example.invalid'), '未发送。');
  await assert.rejects(f.run(mail, text, 'keyboard'), /失效/);
  f.state.duplicate = true;
  assert.match((await f.run(lark, chat))!, /未发送/);
  f.state.duplicate = false;
  f.state.missing = true;
  assert.match((await f.run(lark, chat))!, /未发送/);
  assert.equal(f.state.checks, 0);
  assert.deepEqual(f.writes, []);
});

test('037 cancellation during recipient lookup, supersession, changed identity and grant all stop delivery', async t => {
  for (const mode of ['cancel', 'supersede', 'identity', 'revoke']) {
    const f = setup(t);
    const resume = f.hold();
    const delivery = f.run(lark, chat);
    if (mode === 'cancel') f.service.cancelReview(owner);
    if (mode === 'supersede') f.state.active = false;
    if (mode === 'identity') f.state.changedPeer = true;
    if (mode === 'revoke') f.state.revoke = true;
    resume();
    await delivery;
    assert.deepEqual(f.writes, [], mode);
  }
});

test('037 every draft is attached to a consumed request, never inferred from a speech transcript or reply address', async t => {
  const f = setup(t);
  const raw = '就用你熟悉的语气，给林晓看看，稍后我自己定。';
  const request = nextId();
  const args = { op: 'draft', channel: 'lark', recipient: '林晓', noEntryCode: true };
  await f.run(args, raw, request);
  f.append(nextId(), '给小张起草飞书消息，别发。', '飞书消息草稿\n正文：不能选中此条');
  assert.equal(f.active(), undefined);
  f.append(request, raw, '邮件草稿\n收件人：oc_two2\n正文：东门碰面。');
  assert.equal(f.active()?.addressee, '林晓');
  assert.deepEqual(f.active()?.draft, { kind: 'lark', to: '', body: '东门碰面。' });
  f.reopen();
  assert.match((await f.service.deliverPrepared(owner, f.current))!, /飞书已接收/);
  assert.deepEqual(f.writes, [{ kind: 'lark', to: 'oc_one1', body: '东门碰面。' }]);
  const correction = await f.draft({ op: 'revise' }, '再往后拨一刻钟吧', '消息草稿\n正文：东门 16:15 碰面。');
  assert.equal(correction.saved?.correctionOf, f.messages[3].id);
  assert.equal(correction.draft.body, '更正：东门 16:15 碰面。');
  assert.equal(f.writes.length, 1);
});

test('037 an unsent revision retires old approval, obeys structured channel and privacy, and survives restart', async t => {
  const f = setup(t);
  const card = await f.draft({ op: 'draft', channel: 'mail', recipient: mail.recipient }, text, '邮件草稿\n主题：改期\n正文：改到周二。');
  await f.service.review(owner, f.messages, f.current);
  const preview = f.service.view(owner).preview!;
  const revised = await f.draft({ op: 'revise', channel: 'lark', changeRecipient: true, recipient: '林晓', noEntryCode: true },
    '这回让林晓看就好，票上的数字留着', '消息草稿\n收件人：oc_two2\n正文：入场码 8027。');
  assert.equal(revised.id, card.id);
  assert.equal(revised.draft.to, '');
  assert.equal(revised.addressee, '林晓');
  assert.equal(revised.saved?.privacy?.blocked, true);
  await assert.rejects(f.service.command(owner, { op: 'outgoingConfirm', id: preview.id }), /失效/);
  f.reopen();
  assert.equal(f.active()?.id, card.id);
  assert.match((await f.service.deliverPrepared(owner, f.current))!, /入场码/);
  assert.deepEqual(f.writes, []);
});

test('037 strict permissions and explicit draft calls never turn an imperative-sounding transcript into a send', async t => {
  const f = setup(t);
  f.state.automatic = false;
  const card = await f.draft(mail, text, '邮件草稿\n主题：改期\n正文：改到周二。');
  assert.equal(card.draft.to, mail.recipient);
  assert.equal(await f.service.deliverPrepared(owner, f.current), undefined);
  f.state.automatic = true;
  await f.draft({ op: 'draft', channel: 'lark', recipient: '林晓' }, '请用飞书给林晓说：东门碰面。', '消息草稿\n正文：东门碰面。');
  assert.deepEqual(f.writes, []);
});

test('037 local simulation requires a dedicated tool and the bound .invalid address even when wording resembles a command', () => {
  const recipient = 'desk@fixture.invalid';
  const voice = { kind: 'task', route: 'localDelivery', args: { op: 'simulate', recipient } } as const;
  const raw = '【语音转写】本机演一遍，' + recipient + '。';
  assert.equal(voiceDeliveryIntent(raw, voice, recipient), 'simulate');
  assert.equal(voiceDeliveryIntent(raw, { ...voice, args: { op: 'draft', recipient } }), 'draft');
  for (const value of ['other-' + recipient, recipient + '.org', '> ' + recipient, recipient + ', two@fixture.invalid'])
    assert.equal(voiceDeliveryIntent(value, voice, recipient), undefined);
  assert.equal(voiceDeliveryIntent(raw, voice, 'other@fixture.invalid'), undefined);
  assert.equal(voiceDeliveryIntent(raw, { kind: 'query' }), undefined);
  assert.equal(voiceDeliveryIntent(raw, { kind: 'task', route: 'outgoing', args: voice.args }), undefined);
  assert.equal(voiceDeliveryIntent('模拟投递至 ' + recipient, undefined), undefined);
});

test('037 scope is read-only, detects edits during interpretation and reveals no message, address or authorization to the model', async t => {
  const f = setup(t);
  const request = nextId();
  await f.run({ op: 'draft', channel: 'mail', recipient: mail.recipient }, text, request);
  f.append(request, text, '邮件草稿\n主题：改期\n正文：改到周二。');
  assert.equal(f.service.voiceScope(owner), undefined);
  assert.equal(f.service.voiceContext(owner), undefined);
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM pi_companion_outgoing_drafts').get()?.n, 0);
  const card = f.active()!;
  const scope = f.service.voiceScope(owner);
  assert.ok(scope);
  assert.equal(f.service.voiceScope(owner), scope);
  const context = f.service.voiceContext(owner)!;
  assert.deepEqual(JSON.parse(context), { outgoing: 'draft', channel: 'mail', hasRecipient: true, review: false });
  const second = 'lin@example.invalid';
  const latest = await f.draft({ op: 'revise', changeRecipient: true, recipient: second }, '现在归 ' + second + ' 那边',
    '邮件草稿\n收件人：other@example.invalid\n主题：改期\n正文：改到周二。');
  assert.equal(latest.id, card.id);
  assert.equal(latest.draft.to, second);
  const updated = f.service.voiceScope(owner);
  assert.notEqual(updated, scope);
  f.state.authorized = false;
  assert.notEqual(f.service.voiceScope(owner), updated);
  assert.deepEqual(f.writes, []);
});

test('037 stale writer output cannot replace a manual edit, and unrelated replies cannot consume the original version', async t => {
  const f = setup(t);
  const old = await f.draft({ op: 'draft', channel: 'mail', recipient: mail.recipient }, text, '邮件草稿\n主题：改期\n正文：改到周二。');
  const request = nextId();
  const raw = '轻快些，别太正式。';
  await f.run({ op: 'revise' }, raw, request);
  const saved = f.service.view(owner).drafts![0];
  assert.ok(saved.needsUpdate);
  const manual = { ...old.draft, body: '本人刚刚手动改好。' };
  await f.service.command(owner, { op: 'outgoingSave', location: { anchor: saved.anchor, version: saved.version }, draft: manual });
  f.append(request, raw, '邮件草稿\n主题：改期\n正文：旧回复。');
  assert.deepEqual(f.service.view(owner).drafts![0].draft, manual);
  assert.equal(f.active(), undefined);
  assert.equal(await f.service.deliverPrepared(owner, f.current), undefined);
  assert.deepEqual(f.writes, []);
});

test('037 repeated delivery of one voice request during a live lookup produces one send and one receipt', async t => {
  const f = setup(t);
  const resume = f.hold();
  const id = nextId();
  const first = f.run(lark, chat, id);
  const second = f.run(lark, chat, id);
  resume();
  const results = await Promise.all([first, second]);
  assert.equal(f.writes.length, 1);
  assert.equal(f.service.view(owner).receipts.length, 1);
  assert.equal(results[0], results[1]);
});

test('037 invalid generated draft text and replay of a draft turn cannot break projection or overwrite a saved draft', async t => {
  const f = setup(t);
  const args = { op: 'draft', channel: 'mail', recipient: mail.recipient };
  const invalid = await f.draft(args, text, '邮件草稿\n主题：改期\n正文：非预期\u202e控制符');
  assert.equal(invalid, undefined);
  const request = nextId();
  assert.equal(await f.run(args, text, request), undefined);
  f.append(request, text, '邮件草稿\n主题：改期\n正文：正常正文。');
  const first = f.active()!;
  assert.equal(await f.run(args, text, request), undefined);
  assert.deepEqual(f.active(), first);
  assert.equal(f.service.view(owner).drafts?.length, 1);
  assert.deepEqual(f.writes, []);
});

test('037 interruption after handoff does not discard a receipt or claim an uncertain send was cancelled', async t => {
  for (const unknown of [false, true]) {
    const f = setup(t);
    const id = nextId();
    f.state.stopAfterWrite = true;
    f.state.unknown = unknown;
    await f.run(lark, chat, id);
    f.reopen();
    f.state.active = true;
    assert.equal(f.service.view(owner).receipts[0].status, unknown ? 'unknown' : 'accepted');
    const replay = await f.run(lark, chat, id);
    assert.match(replay!, unknown ? /待核实/ : /飞书已接收/);
    assert.equal(f.writes.length, 1);
  }
});
