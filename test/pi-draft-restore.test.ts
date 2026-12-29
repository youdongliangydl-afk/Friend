import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test, { type TestContext } from 'node:test';
import { canArchiveStorageSession, type Bridge, type DraftSnapshot, type QueueItem } from '../src/pi/shared';
import { installDraftRestore } from '../src/pi/draft-restore';
import {
  DraftBuffer,
  mergeDraftCache,
  pendingDraft,
  type PendingDraft,
} from '../src/pi/renderer/draft-buffer';
import { draftHost, queuedDraft, requestId, token, quote } from './fixtures/pi-draft-restore';

function folder(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'friend-a03-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}
function setup(t: TestContext, item: Partial<QueueItem> = {}, assistant = false) {
  const root = folder(t);
  const host = draftHost(root);
  t.after(() => host.close());
  const { s, request } = queuedDraft(host, item, assistant);
  return { host, s, request, id: s.id, catalog: host.catalog };
}
function crashFixture(root: string, stage: 'before' | 'after' | 'restart', id = '') {
  const file = fileURLToPath(new URL('./fixtures/pi-draft-restore.ts', import.meta.url));
  const child = spawnSync(
    process.execPath,
    ['--import', 'tsx', file, 'draft-crash-fixture', stage, root, id],
    {
      env: { HOME: root, PATH: process.env.PATH },
      timeout: 20000,
      encoding: 'utf8',
    },
  );
  if (stage === 'restart') assert.equal(child.status, 0, child.stderr);
  else assert.equal(child.signal, 'SIGKILL', child.stderr);
  const result = JSON.parse(child.stdout);
  console.info(JSON.stringify({ stage, signal: child.signal, ...result }));
  return result;
}

for (const stage of ['before', 'after'] as const) {
  test('A03 SIGKILL ' + stage + ' commit and two independent reopens', async (t) => {
    const root = folder(t);
    const { id, transaction, request } = crashFixture(root, stage);
    assert.equal(transaction, stage === 'before');
    const one = crashFixture(root, 'restart', id);
    const two = crashFixture(root, 'restart', id);
    assert.deepEqual(two, one);
    assert.equal(one.permission, 'ask');
    if (stage === 'before') {
      assert.equal(one.draft.status, 'unknown');
      assert.equal(one.draft.draft, '原草稿');
      assert.equal(one.queue.length, 1);
      assert.equal(one.queue[0].text, '取回正文');
      assert.equal(one.receipts, 0);
      assert.deepEqual(one.state, { state: 'uncertain', cleared: 0 });
    } else {
      assert.deepEqual(one.queue, []);
      assert.equal(one.receipts, 1);
      assert.deepEqual(one.state, { state: 'discarded', cleared: 1 });
      assert.equal(one.draft.status, 'restored');
      assert.equal(one.draft.draft, '未保存内容\n\n取回正文');
      assert.deepEqual(one.draft.replyTo, quote);
      assert.deepEqual(one.draft.attachments, [token]);
    }
    const host = draftHost(root);
    t.after(() => host.close());
    const result = host.restoreDraft(id, request);
    assert.deepEqual(host.restoreDraft(id, request), result);
    assert.equal(result.draft, '未保存内容\n\n取回正文');
    assert.deepEqual(result.attachments, [token]);
    assert.deepEqual(host.catalog.queue(id), []);
    assert.equal(host.catalog.db.prepare('SELECT count(*) AS n FROM pi_draft_restores').get()?.n, 1);
  });
}

test('A03 rejected final mark rolls back the new draft, receipt and in-memory session', (t) => {
  const { host, catalog, s, id, request } = setup(t);
  const before = JSON.stringify(s);
  catalog.db.exec(`CREATE TRIGGER deny_clear BEFORE UPDATE OF payload ON commands
    WHEN NEW.payload IS NULL BEGIN SELECT RAISE(ABORT,'injected failure'); END;`);
  assert.throws(() => host.restoreDraft(id, request), /injected failure/);
  assert.equal(JSON.stringify(s), before);
  assert.equal(catalog.db.prepare('SELECT data FROM sessions WHERE id=?').get(id)?.data, before);
  assert.equal(host.readDraft(id, request.opId).status, 'unknown');
  assert.equal(catalog.queue(id).length, 1);
  catalog.db.exec('DROP TRIGGER deny_clear');
  assert.equal(host.restoreDraft(id, request).status, 'restored');
});

test('A03 restored draft survives unrelated session saves, idempotent schema and stale edits', (t) => {
  const { host, catalog, s, id, request } = setup(t);
  const snapshot = host.restoreDraft(id, request);
  host.update(id, { title: 'New title' });
  installDraftRestore(catalog.db);
  installDraftRestore(catalog.db);
  assert.deepEqual(host.readDraft(id, request.opId), snapshot);
  assert.equal(host.saveDraft(id, { revision: 0, draft: 'late', editId: 'stale' }).status, 'conflict');
  assert.throws(() => host.update(id, { draft: 'stale debounce' }), /修订/);
  assert.equal(s.draft, snapshot.draft);
  assert.equal('draftRestore' in host.describe(s), false);
  assert.throws(() => host.restoreDraft(id, { ...request, requestId: 'different' }), /不匹配/);
  const edited = host.saveDraft(id, { revision: snapshot.revision, draft: '后来改写', editId: 'edited' });
  assert.deepEqual(edited.attachments, [token]);
  assert.deepEqual(edited.replyTo, quote);
  assert.equal(host.restoreDraft(id, request).status, 'conflict');
  assert.equal(s.draft, '后来改写');
  host.saveDraft(id, {
    revision: edited.revision,
    draft: '',
    editId: 'drop',
    retain: { attachments: [], quote: false, clearMissing: true },
  });
  assert.equal(s.draftRestore, undefined);
  assert.equal(host.restoreDraft(id, request).draft, '');
  assert.equal(host.readDraft(id, request.opId).replyTo, undefined);
  catalog.forget(id);
  assert.equal(catalog.db.prepare('SELECT count(*) AS n FROM pi_draft_restores').get()?.n, 0);
  assert.throws(() => host.readDraft(id, request.opId), /找不到/);
});

test('A03 rejects stale queue and draft revisions, consumption, wrong owner and oversize drafts', (t) => {
  const { host, catalog, id, request } = setup(t);
  assert.throws(
    () => host.restoreDraft(id, { ...request, queueRevision: request.queueRevision + 1 }),
    /修订/,
  );
  assert.throws(() => host.restoreDraft(id, { ...request, draft: 'a'.repeat(180000) }), /太长/);
  assert.throws(() => host.restoreDraft(host.create().id, { ...request, draftRevision: 0 }), /修订/);
  const changed = host.saveDraft(id, {
    revision: request.draftRevision,
    draft: '主进程刚保存的内容',
    editId: 'edit',
  });
  assert.equal(host.restoreDraft(id, request).status, 'conflict');
  assert.equal(catalog.queue(id).length, 1);
  catalog.mark(requestId, id, 'consumed');
  assert.throws(() => host.restoreDraft(id, { ...request, draftRevision: changed.revision }), /修订/);
  assert.equal(host.readDraft(id).draft, '主进程刚保存的内容');
});

test('A03 a resumed Personal question is never an editable draft, even with a forged UI request', (t) => {
  const { host, catalog, s, id, request } = setup(t, {}, true);
  host.extension.personalFeedback = () => ({
    quietRequests: new Set(),
    reports: [],
    resumedRequests: new Map([[requestId, 'visible-original']]),
  });
  assert.equal(host.view(id).queue[0].resumedQuestion, true);
  assert.throws(() => host.restoreDraft(id, { ...request, queueRevision: 0 }), /面板续接/);
  assert.equal(s.draft, '原草稿');
  assert.equal(catalog.queue(id).length, 1);
  host.dequeue(id, requestId);
  assert.equal(catalog.queue(id).length, 0);
  assert.equal(s.draft, '原草稿');
});

test('A03 archival, running, managed and internal commands cannot be promoted to drafts', (t) => {
  const { host, catalog, s, id, request } = setup(t);
  s.archived = true;
  assert.throws(() => host.restoreDraft(id, request), /原会话/);
  s.archived = false;
  s.status = 'running';
  assert.throws(() => host.restoreDraft(id, request), /停止/);
  s.status = 'interrupted';
  host.extension.managed = () => true;
  assert.throws(() => host.restoreDraft(id, request), /原会话/);
  host.extension.managed = () => false;
  catalog.db.prepare('INSERT INTO assistant_events VALUES(?,?,NULL)').run(requestId, id);
  assert.throws(() => host.restoreDraft(id, request), /修订/);
  assert.equal(catalog.queue(id).length, 1);
});

test('A03 legacy missing path stays missing, no host grants can be minted by a renderer', (t) => {
  const { host, s, id, request } = setup(t, { attachments: ['stale-path'], replyTo: undefined, text: '' });
  const snapshot = host.restoreDraft(id, { ...request, draft: '' });
  assert.equal(snapshot.missing, 1);
  assert.deepEqual(snapshot.attachments, []);
  assert.equal(s.permission, 'ask');
  assert.equal(canArchiveStorageSession(host.describe(s)), false);
  assert.throws(
    () =>
      host.saveDraft(id, {
        editId: 'extra',
        revision: snapshot.revision,
        draft: 'text',
        retain: { attachments: [token], quote: false },
      }),
    /附件/,
  );
  const cleared = host.saveDraft(id, {
    editId: 'clear',
    revision: snapshot.revision,
    draft: 'text',
    retain: { attachments: [], quote: false, clearMissing: true },
  });
  assert.equal(cleared.missing, 0);
  assert.equal(s.draftRestore, undefined);
});

test('A03 double click issues one IPC, intervening edits merge and persist even after a lost reply', async (t) => {
  const { host, id, catalog } = setup(t);
  const item = catalog.queue(id)[0];
  let calls = 0,
    reads = 0;
  let cache: PendingDraft | undefined;
  const updates: string[] = [];
  let unblock!: () => void;
  const blocked = new Promise<void>((resolve) => {
    unblock = resolve;
  });
  const bridge: Pick<Bridge, 'restoreDraft' | 'saveDraft' | 'readDraft'> = {
    async restoreDraft(id, input) {
      calls++;
      host.restoreDraft(id, input);
      await blocked;
      throw Error('reply lost');
    },
    async readDraft(id, opId) {
      reads++;
      return host.readDraft(id, opId);
    },
    async saveDraft(id, input) {
      return host.saveDraft(id, input);
    },
  };
  const buffer = new DraftBuffer(
    bridge,
    id,
    {
      cache(pending) {
        cache = pending;
      },
      update(_, state) {
        if (state.message) updates.push(state.message);
      },
      error(e) {
        throw e;
      },
    },
    undefined,
    host.readDraft(id),
  );
  t.after(() => buffer.close());
  buffer.edit('未保存的文字');
  const promise = buffer.restore(item);
  await buffer.restore(item);
  assert.equal(calls, 1);
  buffer.edit('取回中继续输入');
  const committed = host.readDraft(id);
  assert.equal(mergeDraftCache(committed, cache), '取回中继续输入\n\n取回正文');
  unblock();
  await promise;
  assert.equal(reads, 1);
  assert.equal(buffer.text, '取回中继续输入\n\n取回正文');
  assert.match(updates.at(-1)!, /合并/);
  await buffer.flush();
  assert.equal(host.readDraft(id).draft, buffer.text);
  assert.equal(cache, undefined);
  assert.deepEqual(host.readDraft(id).attachments, [token]);
});

test('A03 stale caches never resurrect an older clear and identical queued text remains independent', () => {
  const remote: DraftSnapshot = {
    status: 'current',
    revision: 2,
    opId: 'my-op',
    draft: '同文\n\n同文',
    appendAt: 4,
    attachments: [],
    missing: 0,
  };
  assert.equal(mergeDraftCache(remote, { text: '同文', revision: 1, opId: 'my-op' }), remote.draft);
  assert.equal(mergeDraftCache(remote, { text: '陈旧', revision: 1, opId: 'other' }), remote.draft);
  assert.equal(mergeDraftCache({ ...remote, draft: '', revision: 3 }, pendingDraft('旧缓存')), '');
  assert.equal(
    mergeDraftCache(
      { ...remote, draft: '新稿', editId: 'previous' },
      { text: '新稿再编辑', revision: 1, writing: 'previous' },
    ),
    '新稿再编辑',
  );
  assert.equal(mergeDraftCache({ ...remote, revision: 0 }, pendingDraft('存量草稿')), '存量草稿');
});

test('A03 consumption between verifying a reference and committing wins without an orphan restore', (t) => {
  const { host, catalog, id, request } = setup(t);
  const verify = host.recoverDraftMaterials.bind(host);
  Object.assign(host, {
    recoverDraftMaterials(_s: unknown, item: QueueItem) {
      catalog.mark(requestId, id, 'consumed');
      return verify(_s, item);
    },
  });
  assert.throws(() => host.restoreDraft(id, request), /修订/);
  assert.equal(host.readDraft(id, request.opId).status, 'unknown');
  assert.equal(host.readDraft(id).draft, '原草稿');
  assert.equal(catalog.db.prepare('SELECT state FROM commands WHERE id=?').get(requestId)?.state, 'consumed');
});

test('A03 user typing over an expired attachment keeps the missing-material warning until acknowledgement', async (t) => {
  const { host, id, request } = setup(t);
  const initial = host.restoreDraft(id, request);
  const bridge: Pick<Bridge, 'restoreDraft' | 'saveDraft' | 'readDraft'> = {
    async restoreDraft(id, input) {
      return host.restoreDraft(id, input);
    },
    async readDraft(id, opId) {
      return host.readDraft(id, opId);
    },
    async saveDraft(id, input) {
      return host.saveDraft(id, input);
    },
  };
  let missing: number | undefined;
  const buffer = new DraftBuffer(
    bridge,
    id,
    {
      cache() {},
      update(_, state) {
        missing = state.missing;
      },
      error(e) {
        throw e;
      },
    },
    undefined,
    initial,
  );
  t.after(() => buffer.close());
  Object.assign(host, {
    recoverDraftMaterials(_s: unknown, item: QueueItem) {
      return { attachments: [], replyTo: item.replyTo, missing: item.attachments.length };
    },
  });
  buffer.edit('刚输入的内容');
  await buffer.flush();
  assert.equal(missing, 1);
  assert.equal(host.readDraft(id).missing, 1);
  assert.deepEqual(host.readDraft(id).replyTo, quote);
  assert.deepEqual(host.readDraft(id).attachments, []);
  buffer.edit('改过的内容');
  await buffer.flush();
  assert.equal(host.readDraft(id).missing, 1);
  buffer.retainMaterials([], true, true);
  await buffer.flush();
  assert.equal(host.readDraft(id).missing, 0);
  assert.equal(host.readDraft(id).draft, '改过的内容');
});

test('A03 lost debounce reply is reconciled before a restore and an expired owner cannot receive the response', async (t) => {
  const { host, id, catalog } = setup(t, { attachments: [], replyTo: undefined });
  const item = catalog.queue(id)[0];
  let releaseWrite!: () => void;
  let releaseRestore!: () => void;
  const writing = new Promise<void>((r) => {
    releaseWrite = r;
  });
  const restoring = new Promise<void>((r) => {
    releaseRestore = r;
  });
  let calls = 0;
  const bridge: Pick<Bridge, 'restoreDraft' | 'saveDraft' | 'readDraft'> = {
    async restoreDraft(id, input) {
      calls++;
      const result = host.restoreDraft(id, input);
      await restoring;
      return result;
    },
    async readDraft(id, opId) {
      return host.readDraft(id, opId);
    },
    async saveDraft(id, input) {
      const result = host.saveDraft(id, input);
      await writing;
      return result;
    },
  };
  let pending: PendingDraft | undefined, shown: string | undefined;
  const buffer = new DraftBuffer(
    bridge,
    id,
    {
      cache(record) {
        pending = record;
      },
      update(text) {
        shown = text;
      },
      error(e) {
        throw e;
      },
    },
    undefined,
    host.readDraft(id),
  );
  t.after(() => buffer.close());
  buffer.edit('first');
  const save = buffer.flush();
  buffer.edit('second');
  assert.equal(mergeDraftCache(host.readDraft(id), pending), 'second');
  const restore = buffer.restore(item);
  assert.equal(calls, 0);
  releaseWrite();
  await save;
  assert.equal(calls, 1);
  assert.equal(host.readDraft(id).draft, 'second\n\n取回正文');
  buffer.close();
  catalog.forget(id);
  releaseRestore();
  await restore;
  assert.equal(shown, 'second');
  assert.equal(catalog.sessions.has(id), false);
});

test('取回完整会话引用只保留本人的问题，提示重新选择来源', t => {
  const {host, id, request} = setup(t, {
    text: '请概括〔会话1〕', conversationReference:true, attachments:[], replyTo: undefined,
  });
  const result = host.restoreDraft(id, request);
  assert.equal(result.missing, 1);
  assert.equal(result.draft, '未保存内容\n\n请概括〔会话1〕');
  assert.deepEqual(host.readDraft(id, request.opId), result);
});
