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
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'friend-progress-')));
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
    view: (id: string) => ({ messages: views.get(id) ?? [], pending: [] }),
    reportChildren: (ownerId: string, context: string) => {
      const owner = catalog.get(ownerId);
      owner.status = 'starting';
      owner.error = undefined;
      catalog.save(owner);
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
  return { catalog, reports, delivered, rows, session, status, command, link, view, final };
}

test('progress reports unclaimed receipt state read-only and rejects stale entries', async (t) => {
  const f = fixture(t);
  const owner = f.session();
  f.status(owner, 'running');
  f.command(owner, 'owner-request');
  const done = f.session(owner);
  const running = f.session(owner);
  const waiting = f.session(owner);
  f.command(done, 'done-request');
  f.command(running, 'running-request');
  f.command(waiting, 'waiting-request');
  f.reports.track(owner, done, 'done-request');
  f.reports.track(owner, running, 'running-request');
  f.reports.track(owner, waiting, 'waiting-request');
  f.link(owner, done, 'idle', 'done-entry');
  f.link(owner, running, null, null);
  f.link(owner, waiting, null, null);
  f.status(done, 'idle');
  f.status(running, 'running');
  f.status(waiting, 'waiting');
  f.view(done, f.final('done-entry', 'done'));

  assert.equal(f.reports.progress(owner.id, done.id), 'ready');
  assert.equal(f.reports.progress(owner.id, running.id), 'running');
  assert.equal(f.reports.progress(owner.id, waiting.id), 'pending');
  assert.equal(f.rows(), 3, 'progress never claims or deletes a receipt');

  f.link(owner, waiting, 'expired', null);
  assert.equal(f.reports.progress(owner.id, waiting.id), undefined);
  f.link(owner, waiting, null, null);
  waiting.archived = true;
  f.catalog.save(waiting);
  assert.equal(f.reports.progress(owner.id, waiting.id), undefined);

  f.view(done, f.final('other-entry', 'stale'));
  assert.equal(f.reports.progress(owner.id, done.id), undefined);
  f.reports.consume(owner.id, done.id);
  assert.equal(f.reports.progress(owner.id, done.id), undefined);

  f.command(running, 'running-next');
  assert.equal(f.reports.progress(owner.id, running.id), undefined);
});

test('a long task failure is reported even with an unrelated stale receipt row', async (t) => {
  const f = fixture(t);
  const owner = f.session();
  f.status(owner, 'running');
  f.command(owner, 'owner-request');
  const failed = f.session(owner);
  const stale = f.session(owner);
  f.command(failed, 'failed-request');
  f.command(stale, 'stale-request');
  f.reports.track(owner, failed, 'failed-request');
  f.reports.track(owner, stale, 'stale-request');
  f.link(owner, failed, 'failed', null);
  f.link(owner, stale, 'failed', null);
  f.status(failed, 'failed');
  f.status(stale, 'failed');
  f.catalog.db.prepare('UPDATE pi_child_reports SET turn=? WHERE child=?').run('old-turn', stale.id);
  f.status(owner, 'idle');

  f.reports.settled(owner);
  await setImmediate();
  assert.equal(f.delivered.length, 1);
  assert.deepEqual(JSON.parse(f.delivered[0]), [{ id: failed.id, status: 'failed' }]);
  assert.equal(f.rows(), 0);
  assert.equal(f.reports.progress(owner.id, failed.id), undefined, 'reported receipts are consumed');
});
