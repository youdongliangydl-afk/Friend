import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test, { type TestContext } from 'node:test';
import { Coordinator } from '../src/pi/coordinator';
import type { DesktopActions } from '../src/pi/desktop-actions';
import { PiHost } from '../src/pi/host';
import type { MatterMaterial } from '../src/pi/matter-store';
import type { OpenAIConfig } from '../src/pi/model-config';
import type { Action, Message, Settings } from '../src/pi/shared';

type Create = Extract<Action, { type: 'createMatter' }>;
type Send = Extract<Action, { type: 'send' }>;
const interval = { kind: 'interval', everyMinutes: 5 };
const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGD4DwABBAEAX+XDSwAAAABJRU5ErkJggg==',
  'base64',
);

function fixture(t: TestContext, connect?: (base: string) => { worker: string; config: OpenAIConfig }) {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), 'friend-matter-')));
  const root = join(base, 'app');
  const connection = connect?.(base);
  const project = (name: string) => {
    const path = join(base, name);
    mkdirSync(path, { recursive: true });
    return path;
  };
  const p1 = project('project-one'),
    p2 = project('project-two'),
    p3 = project('project-three');
  const settings: Settings = {
    profiles: [
      {
        id: 'fixture',
        active: true,
        locked: false,
        model: connection?.config.model ?? 'fixture',
        baseUrl: connection?.config.baseUrl ?? '',
      },
    ],
    permission: 'ask',
    defaultMode: 'steer',
    webProvider: 'duckduckgo',
    webConfigured: false,
  };
  let host: PiHost, coordinator: Coordinator;
  let mocked = false,
    current: string | undefined,
    currentText: string | undefined;
  let failSend: 'before' | 'after' | undefined;
  const admitted: {
    input: Send;
    materials?: readonly MatterMaterial[];
    context?: string;
    reference?: Message['taskReference'];
  }[] = [];
  function mockAdmissions() {
    mocked = true;
    host.currentInput = () => currentText;
    host.currentRequestId = () => current;
    host.send = (input, context, internal, reference, materials) => {
      const s = host.catalog.get(input.id),
        id = input.requestId ?? randomUUID();
      if (host.catalog.has(id, s.id)) return id;
      if (failSend === 'before') throw Error('fixture pre-admission failure');
      s.status = 'starting';
      host.catalog.admit(
        s,
        {
          id,
          text: input.text,
          attachments: input.attachments ?? [],
          mode: input.mode ?? 'steer',
          status: 'queued',
        },
        internal,
      );
      admitted.push({ input: { ...input, requestId: id }, context, reference, materials });
      if (failSend === 'after') {
        host.catalog.interrupted(s.id);
        s.status = 'interrupted';
        host.catalog.save(s);
        throw Error('fixture uncertain transport');
      }
      return id;
    };
  }
  function open() {
    host = new PiHost(
      root,
      connection?.worker ?? '',
      {
        get: () => settings,
        model: () => {
          if (!connection) throw Error('Unexpected real model request');
          return connection.config;
        },
        web: () => ({ provider: 'duckduckgo' }),
      },
      () => {},
    );
    coordinator = new Coordinator(host, {
      tools: () => [],
      call: async () => {
        throw Error('unexpected browser request');
      },
    } as unknown as DesktopActions);
    if (mocked) mockAdmissions();
    coordinator.manager.ensure();
  }
  open();
  t.after(async () => {
    coordinator.close();
    await host.close();
    rmSync(base, { recursive: true, force: true });
  });
  return {
    base,
    root,
    p1,
    p2,
    p3,
    project,
    settings,
    admitted,
    mockAdmissions,
    get host() {
      return host;
    },
    get coordinator() {
      return coordinator;
    },
    get manager() {
      return coordinator.manager;
    },
    get owner() {
      return host.catalog.get(coordinator.manager.ensure());
    },
    action(overrides: Partial<Create> = {}): Create {
      return {
        type: 'createMatter',
        id: coordinator.manager.ensure(),
        title: '独立事项',
        goal: '',
        projects: [],
        files: [],
        requestId: randomUUID(),
        dispatch: false,
        ...overrides,
      };
    },
    record(id: string) {
      return coordinator.manager.listMatters().find((matter) => matter.id === id)!;
    },
    task(id: string) {
      return coordinator.manager.list().find((task) => task.id === id)!;
    },
    fail(point?: 'before' | 'after') {
      failSend = point;
    },
    consume(requestId: string) {
      const sid = coordinator.manager.ensure();
      const item = host.catalog.queue(sid).find((entry) => entry.id === requestId);
      assert.ok(item);
      current = requestId;
      currentText = item.text;
      host.catalog.mark(requestId, sid, 'consumed');
    },
    otherTurn(id?: string) {
      current = id;
      currentText = undefined;
    },
    async call(name: string, args: Record<string, unknown> = {}) {
      const owner = host.catalog.get(coordinator.manager.ensure());
      return coordinator.manager.call(owner, name, args, new AbortController().signal);
    },
    async taskCreate(args: Record<string, unknown> = {}) {
      return this.call(args.schedule ? 'task_schedule_new' : 'task_create', {
        title: 'Worker',
        topic: '独立事项',
        goal: '具体交付',
        ...args,
      }) as Promise<{ taskId: string; sessionId: string; matterId: string }>;
    },
    async restart() {
      coordinator.close();
      await host.close();
      current = currentText = undefined;
      open();
    },
  };
}

