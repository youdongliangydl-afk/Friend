import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { MacReceipts, MAX_RECEIPTS } from '../src/pi/mac-receipts';
import { runMacNote, validateMacNote } from '../src/pi/mac-note';

const digest = (text: string) => createHash('sha256').update(text).digest('hex');
const local = { account: '本机账户', folder: '筹备组', title: '活动测算' };
const cloud = { ...local, account: '云端账户' };
const text = '总计 9,600 元\n每组 1,200 元';
const old = '活动测算\n保留历史单价 40.00 元';
const payload = { ...local, action: 'append', bundleId: 'com.apple.Notes', text };
const target = { pid: 19, window: 'window-token', bundleId: payload.bundleId };
const owner = 'personal';
type Host = Parameters<typeof runMacNote>[0];
type Data = Record<string, unknown>;

function fake(db = new DatabaseSync(':memory:'), document = false) {
  const writes = new MacReceipts(db);
  const controller = new AbortController();
  const entries = [
    { ...local, targetId: 'local-id', body: old },
    { ...cloud, targetId: 'cloud-id', body: '未改动' },
  ];
  if (document) entries.splice(0, 2, { account: '', folder: '', title: '今日分摊', targetId: 'pad-id', body: '明细\n' });
  const selected = entries[0];
  const input = document
    ? { action: 'append', bundleId: 'org.example.notepad', title: selected.title, text: '总计 2100 元\n每人 300 元' }
    : payload;
  const events: string[] = [];
  let dispatches = 0;
  let active = selected;
  const host: Host = {
    owner, request: 'first', args: input, target: { ...target, bundleId: input.bundleId }, writes,
    signal: controller.signal, guard: () => controller.signal.throwIfAborted(),
    prepare: async () => {
      events.push('prepare');
      return { marker: 5, freefall: 'test' };
    },
    native: async (action, args): Promise<Data> => {
      events.push(action);
      assert.equal(args.pid, host.target.pid);
      assert.equal(args.window, host.target.window);
      assert.equal(args.bundleId, host.target.bundleId);
      if (action === 'noteInspect') {
        return { ...host.target, notes: entries.map(({ account, folder, title, targetId, body }) => {
          const current = targetId === active.targetId;
          const requested = title === args.title && (document || (account === args.account && folder === args.folder));
          return { account, folder, title, targetId, selected: current,
            ...(current && requested && {
              element: 'selected-editor', originalHash: digest(body), endsInNewline: body.endsWith('\n'), empty: !body,
              ...(typeof args.text === 'string' && { expectedHash: digest(body + args.text),
                alreadyAppended: body.endsWith(args.text.replace(/^\n/u, '')) }),
            }) };
        }) };
      }
      assert.equal(args.marker, 5);
      assert.equal(args.element, 'selected-editor');
      assert.equal(args.targetId, active.targetId);
      assert.equal(args.account, active.account);
      assert.equal(args.folder, active.folder);
      assert.equal(args.originalHash, digest(active.body));
      assert.equal(writes.list(owner)[0].status, 'pending', 'reservation must precede dispatch');
      dispatches++;
      active.body += String(args.text);
      return { ok: true, route: 'foreground-ax-append', freefall: 'test', dryRun: false, events: 1, windowVerified: true };
    },
  };
  const invoke = (overrides: Data = {}) => runMacNote({ ...host, args: { ...input, ...overrides } });
  return { host, events, entries, db, controller, selected, invoke,
    select: (index: number) => { active = entries[index]; }, count: () => dispatches };
}

test('missing path and combined dictation only discover matching paths, never the original text', async () => {
  const f = fake();
  f.entries.push({ ...local, title: '无关笔记', targetId: 'hidden', body: '不应出现' });
  for (const title of [local.title, local.folder + local.title]) {
    const result = await f.invoke({ account: undefined, folder: undefined, title });
    assert.equal(result.state, 'choose');
    assert.deepEqual(result.candidates, [local, cloud]);
    assert.doesNotMatch(JSON.stringify(result), /无关|历史|local-id|originalHash|targetId|element/u);
  }
  const onlyOne = await f.invoke({ folder: undefined });
  assert.deepEqual(onlyOne.candidates, [local]);
  assert.equal((await f.invoke({ account: '不存在' })).state, 'notFound');
  f.entries.push({ ...local, targetId: 'duplicate', body: '' });
  assert.equal((await f.invoke()).state, 'choose', 'same path with multiple documents');
  assert.ok(f.events.every(event => event === 'noteInspect'));
  assert.equal(f.count(), 0);
  f.db.close();
});

