import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { PiCatalog, type StoredSession } from '../src/pi/catalog';
import { ChildReports } from '../src/pi/child-reports';
import type { PiHost } from '../src/pi/host';
import type { Message, Settings } from '../src/pi/shared';

type Status = 'idle' | 'starting' | 'running' | 'waiting' | 'interrupted' | 'failed';

function fixture(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'friend-reports-')));
  const catalog = new PiCatalog(root);
  const workspace = join(root, 'project');
  mkdirSync(workspace);
  const settings: Settings = {
    permission: 'ask',
    defaultMode: 'followUp',
    desktop: {},
    webProvider: 'duckduckgo',
    webConfigured: false,
    profiles: [{ id: 'p', model: 'model', active: true, locked: false, baseUrl: 'https://test.invalid' }],
  };
  catalog.db.exec(
    'CREATE TABLE pi_delegations(owner TEXT NOT NULL, child TEXT PRIMARY KEY, status TEXT, entry TEXT) STRICT',
  );
  const views = new Map<string, Message[]>();
  const delivered: string[] = [];
  let serial = 0;
  const host = {
    catalog,
    config: { get: () => settings },
    extension: {},
    stopping: () => false,
    pending: () => [],
    view: (id: string) => ({ messages: views.get(id) ?? [] }),
    reportChildren: (ownerId: string, context: string) => {
      const owner = catalog.get(ownerId);
      owner.status = 'starting';
      owner.error = undefined;
      catalog.save(owner);
      // Mirror host.reportChildren: ephemeral internal admission in one transaction.
      catalog.admit(
        owner,
        { id: 'report-' + ++serial, text: '[Friend]', attachments: [], mode: 'followUp', status: 'queued' },
        true,
        true,
      );
      delivered.push(context);
    },
  } as unknown as PiHost;
  const reports = new ChildReports(host, () => false);
  t.after(() => {
    reports.close();
    catalog.close();
    rmSync(root, { recursive: true, force: true });
  });
  const session = (parent?: StoredSession) =>
    catalog.create(settings, {
      workspace: realpathSync.native(workspace),
      ...(parent && { parentId: parent.id }),
    });
  const status = (s: StoredSession, value: Status) => {
    s.status = value;
    catalog.save(s);
  };
  const command = (s: StoredSession, id: string) => {
    // Consumed commands no longer carry a queued payload.
    catalog.db.prepare('INSERT INTO commands VALUES(?,?,?,?,?)').run(id, s.id, Date.now(), 'consumed', null);
  };
  const link = (owner: StoredSession, child: StoredSession, value: string | null, entry: string | null) => {
    catalog.db
      .prepare('INSERT OR REPLACE INTO pi_delegations VALUES(?,?,?,?)')
      .run(owner.id, child.id, value, entry);
  };
  const final = (entryId: string, text: string): Message => ({
    id: entryId,
    entryId,
    role: 'assistant',
    text,
    at: 1,
    finalAnswer: true,
  });
  const view = (s: StoredSession, message: Message) => views.set(s.id, [message]);
  const rows = () => Number(catalog.db.prepare('SELECT count(*) AS n FROM pi_child_reports').get()?.n);
  return {
    root,
    catalog,
    host,
    reports,
    delivered,
    rows,
    session,
    status,
    command,
    link,
    view,
    final,
    open: () => new ChildReports(host, () => false),
  };
}

test('parallel children report failure and interruption together and wait for an active sibling', async (t) => {
  const f = fixture(t);
  const owner = f.session();
  f.status(owner, 'running');
  f.command(owner, 'owner-request');
  const failed = f.session(owner);
  const aborted = f.session(owner);
  f.command(failed, 'failed-request');
  f.command(aborted, 'aborted-request');
  f.reports.track(owner, failed, 'failed-request');
  f.reports.track(owner, aborted, 'aborted-request');
  f.status(owner, 'idle');
  f.status(failed, 'failed');
  f.status(aborted, 'running');
  f.link(owner, failed, 'failed', null);
  f.link(owner, aborted, null, null);
  f.reports.settled(owner);
  await setImmediate();
  assert.equal(f.delivered.length, 0, 'an active sibling delays the batch instead of dropping it');
  assert.equal(f.rows(), 2);
  f.status(aborted, 'interrupted');
  f.link(owner, aborted, 'interrupted', null);
  f.reports.settled(aborted);
  await setImmediate();
  assert.equal(f.delivered.length, 1);
  assert.deepEqual(JSON.parse(f.delivered[0]), [
    { id: failed.id, status: 'failed' },
    { id: aborted.id, status: 'interrupted' },
  ]);
  assert.equal(f.rows(), 0);
});