test('independent matter persists actual copied files and no fabricated task or assistant message', async (t) => {
  const f = fixture(t);
  const first = join(f.p1, 'notes.txt'),
    second = join(f.p2, 'NOTES.txt'),
    image = join(f.p2, 'image.png');
  const reservedName = 'attachments-' + randomUUID();
  const reservedFile = join(f.p1, reservedName);
  const original = Buffer.from('\uFEFF原文🌱\r\n');
  writeFileSync(first, original);
  writeFileSync(second, 'distinct content');
  writeFileSync(image, png);
  writeFileSync(reservedFile, 'valid attachment filename');
  f.owner.draft = '未发送的草稿';
  f.host.catalog.save(f.owner);
  const input = f.action({ projects: [f.p1, f.p2], files: [first, first, second, image, reservedFile] });
  const id = f.manager.createMatter(input),
    record = f.record(id);
  assert.equal(f.manager.createMatter(input), id);
  assert.deepEqual(record.projects, [f.p1, f.p2]);
  assert.equal(record.references.length, 4);
  assert.equal(new Set(record.references.map((ref) => ref.name.toLowerCase())).size, 4);
  assert.deepEqual(f.coordinator.snapshot().tasks, []);
  assert.equal(f.coordinator.snapshot().sessions.length, 1);
  assert.equal(f.owner.draft, '未发送的草稿');
  assert.deepEqual(f.host.catalog.queue(f.owner.id), []);
  const path = f.manager.matterFile(id, 0);
  assert.equal(dirname(path), join(f.root, 'matters', id));
  assert.deepEqual(readFileSync(path), original);
  assert.deepEqual(f.manager.matterPreview(id, 0), { name: 'notes.txt', text: original.toString('utf8') });
  assert.equal(f.manager.matterPreview(id, 2).image, 'data:image/png;base64,' + png.toString('base64'));
  assert.doesNotMatch(JSON.stringify(f.coordinator.snapshot().matters), /原文|sha256|sourceName/);
  writeFileSync(first, 'changed source later');
  rmSync(second);
  const orphan = join(f.root, 'matters', randomUUID());
  mkdirSync(orphan);
  await f.restart();
  assert.deepEqual(f.record(id), record);
  assert.deepEqual(readFileSync(f.manager.matterFile(id, 0)), original);
  assert.equal(readFileSync(f.manager.matterFile(id, 3), 'utf8'), 'valid attachment filename');
  assert.equal(existsSync(orphan), false);
  assert.equal(
    f.manager.createMatter(input),
    id,
    'retry uses existing copy even when original sources changed or disappeared',
  );
  assert.throws(() => f.manager.createMatter({ ...input, title: 'different' }), /请求编号/);
  assert.notEqual(f.manager.createMatter(f.action({ title: input.title })), id);
  const previous = f.owner.id;
  const replacement = await f.manager.reset(previous);
  assert.notEqual(previous, replacement);
  assert.deepEqual(f.manager.listMatters(), []);
  assert.equal(existsSync(join(f.root, 'matters')), false);
  assert.equal(readFileSync(first, 'utf8'), 'changed source later');
  assert.deepEqual(readFileSync(image), png);
  await f.restart();
  assert.deepEqual(f.manager.listMatters(), []);
});