test('one full append preserves original, leaves a same-title note alone and verifies separately', async () => {
  const f = fake();
  const result = await f.invoke();
  assert.equal(result.verified, true);
  assert.equal(result.state, 'observed');
  assert.deepEqual(f.events, ['noteInspect', 'prepare', 'noteInspect', 'noteAppend', 'noteInspect']);
  assert.equal(f.selected.body, old + '\n' + text);
  assert.equal(f.entries[1].body, '未改动');
  assert.equal(f.host.writes.list(owner)[0].status, 'observed');
  const raw = JSON.stringify(f.db.prepare('SELECT * FROM mac_receipts').all());
  assert.doesNotMatch(raw, /本机账户|筹备组|活动测算|总计|历史单价|local-id|window-token|selected-editor/u);
  f.host.request = 'followup';
  assert.equal((await f.invoke()).receiptId, result.receiptId);
  assert.equal(f.count(), 1);
  f.db.close();
});

test('a different local document app, different amounts, no extra blank line or simulated save', async () => {
  const f = fake(undefined, true);
  assert.equal((await f.invoke({ action: 'check' })).state, 'unchecked');
  assert.equal(f.count(), 0);
  assert.equal((await f.invoke()).verified, true);
  assert.equal(f.selected.body, '明细\n总计 2100 元\n每人 300 元');
  assert.equal(f.host.writes.list(owner)[0].status, 'observed');
  f.db.close();
});

test('target, original, proposed suffix, and selection must all remain identical before dispatch', async () => {
  for (const change of ['other', 'title', 'account', 'targetId', 'pid', 'window', 'original', 'proof', 'duplicate']) {
    const f = fake();
    const native = f.host.native;
    f.host.native = async (action, input) => {
      if (action !== 'noteInspect' || !input.text) return native(action, input);
      if (change === 'other') f.select(1);
      if (change === 'original') f.selected.body += ' 外部编辑';
      if (change === 'targetId') f.selected.targetId = 'replacement';
      if (change === 'title') f.selected.title = '同一窗口新笔记';
      if (change === 'account') f.selected.account = '新账户';
      const result = await native(action, input);
      if (change === 'window' || change === 'pid') result[change] = 'other';
      const item = (result.notes as Data[])[0];
      if (change === 'proof') delete item.expectedHash;
      if (change === 'duplicate') item.alreadyAppended = true;
      return result;
    };
    assert.equal((await f.invoke()).verified, false, change);
    assert.equal(f.count(), 0, change);
    assert.deepEqual(f.host.writes.list(owner), []);
    f.db.close();
  }
});

test('timeout after effect survives restart and new tokens, only explicit read-only check can reconcile', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'friend-note-'));
  try {
    const file = join(dir, 'receipts.db');
    const f = fake(new DatabaseSync(file));
    const native = f.host.native;
    f.host.native = async (action, input) => {
      if (action === 'noteInspect' && f.count()) throw Error('read-back timeout');
      return native(action, input);
    };
    const first = await f.invoke();
    assert.equal(first.state, 'unknown');
    assert.equal(first.verified, false);
    assert.equal(f.host.writes.list(owner)[0].status, 'uncertain');
    f.db.close();
    const fresh = fake(new DatabaseSync(file));
    fresh.host.request = 'reopened';
    fresh.host.target = { ...target, pid: 313, window: 'new-token' };
    fresh.selected.body = f.selected.body;
    assert.equal((await fresh.invoke()).state, 'unknown');
    assert.equal((await fresh.invoke({ text: '改个说法' })).state, 'unknown');
    fresh.selected.targetId = 'wrong-doc';
    assert.equal((await fresh.invoke({ action: 'check' })).state, 'unknown');
    fresh.selected.targetId = f.selected.targetId;
    const checked = await fresh.invoke({ action: 'check' });
    assert.equal(checked.verified, true);
    assert.equal(checked.receiptId, first.receiptId);
    assert.equal(fresh.host.writes.list(owner).length, 1);
    assert.equal(fresh.host.writes.list(owner)[0].status, 'observed');
    assert.equal(f.count() + fresh.count(), 1);
    assert.ok(fresh.events.every(e => e === 'noteInspect'));
    fresh.db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a success reply alone cannot verify the wrong note, changed original, or partial, doubled or missing lines', async () => {
  for (const after of [old, old + '\n总计 9,600 元', old + '\n' + text.replace('1,200', '1,201'),
    '编辑后的原文\n' + text, old + '\n' + text + '\n' + text, 'changed-note']) {
    const f = fake();
    const native = f.host.native;
    f.host.native = async (action, input) => {
      const result = await native(action, input);
      if (action === 'noteAppend') {
        if (after === 'changed-note') f.selected.targetId = 'changed-note';
        else f.selected.body = after;
      }
      return result;
    };
    assert.equal((await f.invoke()).state, 'unknown', after);
    assert.equal((await f.invoke({ action: 'check' })).verified, false);
    assert.equal((await f.invoke()).verified, false);
    assert.equal(f.count(), 1);
    f.db.close();
  }
});