test('a late result received while the owner is waiting is kept and reported after it settles', async (t) => {
  const f = fixture(t);
  const owner = f.session();
  f.status(owner, 'running');
  f.command(owner, 'owner-request');
  const child = f.session(owner);
  f.command(child, 'child-request');
  f.reports.track(owner, child, 'child-request');
  f.status(owner, 'waiting');
  f.status(child, 'idle');
  f.link(owner, child, 'idle', 'late-entry');
  f.view(child, f.final('late-entry', 'late result'));
  f.reports.settled(child);
  await setImmediate();
  assert.equal(f.delivered.length, 0, 'never inject a report into a waiting or running turn');
  assert.equal(f.rows(), 1);
  f.status(owner, 'idle');
  f.reports.settled(owner);
  await setImmediate();
  assert.equal(f.delivered.length, 1);
  assert.deepEqual(JSON.parse(f.delivered[0]), [
    { id: child.id, status: 'idle', entryId: 'late-entry', summary: 'late result', truncated: false },
  ]);
  assert.equal(f.rows(), 0);
});

test('a child internal report keeps the parent unread binding and reports the latest reply', async (t) => {
  const f = fixture(t);
  const owner = f.session();
  const child = f.session(owner);
  f.status(owner, 'running');
  f.command(owner, 'owner-request');
  f.command(child, 'child-request');
  f.reports.track(owner, child, 'child-request');
  f.link(owner, child, 'idle', 'old-entry');
  f.status(child, 'idle');
  f.view(child, f.final('old-entry', 'old'));
  // The child consumes an ephemeral grandchild report; this is not a new assignment.
  f.catalog.admit(
    child,
    { id: 'child-report', text: '[Friend]', attachments: [], mode: 'followUp', status: 'queued' },
    true,
    true,
  );
  assert.equal(f.rows(), 1);
  f.status(child, 'idle');
  f.link(owner, child, 'idle', 'new-entry');
  f.view(child, f.final('new-entry', 'new final'));
  f.status(owner, 'idle');
  f.reports.settled(child);
  await setImmediate();
  assert.equal(f.delivered.length, 1);
  assert.deepEqual(JSON.parse(f.delivered[0]), [
    { id: child.id, status: 'idle', entryId: 'new-entry', summary: 'new final', truncated: false },
  ]);
  assert.equal(f.rows(), 0);
});

