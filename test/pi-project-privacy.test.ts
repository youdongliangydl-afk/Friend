import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { Coordinator } from '../src/pi/coordinator';
import { DeliveryWorkflow } from '../src/pi/delivery-workflow';
import { PiHost } from '../src/pi/host';
import { ProjectFollowupService } from '../src/pi/project-followup-service';
import { PersonalDecisionService } from '../src/pi/personal-decision-service';
import type { StoredSession } from '../src/pi/catalog';
import type { DesktopActions } from '../src/pi/desktop-actions';
import type { Assignment } from '../src/pi/manager';
import type { Message, Settings } from '../src/pi/shared';

function projectFollowup(db: DatabaseSync, sessions: Map<string, StoredSession>, owner: () => string | undefined) {
  const opened: string[] = [];
  const excluded = new Set<string>();
  const service = new ProjectFollowupService(db, {
    owner,
    session: (id) => sessions.get(id),
    sessions: () => sessions.values(),
    excluded: (_owner, id) => excluded.has(id),
    identity: () => 'fixture-directory',
    canEdit: () => true,
    readyToEdit: () => true,
    clean: () => true,
    open: () => { const id = randomUUID(); opened.push(id); return id; },
    launch() {}, stop() {}, messages: () => [], changed() {}, decide() {},
  });
  return { service, opened, excluded };
}

function fixtureSession(id: string, workspace = '/fixture/project'): StoredSession {
  return {
    id, workspace, title: id, kind: 'chat', status: 'idle',
    created: 0, updated: 0, permission: 'ask', pinned: false, archived: false, model: 'fixture',
  };
}

function buildFailure(service: ProjectFollowupService, session: StoredSession) {
  const id = randomUUID();
  const message: Message = {
    id, callId: id, role: 'tool', tool: 'run_shell', command: 'npm run build', cwd: '.',
    at: 0, text: '{}',
  };
  service.message(session, { ...message, running: true }, 'user-request');
  service.message(session, { ...message, error: true, outcome: 'error', exitCode: 1 }, 'user-request');
}

function fixtureManager(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'friend-a11-audit-')));
  const data = join(root, 'data');
  const project = join(root, 'work');
  mkdirSync(data);
  mkdirSync(project);
  const settings: Settings = {
    profiles: [{ id: 'fixture', model: 'fixture', baseUrl: '', active: true, locked: false }],
    permission: 'ask', defaultMode: 'steer', webProvider: 'duckduckgo', webConfigured: false,
  };
  const host = new PiHost(data, '', {
    get: () => settings,
    model: () => { throw Error('Audit fixture cannot access a model'); },
    web: () => ({ provider: 'duckduckgo' }),
  }, () => {});
  const coordinator = new Coordinator(host, { tools: () => [] } as unknown as DesktopActions);
  const manager = coordinator.manager;
  const owner = host.catalog.get(manager.ensure());
  const grants = new Set([project]);
  manager.setProjectAccess({ candidates: () => [...grants], permitted: (_owner, path) => path === project });
  let currentRequest: string | undefined;
  let currentText: string | undefined;
  host.currentRequestId = (id) => id === owner.id ? currentRequest : undefined;
  host.currentInput = (id) => id === owner.id ? currentText : undefined;
  host.currentUserEntryId = (id) => id === owner.id && currentRequest ? 'entry-' + currentRequest : undefined;
  host.send = (a, _context, internal) => {
    const id = a.requestId ?? randomUUID();
    host.catalog.admit(host.catalog.get(a.id), {
      id, text: a.text, attachments: [], mode: a.mode ?? 'steer', status: 'queued',
    }, internal);
    return id;
  };
  t.after(async () => {
    coordinator.close();
    await host.close();
    rmSync(root, { recursive: true, force: true });
  });
  return {
    grants, host, manager, owner, project,
    consume(text: string, matterId?: string, taskId?: string) {
      const requestId = randomUUID();
      manager.input({ type: 'send', id: owner.id, text, requestId, matterId, taskId });
      host.catalog.mark(requestId, owner.id, 'consumed');
      currentRequest = requestId;
      currentText = text;
    },
  };
}

test('private retained history does not enter the next assistant’s follow-up targets', (t) => {
  const db = new DatabaseSync(':memory:');
  const hidden: StoredSession = {
    ...fixtureSession('former-private-execution'), detachedAssignment: true, privateAssignmentHistory: true,
  };
  const sessions = new Map([[hidden.id, hidden]]);
  const next = projectFollowup(db, sessions, () => 'new-owner');
  t.after(() => { next.service.close(); db.close(); });
  const result = next.service.handle({ op: 'read', ownerId: 'new-owner' });
  assert.equal(result.targets.some((target) => target.id === hidden.id), false);
});