test('user takeover before dispatch and after delivery blocks every remaining operation', async () => {
  for (const step of [1, 2, 3, 4]) {
    const f = fake();
    const native = f.host.native;
    let calls = 0;
    f.host.native = async (action, input) => {
      const result = await native(action, input);
      if (++calls === step) f.controller.abort();
      return result;
    };
    await assert.rejects(f.invoke(), { name: 'AbortError' });
    assert.equal(calls, step);
    assert.equal(f.count(), step < 3 ? 0 : 1);
    assert.equal(f.selected.body, step < 3 ? old : old + '\n' + text);
    assert.equal(f.host.writes.list(owner)[0]?.status, step < 3 ? undefined : 'uncertain');
    f.db.close();
  }
});

test('a pending crash reservation blocks racing and resumed writes while other receipts rotate', async () => {
  const f = fake();
  const input = { ...payload, targetId: f.selected.targetId };
  const expected = digest(old + '\n' + text);
  const id = f.host.writes.beginNote(owner, 'old', input, expected);
  assert.throws(() => f.host.writes.beginNote(owner, 'other', input, expected));
  assert.throws(() => f.host.writes.beginNote(owner, 'old', { ...input, targetId: 'x', title: 'elsewhere' }, expected));
  const resumed = new MacReceipts(f.db);
  for (let n = 0; n < MAX_RECEIPTS + 2; n++) {
    const receipt = resumed.begin(owner, 'irrelevant', 'mac_insert', { targetId: 'other', text: String(n) });
    resumed.finish(receipt, 'observed');
  }
  assert.deepEqual(resumed.noteReceipt(owner, input), { id, status: 'uncertain', expected });
  assert.equal(resumed.noteReceipt('other', input), undefined);
  assert.equal((await f.invoke()).state, 'unknown');
  assert.equal(f.count(), 0);
  f.db.close();
});

test('strict input excludes authority fields, hidden text and writes on partial Notes paths', () => {
  assert.equal(validateMacNote({ ...payload, account: undefined }).action, 'check');
  for (const extra of [{ marker: 5 }, { targetId: 'doc' }, { allowSensitive: true }, { title: '    ' },
    { text: '内容\u202E' }, { action: 'replace' }, { bundleId: 'org.example.editor' }, { text: 'a'.repeat(4001) }])
    assert.throws(() => validateMacNote({ ...payload, ...extra }));
  assert.throws(() => validateMacNote({ ...payload, get account() { throw Error('called getter'); } }), /参数无效/u);
});

test('only a proven pre-dispatch rejection frees a reservation, inconclusive replies never authorize retries', async () => {
  for (const reply of [
    { rejected: true, notPosted: true },
    { rejected: true },
    { ok: true, events: 1, rejected: true, notPosted: true },
    { ok: true, route: 'foreground-ax-append', freefall: 'test', dryRun: true, events: 1, windowVerified: true },
    { ok: true, route: 'foreground-ax-append', freefall: 'test', dryRun: false, events: 2, windowVerified: true },
  ]) {
    const f = fake();
    const native = f.host.native;
    f.host.native = async (action, args) => action === 'noteAppend' ? reply : native(action, args);
    const rejected = reply.rejected && reply.notPosted && !reply.ok;
    assert.equal((await f.invoke()).state, rejected ? 'rejected' : 'unknown');
    f.host.native = native;
    f.host.request = 'fresh-grant';
    assert.equal((await f.invoke()).verified, !!rejected);
    assert.equal(f.count(), rejected ? 1 : 0);
    f.db.close();
  }
});

test('legacy receipt table upgrades without reviving prior writes and remains reopenable', () => {
  const db = new DatabaseSync(':memory:');
  db.exec("CREATE TABLE mac_receipts(seq INTEGER PRIMARY KEY AUTOINCREMENT,id TEXT NOT NULL UNIQUE," +
    "owner TEXT NOT NULL,request TEXT NOT NULL,name TEXT NOT NULL,target TEXT NOT NULL,digest TEXT NOT NULL," +
    "status TEXT NOT NULL,at INTEGER NOT NULL,updated INTEGER NOT NULL) STRICT");
  db.prepare("INSERT INTO mac_receipts VALUES(NULL,'existing',?,'before','mac_insert','old','h','pending',1,1)").run(owner);
  const before = new MacReceipts(db);
  assert.equal(before.list(owner)[0].status, 'uncertain');
  const note = { ...payload, targetId: 'reopened' };
  const id = before.beginNote(owner, 'after', note, digest(old + '\n' + text));
  const reopened = new MacReceipts(db);
  assert.deepEqual(reopened.list(owner).map(item => [item.id, item.status]), [[id, 'uncertain'], ['existing', 'uncertain']]);
  assert.throws(() => reopened.beginNote(owner, 'retry', note, digest(old + '\n' + text)));
  db.close();
});