test('nested unread reports recover once and the parent keeps its frozen child summary', async (t) => {
  const f = fixture(t);
  const parent = f.session();
  const child = f.session(parent);
  const grandchild = f.session(child);
  f.status(parent, 'running');
  f.status(child, 'running');
  f.command(parent, 'parent-request');
  f.command(child, 'child-request');
  f.command(grandchild, 'grand-request');
  // Insert the descendant binding first to exercise recovery ordering.
  f.reports.track(child, grandchild, 'grand-request');
  f.reports.track(parent, child, 'child-request');
  f.link(parent, child, 'idle', 'child-entry');
  f.link(child, grandchild, 'idle', 'grand-entry');
  f.status(child, 'idle');
  f.status(grandchild, 'idle');
  f.status(parent, 'idle');
  f.view(grandchild, f.final('grand-entry', 'grand done'));
  f.view(child, f.final('child-entry', 'child done'));
  child.file = join(f.root, 'child.jsonl');
  child.piSessionId = 'child-pi';
  child.lastReplyId = 'child-entry';
  f.catalog.save(child);
  parent.file = join(f.root, 'parent.jsonl');
  parent.piSessionId = 'parent-pi';
  parent.lastReplyId = 'parent-final';
  f.catalog.save(parent);
  f.view(parent, f.final('parent-final', 'parent done'));
  const recovered = f.open();
  t.after(() => recovered.close());
  await setImmediate();
  assert.equal(f.delivered.length, 1);
  assert.deepEqual(JSON.parse(f.delivered[0]), [
    { id: grandchild.id, status: 'idle', entryId: 'grand-entry', summary: 'grand done', truncated: false },
  ]);
  // The child's own report woke it; the parent waits for that turn, then reports its latest reply.
  assert.equal(f.rows(), 1);
  f.link(parent, child, 'idle', 'child-next');
  f.status(child, 'idle');
  f.view(child, f.final('child-next', 'child final'));
  f.reports.settled(child);
  await setImmediate();
  assert.equal(f.delivered.length, 2);
  assert.deepEqual(JSON.parse(f.delivered[1]), [
    { id: child.id, status: 'idle', entryId: 'child-next', summary: 'child final', truncated: false },
  ]);
  assert.equal(f.rows(), 0);
});

test('restart deduplicates delivered batches, resumes only unread children and shares summary budget', async (t) => {
  const f = fixture(t);
  const owner = f.session();
  f.status(owner, 'running');
  f.command(owner, 'owner-request');
  const children = [f.session(owner), f.session(owner), f.session(owner), f.session(owner)];
  children.forEach((child, index) => {
    f.command(child, 'request-' + index);
    f.reports.track(owner, child, 'request-' + index);
  });
  const [done, ...stale] = children;
  f.link(owner, done, 'idle', 'done-entry');
  f.status(done, 'idle');
  for (const child of stale) f.status(child, 'failed');
  f.view(done, f.final('done-entry', 'x'.repeat(5500)));
  f.status(owner, 'idle');
  owner.file = join(f.root, 'owner.jsonl');
  owner.piSessionId = 'owner-pi';
  owner.lastReplyId = 'owner-final';
  f.catalog.save(owner);
  f.view(owner, f.final('owner-final', 'done'));
  const recovered = f.open();
  t.after(() => recovered.close());
  await setImmediate();
  assert.equal(f.delivered.length, 1);
  assert.deepEqual(JSON.parse(f.delivered[0]), [
    { id: done.id, status: 'idle', entryId: 'done-entry', summary: 'x'.repeat(5500), truncated: false },
  ]);
  assert.equal(f.rows(), 0);
  const again = f.open();
  t.after(() => again.close());
  await setImmediate();
  assert.equal(f.delivered.length, 1);
});

test('stopped or interrupted owners are cancelled without being woken', async (t) => {
  const f = fixture(t);
  const owner = f.session();
  f.status(owner, 'running');
  f.command(owner, 'owner-request');
  const child = f.session(owner);
  f.command(child, 'child-request');
  f.reports.track(owner, child, 'child-request');
  f.link(owner, child, 'failed', null);
  f.status(child, 'failed');
  f.status(owner, 'interrupted');
  owner.error = '已停止';
  f.catalog.save(owner);
  f.reports.settled(owner);
  await setImmediate();
  assert.equal(f.delivered.length, 0);
  assert.equal(f.rows(), 0);

  const other = f.session();
  f.status(other, 'running');
  f.command(other, 'other-request');
  const late = f.session(other);
  f.command(late, 'late-request');
  f.reports.track(other, late, 'late-request');
  f.link(other, late, 'idle', 'late-entry');
  f.status(late, 'idle');
  f.view(late, f.final('late-entry', 'must not wake'));
  f.status(other, 'interrupted');
  other.error = '已停止';
  f.catalog.save(other);
  other.file = join(f.root, 'other.jsonl');
  other.piSessionId = 'other-pi';
  other.lastReplyId = 'other-final';
  f.catalog.save(other);
  const reopened = f.open();
  t.after(() => reopened.close());
  await setImmediate();
  assert.equal(f.delivered.length, 0);
  assert.equal(f.rows(), 0);
});