test('the Personal local-delivery status cannot read a now-private task draft', async (t) => {
  const f = fixtureManager(t);
  const matter = f.manager.createMatter({
    type: 'createMatter', id: f.owner.id, requestId: randomUUID(), title: '事项', goal: '初始工作',
    projects: [f.project], files: [], dispatch: false,
  });
  const call = (name: string, args: Record<string, unknown>) =>
    f.manager.call(f.owner, name, args, new AbortController().signal);
  f.consume('开始已有工作', matter);
  await call('task_create', { title: '初始分工', goal: '准备成果', matterId: matter, projectIndex: 1 });
  const task = f.manager.list()[0];
  f.consume('为 fixture@example.invalid 保存本地草稿', undefined, task.id);
  const draft = await call('local_delivery_draft', {
    recipient: 'fixture@example.invalid', subject: '回执草稿', body: '合成的私密任务内容',
  }) as { draftId: string; taskId: string; requestId: string };
  assert.equal(draft.taskId, task.id);
  f.host.catalog.db.prepare('INSERT INTO mac_foreground_activity VALUES(?,?,?,?,?,?,?)')
    .run(f.owner.id,draft.requestId,matter,task.id,'blocked',1,'locked');
  assert.equal(f.manager.macForegroundViews(f.owner.id, matter).length, 1);
  f.manager.revokeProjectParticipation(f.owner.id, { sessionId: task.sessionId });
  await assert.rejects(call('local_delivery_status', { draftId: draft.draftId }), /找不到|权限|失效/);
  assert.deepEqual(f.manager.macForegroundViews(f.owner.id, matter), []);
});

test('a pending simulation cannot reuse a revoked project selection after the project is granted again', async (t) => {
  const f = fixtureManager(t);
  const panel = () => new PersonalDecisionService(ownerId => ownerId === f.manager.id, () => {});
  const initial = panel();
  f.manager.setMacDeliveryDecisions(initial);
  const call = (name: string, args: Record<string, unknown>) =>
    f.manager.call(f.owner, name, args, new AbortController().signal);
  const text = `请使用 ${f.project}，模拟投递给 fixture@example.invalid。`;
  const prepare = () => call('local_delivery_draft', {
    recipient: 'fixture@example.invalid', subject: '授权范围', body: '项目数据为本地演练。',
  }) as Promise<{ draftId: string; version: string }>;
  f.consume(text);
  const draft = await prepare();
  await call('local_delivery_review', { draftId: draft.draftId, version: draft.version });
  const [held] = initial.pending(f.owner.id);
  assert.ok(held);
  f.grants.delete(f.project);
  f.manager.revokeProjectParticipation(f.owner.id, { workspace: f.project, source: 'collaboration' });
  const accept = { kind: 'choice', choiceId: 'deliver' } as const;
  await assert.rejects(initial.resolve(f.owner.id, held.id, held.token, accept), /失效/);
  await assert.rejects(call('local_delivery_status', { draftId: draft.draftId }), /找不到/);
  f.grants.add(f.project);
  const reopened = panel();
  f.manager.setMacDeliveryDecisions(reopened);
  assert.deepEqual(reopened.pending(f.owner.id), []);
  await assert.rejects(prepare(), /权限/);
  assert.equal(f.host.catalog.db.prepare('SELECT count(*) AS n FROM mac_simulated_inbox').get()?.n, 0);
  f.consume(text);
  const confirmed = await prepare();
  await call('local_delivery_review', { draftId: confirmed.draftId, version: confirmed.version });
  const [next] = reopened.pending(f.owner.id);
  assert.ok(next);
  assert.equal((await reopened.resolve(f.owner.id, next.id, next.token, accept)).status, 'resolved');
  assert.equal(f.host.catalog.db.prepare('SELECT count(*) AS n FROM mac_simulated_inbox').get()?.n, 1);
});

test('late creation cannot restore a revoked workspace through a previously stored matter', async (t) => {
  const f = fixtureManager(t);
  const matter = f.manager.createMatter({
    type: 'createMatter', id: f.owner.id, requestId: randomUUID(), title: '导出', goal: '初始工作',
    projects: [f.project], files: [], dispatch: false,
  });
  const create = (title: string) => f.manager.call(f.owner, 'task_create', {
    title, goal: '更新此项目中的已有内容', matterId: matter, projectIndex: 1,
  }, new AbortController().signal);
  f.consume('开始已有工作', matter);
  await create('原分工');
  assert.ok(f.manager.list()[0]?.projectParticipation);
  f.consume('继续完善', undefined);
  f.grants.delete(f.project);
  f.manager.revokeProjectParticipation(f.owner.id, { workspace: f.project });
  assert.equal(f.manager.list()[0]?.projectParticipation?.withdrawn, true);
  await assert.rejects(create('晚到分工'), /已变化|已失效|授权|重新/);
});

