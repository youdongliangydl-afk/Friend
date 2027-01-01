import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { CompanionView } from '../src/pi/companion-contract';
import { CompanionOutgoing, type CompanionOutgoingOptions } from '../src/pi/companion-outgoing';
import type { CompanionOutgoingDraft } from '../src/pi/companion-outgoing-contract';
import { companionOutgoingMail, companionOutgoingMailScript, type OutgoingMailProcess } from '../src/pi/companion-outgoing-mail';
import { companionOutgoingLark } from '../src/pi/companion-outgoing-transport';
import { companionSourceBinding } from '../src/pi/companion-sources';
import { sourceDigest } from '../src/pi/companion-sources-process';
import type { CompanionLarkCli } from '../src/pi/companion-sources-lark';
import { CompanionOutgoing as OutgoingCard } from '../src/pi/renderer/CompanionOutgoing';

const owner = 'test-owner';
const actor = 'ou_test_actor';
const other = 'ou_other_actor';
const larkScope = 'oc_allowed_room\nhttps://example.feishu.cn/docx/abcde123';
const mailScope = 'Local Test Mail / Sent';
const lark: CompanionOutgoingDraft = { kind: 'lark', to: 'oc_allowed_room', body: '--no\n独立的正文 <b>原样</b>\n' };
const mail: Extract<CompanionOutgoingDraft, {kind:'mail'}> = { kind: 'mail', to: 'test@example.invalid', subject: '核对记录', body: '仅一次\r\n这项已完成。' };

function harness() {
  const db = new DatabaseSync(':memory:');
  const calls: string[][] = [];
  const mailCalls: Parameters<OutgoingMailProcess>[0][] = [];
  let now = Date.UTC(2026, 11, 28, 9, 0);
  let revision = 1;
  let openId = actor;
  let mailIdentity = 'test-mail-id';
  let enabled = true;
  let sends = 0;
  let mailSends = 0;
  let verifyReads = 0;
  let onAuth: (() => Promise<void>) | undefined;
  let sendResult = () => ({ ok: true, identity: 'user', data: { chat_id: lark.to, message_id: 'om_delivered_123' } });

  const runLark: CompanionLarkCli = async (args, signal) => {
    signal.throwIfAborted();
    calls.push(args);
    if (args[0] === 'auth') {
      await onAuth?.();
      return { appId: 'cli_test_app', brand: 'feishu', identities: { user: { available: true, openId, userName: '测试人' } } };
    }
    if (args.includes('+messages-send')) {
      sends++;
      return sendResult();
    }
    assert.ok(args.includes('+chat-messages-list'));
    verifyReads++;
    return { ok: true, identity: 'user', data: { chat_id: lark.to, messages: [
      { msg_type: 'text', create_time: String(now), sender: { id: actor }, content: { text: lark.body } },
    ] } };
  };
  const runMail: OutgoingMailProcess = async (request, signal) => {
    signal.throwIfAborted();
    mailCalls.push(request);
    if (request.action === 'identity') return { ok: true, identity: mailIdentity };
    if (request.action === 'actor') return { ok: true, identity: mailIdentity, sender: 'from@example.invalid' };
    if (request.action === 'send') {
      mailSends++;
      return { ok: true, status: 'queued', localId: '42' };
    }
    return { ok: true, identity: mailIdentity, rows: [
      { from: 'from@example.invalid', to: mail.to, subject: mail.subject, body: mail.body.replace(/\r/g, '') },
    ] };
  };
  const options: CompanionOutgoingOptions = {
    now: () => now,
    grant: (who, kind) => !enabled || who !== owner ? undefined : {
      revision, scope: kind === 'lark' ? larkScope : mailScope,
      binding: kind === 'lark' ? companionSourceBinding(owner, kind, larkScope, sourceDigest('feishu', 'cli_test_app', actor))
        : companionSourceBinding(owner, kind, mailScope, 'test-mail-id'),
    },
    transports: { lark: companionOutgoingLark(runLark), mail: companionOutgoingMail(runMail) },
  };
  const service = new CompanionOutgoing(db, options);
  return { service, calls, mailCalls, db,
    sends: () => sends, mailSends: () => mailSends, verifyReads: () => verifyReads,
    advance: (ms: number) => { now += ms; }, updateGrant: () => revision++, revoke: () => { enabled = false; },
    changeLarkActor: () => { openId = other; }, changeMailActor: () => { mailIdentity = 'ungranted-mail'; },
    setAuthCallback: (callback: typeof onAuth) => { onAuth = callback; },
    makeLarkTimeout: () => { sendResult = () => { throw Error('mock: transport terminated after applying send'); }; },
    makeWrongReceipt: () => { sendResult = () => ({ ok: true, identity: 'bot', data: { chat_id: lark.to, message_id: 'om_wrong_actor' } }); },
    reopen: () => new CompanionOutgoing(db, options),
  };
}

