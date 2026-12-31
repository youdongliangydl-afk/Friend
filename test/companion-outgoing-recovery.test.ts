import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { CompanionView } from '../src/pi/companion-contract';
import { CompanionOutgoing } from '../src/pi/companion-outgoing';
import type { CompanionOutgoingDraft } from '../src/pi/companion-outgoing-contract';
import { companionOutgoingMail, type OutgoingMailProcess } from '../src/pi/companion-outgoing-mail';
import { companionSourceBinding } from '../src/pi/companion-sources';
import { CompanionOutgoing as Card } from '../src/pi/renderer/CompanionOutgoing';

const owner = 'fixture-user';
const address = 'from@example.invalid';
const draft = { kind: 'mail', to: 'qa@example.invalid', subject: '合成样例', body: '请留意本周三上午的评审。' } as const;

function box() {
  const db = new DatabaseSync(':memory:');
  const rows: Extract<CompanionOutgoingDraft, { kind: 'mail' }>[] = [];
  const reads: string[][] = [];
  let account = 'mail-only-identity';
  let scope = '隔离邮箱 / 收件箱';
  let revision = 4;
  let outcome: 'queued'|'lost'|'rejected' = 'lost';
  let enabled = true;
  let submissions = 0;
  const mail: OutgoingMailProcess = async req => {
    if (req.action === 'identity') return { ok: true, identity: account };
    if (req.action === 'actor') return { ok: true, identity: account, sender: address };
    if (req.action === 'send') {
      submissions++;
      if (outcome === 'rejected') return { ok: false, code: 'draft' };
      rows.push({ ...draft, to: req.to, subject: req.subject, body: req.body });
      if (outcome === 'lost') throw new Error('test-only lost acknowledgement');
      return { ok: true, status: 'queued', localId: '13' };
    }
    reads.push(req.mailboxes);
    return { ok: true, identity: account, rows: req.mailboxes[0] === '已发送' ? rows.map(r => ({ ...r, from: address })) : [] };
  };
  const restart = () => new CompanionOutgoing(db, {
    grant: (id, kind) => enabled && id === owner && kind === 'mail'
      ? { revision, scope, binding: companionSourceBinding(id, kind, scope, account) } : undefined,
    transports: { mail: companionOutgoingMail(mail) },
  });
  let service = restart();
  const view = () => service.view(owner);
  async function preview(next: CompanionOutgoingDraft = draft) {
    await service.command(owner, { op: 'outgoingPreview', draft: next });
    return view().preview!.id;
  }
  const confirm = (id: string) => service.command(owner, { op: 'outgoingConfirm', id });
  const verify = (id: string) => service.command(owner, { op: 'outgoingVerify', id });
  return {
    db, rows, reads, preview, confirm, verify, view, restart() { service = restart(); },
    sentFolder(id = account) { account = id; scope = '隔离邮箱 / 已发送'; revision++; },
    revoke() { enabled = false; revision++; },
    reject() { outcome = 'rejected'; }, queue() { outcome = 'queued'; },
    submissions: () => submissions, erase: () => service.beforeClear(owner),
  };
}

test('lost receipt can be checked in the same account’s newly authorized Sent folder without resending', async () => {
  const h = box();
  const id = await h.preview();
  const review = renderToStaticMarkup(createElement(Card, {
    view: { owner, outgoing: h.view() } as CompanionView, run: async () => { throw Error('must not send'); },
  }));
  assert.match(review, /截止/);
  assert.match(review, /仅文字，无附件.*确认发送这一次/s);
  assert.match(review, /from@example.invalid/);
  await h.confirm(id);
  h.restart();
  await h.verify(id);
  assert.equal(h.view().receipts[0].verification, 'unavailable');
  assert.deepEqual(h.reads, [], 'do not inspect an Inbox even if connected');
  h.sentFolder();
  await h.verify(id);
  assert.deepEqual(h.reads, [['已发送']]);
  assert.equal(h.view().receipts[0].verification, 'matching');
  assert.equal(h.view().receipts[0].status, 'unknown');
  await assert.rejects(h.preview(), /仍在核实/);
  assert.equal(h.rows.length, 1);
  assert.equal(h.submissions(), 1);
  const saved = JSON.stringify(h.db.prepare('SELECT * FROM pi_companion_outgoing').all());
  for (const original of [draft.to, draft.body, draft.subject, address, 'mail-only-identity', '隔离邮箱'])
    assert.ok(!saved.includes(original));
  h.erase();
  assert.equal(h.db.prepare('SELECT mailAccount FROM pi_companion_outgoing').get()?.mailAccount, null);
  h.db.close();
});

test('unrelated mail accounts, revoked authority and legacy rows never permit a readonly follow-up under another binding', async () => {
  const h = box();
  const id = await h.preview();
  await h.confirm(id);
  h.sentFolder('other-test-account');
  await h.verify(id);
  assert.equal(h.view().receipts[0].verification, 'unavailable');
  assert.equal(h.reads.length, 0);
  h.db.exec('ALTER TABLE pi_companion_outgoing DROP COLUMN mailAccount');
  h.restart();
  await assert.rejects(h.verify(id), /范围/);
  h.revoke();
  await assert.rejects(h.verify(id), /范围/);
  assert.equal(h.reads.length, 0);
  assert.equal(h.submissions(), 1);
  h.db.close();
});

test('older unresolved receipt remains visible after 24 newer attempts, safe rejection requires a fresh approval', async () => {
  const h = box();
  const id = await h.preview();
  await h.confirm(id);
  h.reject();
  for (let i = 0; i < 25; i++) {
    const next = await h.preview({ ...draft, body: '任务 ' + i });
    await h.confirm(next);
  }
  assert.ok(h.view().receipts.some(row => row.id === id && row.status === 'unknown'));
  assert.equal(h.view().receipts.length, 25);
  const last = h.view().receipts[0];
  assert.equal(last.status, 'rejected');
  h.queue();
  await h.confirm(last.id);
  assert.equal(h.rows.length, 1);
  const approved = await h.preview({ ...draft, body: '任务 24' });
  assert.notEqual(last.id, approved);
  await h.confirm(approved);
  assert.equal(h.rows.length, 2);
  assert.equal(h.view().receipts[0].status, 'queued');
  await assert.rejects(h.preview(), /仍在核实/);
  h.db.close();
});
