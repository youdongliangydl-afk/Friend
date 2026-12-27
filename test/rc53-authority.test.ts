import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { Coordinator } from '../src/pi/coordinator';
import type { DesktopActions } from '../src/pi/desktop-actions';
import { PiHost } from '../src/pi/host';
import type { Assignment } from '../src/pi/manager';
import { PersonalDecisionService } from '../src/pi/personal-decision-service';
import { PersonalDeliveryStore } from '../src/pi/personal-delivery';
import { ProjectRequests } from '../src/pi/project-target';

async function receipt(t: TestContext, mode: 'direct' | 'managed' | 'missing' | 'mismatched' = 'direct') {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'friend-rc53-authority-')));
  const host = new PiHost(root, '', {
    get: () => ({ profiles: [{ id: 'stub', model: 'stub', baseUrl: '', active: true, locked: false }],
      permission: 'ask', defaultMode: 'steer', webProvider: 'duckduckgo', webConfigured: false }),
    model: () => { throw Error('No external model in authority tests'); },
    web: () => ({ provider: 'duckduckgo' }),
  }, () => {});
  const coordinator = new Coordinator(host, { tools: () => [] } as unknown as DesktopActions);
  t.after(async () => { coordinator.close(); await host.close(); rmSync(root, { recursive: true, force: true }); });
  const manager = coordinator.manager;
  const owner = host.catalog.get(manager.ensure());
  const excluded = new Set<string>();
  manager.setDecisionService(new PersonalDecisionService(id => id === owner.id), (_, sid) => excluded.has(sid));
  host.send = (input, _context, internal) => {
    const id = input.requestId ?? randomUUID();
    host.catalog.admit(host.catalog.get(input.id), {
      id, text: input.text, attachments: [], mode: 'steer', status: 'queued',
    }, internal);
    return id;
  };
  const requestId = randomUUID(), entry = randomUUID(), text = '核对本轮结果';
  const input = { type: 'send', id: owner.id, requestId, text } as const;
  if (mode === 'managed') manager.input(input);
  else host.send(input);
  host.catalog.mark(requestId, owner.id, 'consumed', mode === 'missing' ? undefined : entry);
  host.currentRequestId = id => id === owner.id ? requestId : undefined;
  host.currentInput = id => id === owner.id ? text : undefined;
  host.currentUserEntryId = id => id === owner.id ? mode === 'mismatched' ? randomUUID() : entry : undefined;
  await manager.call(owner, 'task_create', { title: '核对', goal: text }, new AbortController().signal);
  const [task] = manager.list();
  const worker = host.catalog.get(task.sessionId);
  // Only the completed review is synthesized. Admission, original receipt, project
  // selection, creation, report persistence and every subsequent read use the real stores.
  const stored = (Reflect.get(manager, 'records') as Map<string, Assignment>).get(task.id)!;
  const run = stored.runs.find(r => r.id === task.currentRunId)!;
  assert.ok(run);
  run.status = stored.status = 'done';
  const reports = new PersonalDeliveryStore(host.catalog.db);
  reports.publish(owner.id, requestId, Date.now(), [{ taskId: task.id, sessionId: worker.id,
    matterId: task.matterId, runId: run.id, title: task.title, summary: '原始终报', files: [], readSources: [] }]);
  const read = () => manager.personalFeedback(owner)?.reports.map(report => report.items[0]?.summary);
  return { host, manager, owner, task, worker, requestId, entry, read, excluded, run };
}

test('a received direct Personal report conveys no Work, tool, approval or publication authority', async t => {
  const { manager, task, worker, read, excluded, run } = await receipt(t);
  assert.deepEqual(read(), ['原始终报']);
  assert.equal(manager.desktopAssignmentReadable(task.id, worker.id), false);
  assert.equal(manager.workProjectReadable(task.id), false);
  assert.equal(manager.toolAuthority(worker), false);
  assert.equal(manager.canPublishProject(worker, true, ['output.txt']), false);
  assert.equal(manager.authorize(worker, { id: randomUUID(), kind: 'approval', risk: 'write', tool: 'write',
    title: '保存', detail: '保存文件', target: join(task.workspace, 'output.txt') }), false);
  excluded.add(worker.id);
  assert.deepEqual(read(), []);
  excluded.delete(worker.id);
  assert.deepEqual(read(), ['原始终报']);
  const delegation = run.delegationId;
  run.delegationId = randomUUID();
  assert.deepEqual(read(), []);
  run.delegationId = delegation;
  worker.archived = true;
  assert.deepEqual(read(), []);
  worker.archived = false;
  assert.deepEqual(read(), ['原始终报']);
  renameSync(task.workspace, task.workspace + '-old');
  mkdirSync(task.workspace);
  assert.deepEqual(read(), []);
});

test('a direct report revalidates the exact original owner receipt on every read', async t => {
  const { host, owner, requestId, read } = await receipt(t);
  assert.deepEqual(read(), ['原始终报']);
  host.catalog.db.prepare('UPDATE pi_input_handoffs SET entry_id=? WHERE sid=? AND request_id=?')
    .run(randomUUID(), owner.id, requestId);
  assert.deepEqual(read(), []);
});

for (const mode of ['missing', 'mismatched'] as const) {
  test('a ' + mode + ' entry at creation cannot be promoted to a direct receipt later', async t => {
    const { host, owner, requestId, read, entry } = await receipt(t, mode);
    assert.deepEqual(read(), []);
    host.catalog.db.prepare('UPDATE pi_input_handoffs SET entry_id=? WHERE sid=? AND request_id=?')
      .run(entry, owner.id, requestId);
    assert.deepEqual(read(), []);
  });
}

test('a lost Manager project row never converts a managed temporary task to direct authority', async t => {
  const { manager, host, owner, task, requestId, read } = await receipt(t, 'managed');
  const projects = new ProjectRequests(host.catalog.db);
  assert.ok(projects.get(owner.id, requestId));
  assert.equal(manager.workProjectReadable(task.id), true);
  assert.deepEqual(read(), ['原始终报']);
  projects.remove(owner.id, requestId);
  assert.deepEqual(read(), []);
  assert.equal(manager.workProjectReadable(task.id), false);
});