test('matter admission and append enforce path, format, byte and count boundaries with file rollback', async (t) => {
  const f = fixture(t);
  const good = join(f.p1, 'good.txt'),
    binary = join(f.p1, 'binary.pdf'),
    secret = join(f.p1, '.env');
  const symlink = join(f.p2, 'symlink.txt'),
    linked = join(f.p2, 'hard.txt'),
    alias = join(f.base, 'alias');
  const giant = join(f.p1, 'giant.txt'),
    inline = join(f.p1, 'inline.txt');
  writeFileSync(good, 'good');
  writeFileSync(binary, '%PDF-unsupported');
  writeFileSync(secret, 'token');
  writeFileSync(giant, Buffer.alloc(10 * 1024 * 1024 + 1, 65));
  writeFileSync(inline, 'x'.repeat(96 * 1024 + 1));
  symlinkSync(good, symlink);
  symlinkSync(f.p1, alias);
  const hardOriginal = join(f.p2, 'hard-original.txt');
  writeFileSync(hardOriginal, 'linked');
  linkSync(hardOriginal, linked);
  for (const change of [
    { title: '' },
    { goal: 'x'.repeat(8001) },
    { files: Array(21).fill(good) },
    { projects: Array(21).fill(f.p1) },
    { projects: [alias] },
    { projects: [f.root] },
    { projects: [f.base] },
    { files: [f.p1] },
    { files: [symlink] },
    { files: [join(alias, basename(good))] },
    { files: [linked] },
    { files: [secret] },
    { files: [good, binary] },
    { files: [giant] },
    { files: [inline] },
  ])
    assert.throws(() => f.manager.createMatter(f.action(change)));
  assert.deepEqual(f.manager.listMatters(), []);
  assert.equal(existsSync(join(f.root, 'matters')), false);
  f.host.catalog.db.exec(
    "CREATE TRIGGER reject_matter BEFORE INSERT ON pi_matters BEGIN SELECT RAISE(ABORT,'fixture rollback'); END",
  );
  assert.throws(() => f.manager.createMatter(f.action({ files: [good] })), /fixture rollback/);
  assert.deepEqual(readdirSync(join(f.root, 'matters')), []);
  f.host.catalog.db.exec('DROP TRIGGER reject_matter');
  const id = f.manager.createMatter(f.action({ files: [good] }));
  const path = f.manager.matterFile(id, 0);
  const before = f.record(id);
  const next = join(f.p2, 'new.txt');
  writeFileSync(next, 'new input');
  f.host.catalog.db.exec(
    "CREATE TRIGGER reject_append BEFORE UPDATE ON pi_matters BEGIN SELECT RAISE(ABORT,'fixture rollback'); END",
  );
  assert.throws(
    () =>
      f.manager.updateMatter({
        type: 'updateMatter',
        id: f.owner.id,
        matterId: id,
        patch: { files: [next] },
      }),
    /fixture rollback/,
  );
  f.host.catalog.db.exec('DROP TRIGGER reject_append');
  assert.deepEqual(readdirSync(dirname(path)), [basename(path)]);
  assert.deepEqual(f.record(id), before);
  assert.throws(
    () =>
      f.manager.updateMatter({
        type: 'updateMatter',
        id: f.owner.id,
        matterId: id,
        patch: { files: [path] },
      }),
    /应用数据|引用/,
  );
  assert.throws(() => f.manager.matterFile(id, -1));
  writeFileSync(path, 'evil');
  assert.throws(() => f.manager.matterPreview(id, 0), /副本已变化/);
  rmSync(path);
  symlinkSync(good, path);
  assert.throws(() => f.manager.matterFile(id, 0));
  await f.manager.reset(f.owner.id);
  assert.equal(readFileSync(good, 'utf8'), 'good');
  assert.equal(readFileSync(next, 'utf8'), 'new input');
  assert.equal(existsSync(join(f.root, 'matters')), false);
});

