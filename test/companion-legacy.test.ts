import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { PiHost } from '../src/pi/host';
import { Manager, type Assignment } from '../src/pi/manager';
import { MatterStore } from '../src/pi/matter-store';
import { PersonalDeliveryStore } from '../src/pi/personal-delivery';
import { PiSchedule } from '../src/pi/schedule';
import type { Settings } from '../src/pi/shared';

function fixture(t: TestContext) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'friend-companion-legacy-')));
  const workspace = join(base, 'project');
  mkdirSync(workspace);
  const projectFile = join(workspace, 'report.txt');
  writeFileSync(projectFile, 'verified Work result');
  const settings: Settings = {
    profiles: [{ id: 'fixture', model: 'fixture', active: true, baseUrl: '', locked: false }],
    permission: 'ask', defaultMode: 'steer', webProvider: 'duckduckgo', webConfigured: false,
  };
  const host = new PiHost(join(base, 'profile'), '', {
    get: () => settings,
    model: () => { throw Error('unexpected model invocation'); },
    web: () => ({ provider: 'duckduckgo' }),
  }, () => {});
  const { catalog } = host;
  const owner = host.create({ kind: 'assistant', title: '个人助理' });
  const schedule = new PiSchedule(catalog.db);
  const db = catalog.db;
  db.exec('CREATE TABLE assignments(id TEXT PRIMARY KEY, data TEXT NOT NULL) STRICT');
  const seed = (matterId = randomUUID()) => {
    const id = randomUUID();
    const work = host.create({ kind: 'task', taskId: id, title: 'Original Work', workspace });
    const task: Assignment = {
      id, matterId, delegationId: randomUUID(), sessionId: work.id, workspace, topic: '旧派工', title: '核验报告',
      goal: '合成事项目标', created: 10, updated: 20, status: 'done', summary: '已核验',
      takeover: false, revisions: 0, authority: 0, files: [{path: 'report.txt', sessionId: work.id, at: 19}], runs: [],
    };
    db.prepare('INSERT INTO assignments VALUES(?,?)').run(id, JSON.stringify(task));
    return { task, work };
  };
  let manager: Manager;
  const start = () => manager = new Manager(host, schedule);
  t.after(async () => {
    manager?.close();
    await host.close();
    rmSync(base, { recursive: true, force: true });
  });
  return { base, host, catalog, db, owner, schedule, projectFile, seed, start };
}

test('retains an assignment-only matter and report, then removes Personal records without touching Work', t => {
  const { host, catalog, db, owner, projectFile, seed, start, schedule } = fixture(t);
  const { task, work } = seed();
  const manager = start();
  const reports = new PersonalDeliveryStore(db);
  reports.publish(owner.id, task.delegationId, 30, [{taskId: task.id, matterId: task.matterId, sessionId: work.id,
    runId: randomUUID(), title: task.title, summary: task.summary, files: task.files, readSources: []}]);
  schedule.set(task.id, { kind: 'interval', everyMinutes: 15 });
  const initial = manager.companionLegacyMatters(owner.id);
  assert.equal(initial.matters.length, 0);
  assert.deepEqual(initial.tasks.map(row => row.matterId), [task.matterId]);
  assert.equal(initial.reports[0].items[0].files[0].sessionId, work.id);
  assert.deepEqual(manager.companionLegacyMatterInventory(owner.id), [{ id: task.matterId, at: 30, created: 10 }]);
  assert.throws(() => manager.companionLegacyMatters(work.id), /助理已变化/);
  db.prepare('INSERT INTO external_calls VALUES(?,?,?,?,?)').run('unknown', work.id, 'call', 'fixture', 31);
  assert.match(manager.companionDataBlocked(owner.id, [task.matterId], false) ?? '', /待核实/);
  assert.throws(() => manager.removeCompanionData(owner.id, [task.matterId], false), /待核实/);
  assert.ok(reports.hasReport(owner.id, task.delegationId));
  db.prepare('DELETE FROM external_calls WHERE id=?').run('unknown');
  assert.equal(manager.companionDataBlocked(owner.id, [task.matterId], false), undefined);

  const complete = catalog.atomic(() => manager.removeCompanionData(owner.id, [task.matterId], false));
  complete();
  assert.equal(manager.id, owner.id);
  assert.deepEqual(manager.companionLegacyMatterInventory(owner.id), []);
  assert.equal(reports.hasReport(owner.id, task.delegationId), false);
  assert.equal(schedule.describe(task.id), undefined);
  assert.equal(db.prepare('SELECT id FROM assignments WHERE id=?').get(task.id), undefined);
  assert.equal(host.catalog.get(work.id).kind, 'chat');
  assert.equal(host.catalog.get(work.id).taskId, undefined);
  assert.equal(host.catalog.get(work.id).privateAssignmentHistory, undefined);
  assert.equal(readFileSync(projectFile, 'utf8'), 'verified Work result');
});