async function preview(service: CompanionOutgoing, draft = lark) {
  await service.command(owner, { op: 'outgoingPreview', draft });
  const result = service.view(owner).preview;
  assert.ok(result);
  return result;
}

test('Lark requires a live chat-scoped preview and uses one user send with the exact reviewed content', async () => {
  const h = harness();
  assert.deepEqual(h.service.view(owner).larkChats, ['oc_allowed_room']);
  await assert.rejects(preview(h.service, { ...lark, to: 'oc_ungranted_room' }), /已授权/);
  const review = await preview(h.service);
  assert.equal(h.sends(), 0);
  assert.deepEqual(review.draft, lark);
  assert.equal(review.sender, actor);
  review.draft.body = 'renderer copy must not modify the approval';
  assert.equal(h.service.view(owner).preview?.draft.body, lark.body);
  await assert.rejects(h.service.command('other-owner', { op: 'outgoingConfirm', id: review.id }), /失效/);
  const sending = h.service.command(owner, { op: 'outgoingConfirm', id: review.id });
  await assert.rejects(h.service.command(owner, { op: 'outgoingConfirm', id: review.id }), /正在处理/);
  await sending;
  await h.service.command(owner, { op: 'outgoingConfirm', id: review.id });
  assert.equal(h.sends(), 1);
  const argv = h.calls.find((args) => args.includes('+messages-send'))!;
  assert.deepEqual(argv, ['im', '+messages-send', '--as', 'user', '--chat-id', lark.to, '--msg-type', 'text',
    '--content', JSON.stringify({ text: lark.body }), '--idempotency-key', review.id, '--format', 'json']);
  assert.equal(h.service.view(owner).receipts[0].status, 'accepted');
  assert.equal(h.service.view(owner).receipts[0].providerId, 'om_delivered_123');
  assert.equal(h.service.view(owner).preview, undefined);
  const stored = JSON.stringify(h.db.prepare('SELECT * FROM pi_companion_outgoing').all());
  assert.ok(!stored.includes(lark.to) && !stored.includes(lark.body) && !stored.includes(actor));
});

test('draft edits, cancellations and expired or revoked previews require a new explicit approval', async () => {
  const h = harness();
  const first = await preview(h.service);
  const changed = await preview(h.service, { ...lark, body: '已修订' });
  await assert.rejects(h.service.command(owner, { op: 'outgoingConfirm', id: first.id }), /失效/);
  await h.service.command(owner, { op: 'outgoingCancel', id: changed.id });
  await assert.rejects(h.service.command(owner, { op: 'outgoingConfirm', id: changed.id }), /失效/);
  const expires = await preview(h.service);
  h.advance(10 * 60_000);
  await assert.rejects(h.service.command(owner, { op: 'outgoingConfirm', id: expires.id }), /失效/);
  const previousGrant = await preview(h.service);
  h.updateGrant();
  await assert.rejects(h.service.command(owner, { op: 'outgoingConfirm', id: previousGrant.id }), /失效/);
  const onlyApproved = await preview(h.service);
  h.revoke();
  await assert.rejects(h.service.command(owner, { op: 'outgoingConfirm', id: onlyApproved.id }), /失效/);
  assert.equal(h.sends(), 0);
});