test('creation dispatch is idempotent across pre-admission and uncertain transport failures', async (t) => {
  const f = fixture(t);
  f.mockAdmissions();
  const source = join(f.p1, 'guide.txt');
  writeFileSync(source, 'original');
  const input = f.action({ dispatch: true, goal: '派发目标', files: [source], projects: [f.p1] });
  f.owner.draft = 'keep draft';
  f.host.catalog.save(f.owner);
  f.fail('before');
  assert.throws(() => f.manager.createMatter(input), /事项已建立.*重新提交/);
  const id = f.manager.listMatters()[0].id;
  assert.equal(f.admitted.length, 0);
  assert.equal(f.host.catalog.has(input.requestId, f.owner.id), false);
  f.fail();
  writeFileSync(source, 'new source');
  assert.equal(f.manager.createMatter(input), id);
  assert.equal(f.manager.createMatter(input), id);
  assert.equal(f.admitted.length, 1);
  assert.match(f.admitted[0].input.text, /独立事项.*\n派发目标/);
  assert.equal(f.admitted[0].reference?.kind, 'matter');
  assert.equal(f.admitted[0].materials?.[0].material.kind, 'text');
  assert.equal(f.owner.draft, 'keep draft');
  assert.deepEqual(f.manager.list(), []);

  const uncertain = f.action({ dispatch: true });
  f.fail('after');
  assert.throws(() => f.manager.createMatter(uncertain), /不会重复提交/);
  f.fail();
  assert.equal(f.admitted.length, 2);
  await f.restart();
  assert.throws(() => f.manager.createMatter(uncertain), /待核实/);
  assert.equal(f.admitted.length, 2);
  assert.equal(f.manager.listMatters().length, 2);
  assert.deepEqual(f.manager.list(), []);
});

test('exact cited request selects project and archive, including schedules, and never follows same-title matters by guess', async (t) => {
  const f = fixture(t);
  f.mockAdmissions();
  const source = join(f.p1, 'guide.txt');
  writeFileSync(source, 'original guide');
  f.owner.delegationRoot = f.p3;
  f.host.catalog.save(f.owner);
  const id = f.manager.createMatter(f.action({ projects: [f.p1, f.p2], files: [source] }));
  const other = f.manager.createMatter(f.action());
  const requestId = randomUUID();
  f.manager.input({
    type: 'send',
    id: f.owner.id,
    matterId: id,
    requestId,
    text: '现在执行并每 5 分钟再次执行',
  });
  f.consume(requestId);
  assert.equal(f.admitted.at(-1)?.reference?.id, id);
  assert.match(f.admitted.at(-1)?.context ?? '', /project-one.*project-two/);
  assert.equal(f.admitted.at(-1)?.materials?.length, 1);
  for (const args of [
    { projectIndex: 0 },
    { projectIndex: 3 },
    { projectIndex: 1.2 },
    { projectIndex: '1' },
    { matterId: other },
  ]) {
    await assert.rejects(f.taskCreate(args));
  }
  const a = await f.taskCreate({ projectIndex: 2 });
  const b = await f.taskCreate({ schedule: interval, scheduleQuote: '每 5 分钟' });
  assert.equal(a.matterId, id);
  assert.equal(b.matterId, id);
  assert.equal(f.task(a.taskId).workspace, f.p2);
  assert.equal(f.task(b.taskId).workspace, f.p1);
  assert.equal(f.task(a.taskId).delegationId, requestId);
  assert.equal(f.task(b.taskId).status, 'scheduled');
  assert.equal(f.admitted.find((entry) => entry.input.id === a.sessionId)?.materials?.length, 1);
  f.otherTurn('unrelated-turn');
  const random = await f.taskCreate({ topic: '独立事项' });
  assert.notEqual(random.matterId, id);
  assert.notEqual(random.matterId, other);
  assert.equal(f.task(random.taskId).workspace, f.p3);
  const emptyRef = randomUUID();
  f.manager.input({ type: 'send', id: f.owner.id, matterId: other, requestId: emptyRef, text: 'Create now' });
  f.consume(emptyRef);
  const temporary = await f.taskCreate();
  assert.equal(temporary.matterId, other);
  assert.ok(f.host.catalog.get(temporary.sessionId).temporary);
  assert.notEqual(f.task(temporary.taskId).workspace, f.p3);
  assert.deepEqual(
    f.manager
      .listMatters()
      .map((matter) => matter.id)
      .sort(),
    [id, other].sort(),
  );
});