test('cleans frozen copies only after commit and refuses a substituted parent directory', t => {
  const { host, base, catalog, owner, projectFile, start } = fixture(t);
  const manager = start();
  const matterId = manager.createMatter({ type: 'createMatter', id: owner.id, requestId: randomUUID(),
    title: '旧事项', goal: '核对原件', files: [projectFile], projects: [], dispatch: false });
  const copyPath = manager.matterFile(matterId, 0);
  const folder = dirname(copyPath);
  const moved = join(base, 'moved-copy');
  renameSync(folder, moved);
  symlinkSync(dirname(projectFile), folder);
  assert.match(manager.companionDataBlocked(owner.id, [matterId], false) ?? '', /资料目录已变化/);
  assert.throws(() => manager.removeCompanionData(owner.id, [matterId], false), /资料目录已变化/);
  rmSync(folder);
  renameSync(moved, folder);

  assert.throws(() => catalog.atomic(() => {
    manager.removeCompanionData(owner.id, [matterId], false);
    throw Error('rollback');
  }), /rollback/);
  assert.equal(readFileSync(copyPath, 'utf8'), 'verified Work result');
  assert.equal(manager.matterFile(matterId, 0), copyPath);
  catalog.atomic(() => manager.removeCompanionData(owner.id, [matterId], false))();
  assert.equal(existsSync(copyPath), false);
  assert.equal(existsSync(folder), false);
  assert.equal(readFileSync(projectFile, 'utf8'), 'verified Work result');
  assert.equal(host.catalog.get(owner.id).kind, 'assistant');
});

test('full clear preserves Personal identity and leaves another owner’s records intact', t => {
  const { host, catalog, db, owner, start } = fixture(t);
  const manager = start();
  const other = host.create({ kind: 'assistant', title: '另一助理' });
  const store = new MatterStore(catalog, host.materials);
  const created = (id: string) => store.create({ type: 'createMatter', id, requestId: randomUUID(),
    title: '相同标题', goal: '', files: [], projects: [], dispatch: false });
  const matchingTitle = created(other.id);
  created(owner.id);
  db.prepare('INSERT INTO doro_secretary VALUES(?,?)')
    .run(owner.id, JSON.stringify({watches: [], items: [{delivery: 'uncertain'}]}));
  assert.match(manager.companionDataBlocked(owner.id, [], true) ?? '', /待核实/);
  db.prepare('DELETE FROM doro_secretary WHERE owner=?').run(owner.id);
  catalog.atomic(() => manager.removeCompanionData(owner.id, [], true))();
  assert.equal(manager.id, owner.id);
  assert.equal(catalog.get(owner.id), owner);
  assert.deepEqual(store.list(owner.id), []);
  assert.deepEqual(store.list(other.id).map(row => row.id), [matchingTitle.id]);
});

test('chat-only Send carries a Companion reference without a Work scope, project context or dispatch', t => {
  const { host, db, owner, seed, start } = fixture(t);
  const { task, work } = seed();
  const manager = start();
  t.mock.method(host, 'companionModelAllowed', (...[, , classes]: Parameters<PiHost['companionModelAllowed']>) =>
    !classes.includes('apps'));
  const sends: Parameters<PiHost['send']>[] = [];
  t.mock.method(host, 'send', (...args: Parameters<PiHost['send']>) => {
    sends.push(args);
    return args[0].requestId ?? randomUUID();
  });
  const requestId = randomUUID();
  const ref = {kind: 'preparation', id: randomUUID(), version: 3} as const;
  manager.input({ type: 'send', id: owner.id, requestId, text: '这份准备有什么结论？', personalChat: true, companionRef: ref });
  assert.equal(sends.length, 1);
  assert.deepEqual(sends[0][0].companionRef, ref);
  assert.equal(sends[0][0].text, '这份准备有什么结论？');
  assert.doesNotMatch(sends[0][1] ?? '', /旧派工|核验报告|recentTasks|projectAccess/);
  assert.equal(sends[0][3], undefined);
  assert.deepEqual(sends[0][8], []);
  const stored = db.prepare('SELECT data FROM pi_project_requests WHERE id=?').get(requestId);
  assert.ok(stored && typeof stored.data === 'string');
  assert.doesNotMatch(stored.data, /companionRef|referenceMatterId|defaultPath/);
  assert.throws(() => manager.input({ type: 'send', id: work.id, requestId: randomUUID(),
    text: '伪造引用', companionRef: ref }), /主对话/);
  assert.throws(() => manager.input({ type: 'send', id: owner.id, requestId: randomUUID(),
    text: '引用旧 Work', taskId: task.id }), /外部模型/);
  assert.equal(sends.length, 1);
});