test('cancel while rechecking live authorization stops before either provider write', async () => {
  const h = harness();
  const review = await preview(h.service);
  let release!: () => void;
  const hold = new Promise<void>(resolve => { release = resolve; });
  h.setAuthCallback(() => hold);
  const pending = h.service.command(owner, { op: 'outgoingConfirm', id: review.id });
  await h.service.command(owner, { op: 'outgoingCancel', id: review.id });
  release();
  await assert.rejects(pending, /失效/);
  assert.equal(h.sends(), 0);
  assert.equal(h.service.view(owner).receipts.length, 0);
});

test('an unknown Lark effect stays blocked across read-only verification, stop, restart and data clearing', async () => {
  const h = harness();
  const review = await preview(h.service);
  h.makeLarkTimeout();
  await h.service.command(owner, { op: 'outgoingConfirm', id: review.id });
  let service = h.reopen();
  const receipt = service.view(owner).receipts[0];
  assert.equal(receipt.status, 'unknown');
  await service.command(owner, { op: 'outgoingConfirm', id: review.id });
  await assert.rejects(preview(service), /核实/);
  await service.command(owner, { op: 'outgoingVerify', id: review.id });
  assert.equal(service.view(owner).receipts[0].verification, 'matching');
  assert.equal(service.view(owner).receipts[0].status, 'unknown');
  assert.equal(h.verifyReads(), 1);
  await service.command(owner, { op: 'outgoingStop', id: review.id });
  await service.command(owner, { op: 'outgoingVerify', id: review.id });
  assert.equal(h.verifyReads(), 1);
  service.beforeClear(owner);
  service = h.reopen();
  assert.deepEqual(service.view(owner).receipts, []);
  await assert.rejects(preview(service), /核实/);
  assert.equal(h.sends(), 1);
});

test('a missing or wrong provider receipt cannot claim acceptance', async () => {
  const h = harness();
  const review = await preview(h.service);
  h.makeWrongReceipt();
  await h.service.command(owner, { op: 'outgoingConfirm', id: review.id });
  assert.equal(h.service.view(owner).receipts[0].status, 'unknown');
  assert.equal(h.service.view(owner).receipts[0].providerId, undefined);
  assert.equal(h.sends(), 1);
});

test('a journal row left pending at shutdown recovers to unknown without contacting either provider', async () => {
  const h = harness();
  const review = await preview(h.service);
  h.makeLarkTimeout();
  await h.service.command(owner, { op: 'outgoingConfirm', id: review.id });
  h.db.prepare("UPDATE pi_companion_outgoing SET status='sending' WHERE id=?").run(review.id);
  const service = h.reopen();
  assert.equal(service.view(owner).receipts[0].status, 'unknown');
  await service.command(owner, { op: 'outgoingConfirm', id: review.id });
  assert.equal(h.sends(), 1);
  assert.equal(h.mailSends(), 0);
  assert.equal(h.verifyReads(), 0);
});

test('Mail preview freezes the real account and exact address, and a true send acknowledgement is local only', async () => {
  const h = harness();
  const review = await preview(h.service, mail);
  assert.equal(review.sender, 'from@example.invalid');
  assert.equal(review.draft.body, mail.body.replace(/\r/g, ''));
  assert.equal(h.mailSends(), 0);
  await h.service.command(owner, { op: 'outgoingConfirm', id: review.id });
  const send = h.mailCalls.find((request) => request.action === 'send');
  assert.deepEqual(send, { action: 'send', account: 'Local Test Mail', mailboxes: ['Sent'], identity: 'test-mail-id',
    to: mail.to, subject: mail.subject, body: review.draft.body, from: 'from@example.invalid' });
  assert.equal(h.mailSends(), 1);
  assert.equal(h.service.view(owner).receipts[0].status, 'queued');
  assert.equal(h.service.view(owner).receipts[0].providerId, '42');
  await h.service.command(owner, { op: 'outgoingVerify', id: review.id });
  assert.equal(h.service.view(owner).receipts[0].verification, 'matching');
  assert.equal(h.service.view(owner).receipts[0].status, 'queued');
  assert.equal(h.mailSends(), 1);
});