test('edits and status labels affect future cited assignments, never an admitted reference, old task or original schedule', async (t) => {
  const f = fixture(t);
  f.mockAdmissions();
  const oldSource = join(f.p1, 'guide.txt'),
    newSource = join(f.p2, 'guide.txt');
  writeFileSync(oldSource, 'first material');
  writeFileSync(newSource, 'second material');
  const id = f.manager.createMatter(
    f.action({ title: 'Before', goal: 'Original', projects: [f.p1], files: [oldSource] }),
  );
  const oldPath = f.manager.matterFile(id, 0);
  const oldRequest = randomUUID();
  f.manager.input({
    type: 'send',
    id: f.owner.id,
    matterId: id,
    requestId: oldRequest,
    text: '每 5 分钟执行一次',
  });
  f.consume(oldRequest);
  const scheduled = await f.taskCreate({ schedule: interval, scheduleQuote: '每 5 分钟' });
  const next = f.task(scheduled.taskId).next;
  const count = f.admitted.length;
  f.manager.updateMatter({
    type: 'updateMatter',
    id: f.owner.id,
    matterId: id,
    patch: {
      title: 'After',
      goal: 'Updated goal',
      // Move the new default to the front without withdrawing the old grant.
      projects: [f.p2, f.p1],
      files: [oldSource, newSource],
      pinned: true,
      status: 'done',
    },
  });
  assert.equal(f.admitted.length, count, 'editing never calls the model');
  assert.equal(f.task(scheduled.taskId).workspace, f.p1);
  assert.equal(f.task(scheduled.taskId).status, 'scheduled');
  assert.equal(f.task(scheduled.taskId).next, next);
  assert.equal(f.record(id).references.length, 2);
  assert.equal(f.manager.matterFile(id, 0), oldPath);
  assert.equal(f.manager.matterPreview(id, 1).text, 'second material');
  const oldTurn = await f.taskCreate();
  assert.equal(f.task(oldTurn.taskId).workspace, f.p1);
  assert.equal(f.admitted.find((entry) => entry.input.id === oldTurn.sessionId)?.materials?.length, 1);
  const freshRequest = randomUUID();
  f.manager.input({
    type: 'send',
    id: f.owner.id,
    matterId: id,
    requestId: freshRequest,
    text: '继续新目标',
  });
  f.consume(freshRequest);
  const fresh = await f.taskCreate();
  assert.equal(fresh.matterId, id);
  assert.equal(f.task(fresh.taskId).workspace, f.p2);
  assert.equal(f.admitted.find((entry) => entry.input.id === fresh.sessionId)?.materials?.length, 2);
  const list = await f.call('task_list');
  assert.ok(
    'matters' in list &&
      list.matters?.some(
        (matter) => matter.id === id && matter.status === 'done' && matter.statusSource === 'user',
      ),
  );
  await f.restart();
  assert.equal(f.record(id).pinned, true);
  assert.equal(f.record(id).status, 'done');
  assert.equal(f.record(id).title, 'After');
  await f.call('task_run_once', { taskId: scheduled.taskId });
  const scheduledSend = f.admitted.findLast((entry) => entry.input.id === scheduled.sessionId);
  assert.equal(scheduledSend?.materials?.length, 1);
  assert.equal(f.task(scheduled.taskId).workspace, f.p1);
  assert.equal(f.task(scheduled.taskId).next, next);
  f.manager.updateMatter({
    type: 'updateMatter',
    id: f.owner.id,
    matterId: id,
    patch: { pinned: false, status: null },
  });
  assert.equal(f.record(id).pinned, false);
  assert.equal(f.record(id).status, undefined);
  const sessionId = scheduled.sessionId;
  await f.manager.reset(f.owner.id);
  assert.equal(f.host.catalog.get(sessionId).kind, 'chat');
  assert.equal(f.host.catalog.get(sessionId).workspace, f.p1);
  assert.equal(f.host.catalog.get(sessionId).permission, 'ask');
  assert.equal(readFileSync(oldSource, 'utf8'), 'first material');
  assert.equal(readFileSync(newSource, 'utf8'), 'second material');
});