test('revoking independent checking keeps the required shared-file hold for the developer', (t) => {
  const f = fixtureManager(t);
  const tasks = new Map<string, Assignment>();
  const member = (id: string): Assignment => {
    const session = f.host.create({ kind: 'task', taskId: id, workspace: f.project, title: id });
    session.status = 'running';
    const assignment: Assignment = {
      id, sessionId: session.id, title: id, topic: id, goal: '输出 PDF 和 Excel',
      workspace: f.project, matterId: 'export', delegationId: 'dispatch', deliveryId: 'paired',
      status: 'running', summary: '', created: 0, updated: 0, takeover: false,
      files: [], runs: [], revisions: 0, authority: 0, current: 'run-' + id,
    };
    tasks.set(id, assignment);
    return assignment;
  };
  const builder = member('build');
  const check = member('check');
  const workflow = new DeliveryWorkflow({
    pi: f.host, owner: () => f.owner.id, now: Date.now, task: (id) => tasks.get(id),
    allowed: () => true, notify() {}, send() {}, stop() {}, invalidate() {},
  });
  workflow.register('paired', f.owner.id, 'dispatch', 'initial', '输出 PDF 和 Excel', ['PDF','Excel'], builder, check);
  const row = workflow.row(builder)!;
  row.members[0].state = 'adopted';
  row.members[0].entryId = 'arrival';
  row.members[0].runId = builder.current;
  f.host.currentRequestId = (id) => id === builder.sessionId ? row.members[0].commandId : undefined;
  const request = { op: 'conflict', version: 1, files: [{ path: 'src/export.ts', items: ['PDF','Excel'] }] };
  assert.equal(workflow.canAct(builder, 'write'), true);
  workflow.tool(f.host.catalog.get(builder.sessionId), request);
  assert.equal(workflow.canAct(builder, 'write'), false);
  workflow.cancel(check, '排除独立测试会话');
  assert.equal(workflow.canAct(builder, 'write'), false);
});

test('an assistant reset already in progress blocks old automatic follow-up dispatch', async (t) => {
  const f = fixtureManager(t);
  const owner = () => {
    const id = f.manager.id;
    const session = id && f.host.catalog.sessions.get(id);
    // Mirrors main.ts owner validation. The reset flag is not checked by the integration.
    return f.manager.assistantEnabled && session && session.kind === 'assistant' && !session.archived ? id : undefined;
  };
  const { service, opened } = projectFollowup(f.host.catalog.db, f.host.catalog.sessions, owner);
  t.after(() => service.close());
  const old = f.host.create({ workspace: f.project });
  service.handle({ op: 'project', ownerId: f.owner.id, workspace: f.project, enabled: true, sessionId: old.id });
  const source = f.host.create({ workspace: f.project });
  service.enroll(source);
  buildFailure(service, source);
  const release = f.host.release.bind(f.host);
  let resume!: () => void;
  const wait = new Promise<void>((resolve) => { resume = resolve; });
  f.host.release = async (id) => {
    if (id === f.owner.id) await wait;
    await release(id);
  };
  const resetting = f.manager.reset(f.owner.id);
  try {
    await service.advance();
    assert.equal(opened.length, 0);
  } finally {
    resume();
    await resetting;
  }
});

import { desktopSnapshot } from '../src/pi/desktop-visibility';
import type { Snapshot } from '../src/pi/shared';

test('A11 · desktop snapshots remove descendants and derived summaries, without mutating evidence', () => {
  const original = {
    assistantId:'owner',settings:{},
    sessions:[{id:'ordinary'},{id:'next',parentId:'child'},{id:'child',parentId:'revoked'},
      {id:'revoked'},{id:'diagnosis',projectDiagnosis:{}},{id:'private',privateAssignmentHistory:true},
      {id:'other-owner'},{id:'user'},{id:'old-run'},{id:'peer'}],
    tasks:[{id:'a',matterId:'ma',sessionId:'revoked',runs:[],projectParticipation:{ownerId:'owner',withdrawn:true}},
      {id:'b',matterId:'mb',sessionId:'other-owner',runs:[],projectParticipation:{ownerId:'old-owner'}},
      {id:'c',matterId:'mc',sessionId:'user',takeover:true,runs:[{sessionId:'old-run'},{sessionId:'user'}],
        projectParticipation:{ownerId:'owner',withdrawn:true}},
      {id:'d',matterId:'md',sessionId:'peer',runs:[],projectParticipation:{ownerId:'owner'}}],
    matters:[{id:'ma'},{id:'mb'},{id:'mc'},{id:'md'}],
    chatSchedules:[{sessionId:'child'},{sessionId:'ordinary'}],
    terminalTasks:[{sessionId:'next'},{sessionId:'peer'}],
    workExecutions:[{sessionId:'revoked',taskId:'a'},{sessionId:'peer',taskId:'d'}],
    doroBrief:{tasks:[{id:'a'}]},
  } as unknown as Snapshot;
  const saved = structuredClone(original);
  const filtered = desktopSnapshot(original);
  assert.deepEqual(filtered.sessions.map((s)=>s.id),['ordinary','user','peer']);
  assert.deepEqual(filtered.tasks.map((t)=>t.id),['d']);
  assert.deepEqual(filtered.matters?.map((m)=>m.id),['md']);
  assert.deepEqual(filtered.chatSchedules,[{sessionId:'ordinary'}]);
  assert.deepEqual(filtered.terminalTasks,[{sessionId:'peer'}]);
  assert.deepEqual(filtered.workExecutions,[{sessionId:'peer',taskId:'d'}]);
  assert.equal(filtered.doroBrief,undefined);
  assert.deepEqual(original,saved);
  assert.equal(desktopSnapshot(filtered),filtered);
});