test('a switched account cannot send and the new Mail identity is rejected before reading verification records', async () => {
  const larkHarness = harness();
  const larkReview = await preview(larkHarness.service);
  larkHarness.changeLarkActor();
  await assert.rejects(larkHarness.service.command(owner, { op: 'outgoingConfirm', id: larkReview.id }), /身份已变化/);
  assert.equal(larkHarness.sends(), 0);

  const mailHarness = harness();
  const mailReview = await preview(mailHarness.service, mail);
  await mailHarness.service.command(owner, { op: 'outgoingConfirm', id: mailReview.id });
  mailHarness.changeMailActor();
  await mailHarness.service.command(owner, { op: 'outgoingVerify', id: mailReview.id });
  assert.equal(mailHarness.mailCalls.filter(request => request.action === 'verify').length, 0);
  assert.equal(mailHarness.service.view(owner).receipts[0].verification, 'unavailable');
});

test('attachment fields and content with ambiguous recipients or Lark mention markup are rejected', async () => {
  const h = harness();
  await assert.rejects(preview(h.service, { ...mail, to: 'test@example.invalid,b@example.invalid' }), /邮件地址/);
  await assert.rejects(preview(h.service, { ...mail, attachments: ['/private/report'] } as CompanionOutgoingDraft), /无效/);
  await assert.rejects(preview(h.service, { ...lark, body: '<at user_id="all">成员</at>' }), /提及/);
  assert.equal(h.sends(), 0);
  assert.equal(h.mailSends(), 0);
});

test('Mail script cannot touch the app without preexisting authority or submit a draft changed by Mail', () => {
  const request = { action: 'send', account: 'Local Test Mail', mailboxes: ['Sent'], identity: 'test-mail-id',
    from: 'from@example.invalid', to: mail.to, subject: mail.subject, body: mail.body.replace(/\r/g, '') };
  let opened = 0;
  let sent = 0;
  let closed = 0;
  let permissions = 0;
  let extraSignatures = false;
  const testScript = () => {
    const fakeMailbox = { name: () => 'Sent' };
    const fakeAccount = { name: () => request.account, id: () => request.identity, enabled: () => true,
      mailboxes: [fakeMailbox], emailAddresses: () => [request.from] };
    const app = {
      running: () => true,
      accounts: [fakeAccount],
      outgoingMessages: [],
      OutgoingMessage: (details: { sender: string; subject: string; visible: boolean }) => {
        assert.equal(details.visible, false);
        const mailDraft = { sender: () => details.sender, subject: () => details.subject, id: () => 42,
          ccRecipients: [], bccRecipients: [], toRecipients: [], content: () => request.body,
          messageSignature: () => extraSignatures ? { unexpected: true } : null };
        Object.defineProperties(mailDraft, { content: { writable: false }, messageSignature: { writable: false } });
        return mailDraft;
      },
      ToRecipient: (recipient: { address: string }) => ({ address: () => recipient.address }),
      close: () => { closed++; },
      send: () => { sent++; return true; },
    };
    return JSON.parse(runInNewContext(companionOutgoingMailScript, {
      Application: (appId: string) => {
        opened++;
        assert.equal(appId, 'com.apple.mail');
        return app;
      },
      ObjC: { import() {}, bindFunction() {}, unwrap: (value: string) => value },
      $: {
        NSFileHandle: { fileHandleWithStandardInput: { readDataToEndOfFile: JSON.stringify(request) } },
        NSString: { alloc: { initWithDataEncoding: (data: string) => data } },
        NSAppleEventDescriptor: { descriptorWithBundleIdentifier: () => ({ aeDesc: {} }) },
        AEDeterminePermissionToAutomateTarget: (_target: unknown, eventClass: number, eventId: number, prompt: boolean) => {
          assert.equal(prompt, false);
          assert.equal(eventClass, 0x2a2a2a2a);
          assert.equal(eventId, 0x2a2a2a2a);
          return permissions;
        },
      },
    }, { timeout: 1000 }));
  };

  permissions = -1744;
  assert.deepEqual(testScript(), { ok: false, code: 'permission' });
  assert.equal(opened, 0);
  assert.equal(sent, 0);

  permissions = 0;
  extraSignatures = true;
  assert.deepEqual(testScript(), { ok: false, code: 'draft' });
  assert.equal(closed, 1);
  assert.equal(sent, 0);

  extraSignatures = false;
  assert.deepEqual(testScript(), { ok: true, status: 'queued', localId: '42' });
  assert.equal(sent, 1);
  assert.equal(closed, 1);
});