test('withdrawing a cited project blocks the old turn and its schedule before either can be dispatched', async t => {
  const f = fixture(t);
  f.mockAdmissions();
  const source = join(f.p1, 'original.txt');
  writeFileSync(source, 'keep this original');
  const matterId = f.manager.createMatter(f.action({ projects: [f.p1], files: [source] }));
  const requestId = randomUUID();
  f.manager.input({ type: 'send', id: f.owner.id, matterId, requestId, text: '每 5 分钟执行一次' });
  f.consume(requestId);
  const scheduled = await f.taskCreate({ schedule: interval, scheduleQuote: '每 5 分钟' });
  const { taskId } = scheduled;
  const before = f.task(taskId);
  const count = f.admitted.length;
  const update = (projects: string[]) => f.manager.updateMatter({
    type: 'updateMatter', id: f.owner.id, matterId, patch: { projects, title: '新计划', status: 'done' },
  });
  update([f.p2]);
  await assert.rejects(f.taskCreate(), /项目授权已撤回/);
  assert.equal(f.manager.list().length, 1);
  assert.equal(f.manager.desktopAssignmentReadable(taskId, scheduled.sessionId), false);
  const blocked = async () => {
    await assert.rejects(f.call('task_run_once', { taskId }), /项目授权|找不到|没有对应/);
    assert.equal(f.coordinator.schedule.describe(taskId)?.activeRun, undefined);
    assert.equal(f.task(taskId).delegationId, before.delegationId);
    assert.equal(f.task(taskId).next, before.next);
    assert.equal(f.task(taskId).workspace, f.p1);
    assert.equal(f.task(taskId).status, 'scheduled');
    assert.equal(f.admitted.length, count);
    assert.equal(readFileSync(source, 'utf8'), 'keep this original');
    assert.deepEqual(readdirSync(f.p2), []);
  };
  await blocked();
  update([f.p2, f.p1]);
  await assert.rejects(f.taskCreate(), /项目授权已撤回/);
  await f.restart();
  await blocked();
});

test('a fresh citation can use a replacement project, but an older admitted request never switches to it', async t => {
  const f = fixture(t);
  f.mockAdmissions();
  const matterId = f.manager.createMatter(f.action({ projects: [f.p1] }));
  const cite = () => {
    const requestId = randomUUID();
    f.manager.input({ type: 'send', id: f.owner.id, requestId, matterId, text: '处理当前项目' });
    f.consume(requestId);
  };
  cite();
  f.manager.updateMatter({ type: 'updateMatter', id: f.owner.id, matterId, patch: { projects: [f.p2] } });
  await assert.rejects(f.taskCreate(), /项目授权已撤回/);
  assert.equal(f.manager.list().length, 0);
  assert.equal(f.admitted.length, 1);
  cite();
  const task = await f.taskCreate();
  assert.equal(f.task(task.taskId).workspace, f.p2);
  assert.equal(f.admitted.filter(({ input }) => input.id === task.sessionId).length, 1);
});


test('marking a legacy matter preserves default workspace behaviour until its projects are explicitly edited', async (t) => {
  const f = fixture(t);
  f.mockAdmissions();
  f.owner.delegationRoot = f.p1;
  f.host.catalog.save(f.owner);
  const first = await f.taskCreate();
  f.owner.delegationRoot = f.p2;
  f.host.catalog.save(f.owner);
  f.manager.updateMatter({
    type: 'updateMatter',
    id: f.owner.id,
    matterId: first.matterId,
    patch: { pinned: true, status: 'doing' },
  });
  assert.equal(f.record(first.matterId).id, first.matterId);
  assert.equal(f.record(first.matterId).pinned, true);
  assert.equal(f.record(first.matterId).inheritedProject, true);
  const inherited = await f.taskCreate({ matterId: first.matterId });
  assert.equal(f.task(inherited.taskId).workspace, f.p2);
  await assert.rejects(f.taskCreate({ matterId: first.matterId, projectIndex: 1 }), /项目编号/);
  f.manager.updateMatter({
    type: 'updateMatter',
    id: f.owner.id,
    matterId: first.matterId,
    patch: { projects: [f.p3] },
  });
  const selected = await f.taskCreate({ matterId: first.matterId });
  assert.equal(f.task(selected.taskId).workspace, f.p3);
  assert.equal(f.task(first.taskId).workspace, f.p1);
  assert.equal(f.task(inherited.taskId).workspace, f.p2);
  await f.restart();
  assert.deepEqual(f.record(first.matterId).projects, [f.p3]);
  assert.equal(f.record(first.matterId).inheritedProject, undefined);
});

test('real Pi assistant and delegated worker consume frozen matter materials and additional attachment deduplication stays local to the requested turn', async (t) => {
  type ModelRequest = {
    model: string;
    messages: { role: string; content?: unknown }[];
    tools?: { function?: { name?: string } }[];
  };
  const requests: ModelRequest[] = [];
  let issued = false;
  const server = createServer(async (req, res) => {
    if (req.url !== '/v1/chat/completions') return res.writeHead(404).end();
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body: ModelRequest = JSON.parse(raw);
    requests.push(body);
    const last = body.messages.at(-1);
    const dispatch =
      !issued &&
      body.tools?.some((tool) => tool.function?.name === 'task_create') &&
      last?.role === 'user' &&
      JSON.stringify(last.content).includes('PROVIDER_DISPATCH');
    const chunk = (delta: object, finish_reason: string | null = null) => {
      res.write(
        'data: ' +
          JSON.stringify({
            id: 'matter-fixture',
            model: body.model,
            choices: [{ index: 0, delta, finish_reason }],
          }) +
          '\n\n',
      );
    };
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    if (dispatch) {
      issued = true;
      chunk({
        role: 'assistant',
        tool_calls: [
          {
            id: 'dispatch-worker',
            index: 0,
            type: 'function',
            function: {
              name: 'task_create',
              arguments: JSON.stringify({
                title: 'Worker proof',
                goal: 'WORKER_PROOF',
                projectIndex: 2,
                noTerminal: true,
              }),
            },
          },
        ],
      });
      chunk({}, 'tool_calls');
    } else {
      chunk({ role: 'assistant', content: 'fixture reply' });
      chunk({}, 'stop');
    }
    res.end('data: [DONE]\n\n');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const f = fixture(t, (base) => {
    const worker = join(base, 'source-worker.mjs');
    // Launch the repository worker through tsx, keeping this test independent of dist and packaging.
    writeFileSync(
      worker,
      [
        `process.env.HOME = ${JSON.stringify(base)};`,
        `const { register } = await import(${JSON.stringify(import.meta.resolve('tsx/esm/api'))});`,
        'register();',
        `await import(${JSON.stringify(new URL('../src/pi/worker.ts', import.meta.url).href)});`,
      ].join('\n'),
    );
    return {
      worker,
      config: {
        model: 'matter-local-fixture',
        apiKey: 'local-fixture-key',
        baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/chat/completions`,
      },
    };
  });
  async function waitFor(predicate: () => boolean, label: string) {
    const deadline = Date.now() + 25000;
    while (!predicate()) {
      if (Date.now() >= deadline)
        throw Error(
          label +
            ': ' +
            JSON.stringify(f.host.catalog.list().map(({ id, status, error }) => ({ id, status, error }))),
        );
      await delay(25);
    }
  }
  const source = join(f.p1, 'guide.txt'),
    image = join(f.p1, 'source.png');
  writeFileSync(source, 'ORIGINAL_SOURCE_PROOF');
  writeFileSync(image, png);
  f.owner.draft = 'draft independent from matter';
  f.host.catalog.save(f.owner);
  const owner = f.owner.id;
  const id = f.manager.createMatter(
    f.action({ projects: [f.p1, f.p2], files: [source, image], dispatch: true, goal: 'PROVIDER_DISPATCH' }),
  );
  writeFileSync(source, 'UPDATED_SOURCE');
  await waitFor(
    () => f.manager.list().some((task) => f.host.catalog.get(task.sessionId).status === 'idle'),
    'real Pi worker did not settle',
  );
  const [task] = f.manager.list();
  assert.equal(task.matterId, id);
  assert.equal(task.workspace, f.p2);
  assert.equal(f.owner.draft, 'draft independent from matter');
  const workerMessage = f.host.view(task.sessionId).messages.find((message) => message.role === 'user')!;
  assert.equal(workerMessage.taskOrigin, 'assistant');
  assert.deepEqual(workerMessage.materials, [
    { name: 'guide.txt', text: 'ORIGINAL_SOURCE_PROOF' },
    { name: 'source.png', image: 'data:image/png;base64,' + png.toString('base64') },
  ]);
  const firstUser = f.host.view(owner).messages.find((message) => message.role === 'user')!;
  assert.deepEqual(firstUser.taskReference, { kind: 'matter', id, title: '独立事项', count: 0 });
  assert.deepEqual(firstUser.materials, workerMessage.materials);
  const managerRequest = requests.find((body) =>
    JSON.stringify(body.messages).includes('PROVIDER_DISPATCH'),
  )!;
  assert.match(JSON.stringify(managerRequest.messages), /ORIGINAL_SOURCE_PROOF/);
  assert.match(JSON.stringify(managerRequest.messages), /project-one.*project-two/);
  const workerRequest = requests.find(
    (body) =>
      JSON.stringify(body.messages).includes('WORKER_PROOF') &&
      !body.tools?.some((tool) => tool.function?.name === 'task_create'),
  )!;
  assert.match(JSON.stringify(workerRequest.messages), /ORIGINAL_SOURCE_PROOF/);
  assert.equal(task.terminalRestriction, 'task');
  assert.match(JSON.stringify(workerRequest.messages), /禁用终端/);
  const activeNames = workerRequest.tools?.map((tool) => tool.function?.name) ?? [];
  assert.ok(activeNames.includes('read') && activeNames.includes('write'));
  assert.ok(!activeNames.includes('run_shell') && !activeNames.includes('run_tests'));
  assert.match(JSON.stringify(workerRequest.messages), /image_url/);
  assert.doesNotMatch(JSON.stringify(workerRequest.messages), /UPDATED_SOURCE/);
  assert.doesNotMatch(JSON.stringify(workerRequest.messages), new RegExp(f.root + '/matters/'));

  const duplicate = join(f.p2, 'guide.txt'),
    extra = join(f.p3, 'other.txt');
  writeFileSync(duplicate, 'ORIGINAL_SOURCE_PROOF');
  writeFileSync(extra, 'ADDITIONAL_ATTACHMENT');
  f.manager.input({
    type: 'send',
    id: owner,
    matterId: id,
    text: 'MERGE_ATTACHMENT',
    mode: 'followUp',
    attachments: [duplicate, source, extra, extra],
    requestId: randomUUID(),
  });
  await waitFor(
    () =>
      f.host
        .view(owner)
        .messages.some((message) => message.role === 'user' && message.text === 'MERGE_ATTACHMENT'),
    'combined material message not consumed',
  );
  const combined = f.host
    .view(owner)
    .messages.find((message) => message.role === 'user' && message.text === 'MERGE_ATTACHMENT')!;
  // Observe the actual Pi provider body. A fresh, turn-local task record must
  // precede the user's words even when they contain no task-related keywords.
  const followUp = () =>
    requests.find((body) => JSON.stringify(body.messages.at(-1)?.content).includes('MERGE_ATTACHMENT'));
  await waitFor(() => !!followUp(), 'manager follow-up did not reach provider');
  const facts = JSON.stringify(followUp()!.messages.at(-2)?.content);
  assert.match(facts, /Friend 当前记录/);
  assert.ok(facts.includes(task.id) && facts.includes(task.runs[0].id));
  assert.ok(facts.includes('attemptedToday') && facts.includes('successfulToday'));
  assert.ok(facts.includes('timeZone') && facts.includes('today'));
  assert.doesNotMatch(JSON.stringify(f.host.view(owner).messages), /Friend 当前记录/);
  assert.equal(combined.materials?.length, 4);
  assert.deepEqual(
    combined.materials?.flatMap((material) => (material.text === undefined ? [] : [material.text])),
    ['ORIGINAL_SOURCE_PROOF', 'UPDATED_SOURCE', 'ADDITIONAL_ATTACHMENT'],
  );
  assert.equal(new Set(combined.materials?.map((material) => material.name)).size, 4);
  assert.equal(f.record(id).references.length, 2, 'additional turn attachments are not automatically filed');
  assert.doesNotMatch(
    JSON.stringify(f.coordinator.snapshot().matters),
    /ORIGINAL_SOURCE_PROOF|ADDITIONAL_ATTACHMENT|data:image/,
  );

  const ordinary = f.host.create();
  assert.throws(
    () =>
      f.manager.input({
        type: 'send',
        id: ordinary.id,
        text: 'Cross matter copy',
        attachments: [f.manager.matterFile(id, 0)],
      }),
    /事项引用/,
  );
  const longSource = join(f.p3, 'long.txt'),
    longExtra = join(f.p3, 'long-extra.txt');
  writeFileSync(longSource, 'a'.repeat(60 * 1024));
  writeFileSync(longExtra, 'b'.repeat(60 * 1024));
  const large = f.manager.createMatter(f.action({ files: [longSource] }));
  const rejected = randomUUID();
  assert.throws(
    () =>
      f.manager.input({
        type: 'send',
        id: owner,
        matterId: large,
        text: 'size test',
        attachments: [longExtra],
        requestId: rejected,
      }),
    /96 KiB/,
  );
  assert.equal(f.host.catalog.has(rejected, owner), false);
  assert.equal(f.manager.list().length, 1);
  await f.manager.reset(owner);
  assert.equal(f.host.catalog.get(task.sessionId).kind, 'chat');
  assert.deepEqual(
    f.host.view(task.sessionId).messages.find((message) => message.role === 'user')?.materials,
    workerMessage.materials,
  );
  assert.equal(existsSync(join(f.root, 'matters')), false);
  assert.equal(readFileSync(source, 'utf8'), 'UPDATED_SOURCE');
});