test('the default chat control is compact and the active card shows plain text, sender name, exact target and confirmation', async () => {
  const h = harness();
  const render = () => renderToStaticMarkup(createElement(OutgoingCard, {
    view: { owner, outgoing: h.service.view(owner) } as CompanionView,
    run: async () => { throw Error('render must not execute commands'); },
  }));
  assert.equal(render(), '');
  assert.doesNotMatch(render(), /确认发送|<textarea/);
  await preview(h.service);
  const rendered = render();
  assert.match(rendered, /测试人/);
  assert.doesNotMatch(rendered, /ou_test_actor/);
  assert.match(rendered, /飞书会话/);
  assert.doesNotMatch(rendered, /oc_allowed_room/);
  assert.match(rendered, /独立的正文 &lt;b&gt;原样&lt;\/b&gt;/);
  assert.match(rendered, /确认发送/);
  assert.equal(h.sends(), 0);
});

test('a draft anchors only its own preview and receipt, edits require new approval, and uncertainty survives restart', async () => {
  const h = harness();
  const location = { anchor: 'message-01', version: 0 };
  await h.service.command(owner, { op: 'outgoingSave', draft: { ...lark, to: '' }, location });
  assert.deepEqual(h.calls, []);
  assert.equal(h.service.view(owner).drafts?.[0].draft.to, '');
  assert.equal(h.service.view(owner).preview, undefined);
  await assert.rejects(h.service.command(owner, { op: 'outgoingPreview', draft: lark, location }), /变化/);
  const first = { ...location, version: 1 };
  await h.service.command(owner, { op: 'outgoingPreview', draft: lark, location: first });
  const review = h.service.view(owner).preview!;
  assert.equal(review.anchor, first.anchor);
  const revision = { ...lark, body: '改写后的正文' };
  await h.service.command(owner, { op: 'outgoingSave', draft: revision, location: { ...first, version: 2 } });
  assert.equal(h.service.view(owner).preview, undefined);
  await assert.rejects(h.service.command(owner, { op: 'outgoingConfirm', id: review.id }), /失效/);
  assert.equal(h.sends(), 0);
  await h.service.command(owner, { op: 'outgoingPreview', draft: revision, location: { ...first, version: 3 } });
  const current = h.service.view(owner).preview!;
  h.makeLarkTimeout();
  await h.service.command(owner, { op: 'outgoingConfirm', id: current.id });
  const recovered = h.reopen();
  const view = recovered.view(owner);
  assert.equal(view.drafts?.[0].receipt, current.id);
  assert.equal(view.receipts[0].status, 'unknown');
  assert.deepEqual(view.drafts?.[0].draft, revision);
  assert.deepEqual(recovered.view('another').drafts, []);
  await assert.rejects(recovered.command(owner, { op: 'outgoingPreview', draft: lark, location: { ...first, version: 5 } }), /变化/);
  await recovered.command(owner, { op: 'outgoingVerify', id: current.id });
  assert.equal(h.sends(), 1);
  recovered.beforeClear(owner);
  assert.deepEqual(recovered.view(owner).drafts, []);
  await assert.rejects(preview(recovered, revision), /核实/);
});
