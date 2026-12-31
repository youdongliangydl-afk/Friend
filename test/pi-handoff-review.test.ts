import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { AssistantWorkAccess } from '../src/pi/assistant-work-access';
import { handoffToolAllowed, requestedPermissions } from '../src/pi/adoption';
import { reportCards } from '../src/pi/renderer/assistant-desk';
import { personalSearchItems } from '../src/pi/renderer/assistant-work-model';
import { HandoffReceipt, HandoffScope } from '../src/pi/renderer/HandoffReceipt';
import { excerpt, handoffResult, handoffTimeline, mainIndex, textHits } from '../src/pi/renderer/handoff-projection';
import type { PersonalDeliveryReport } from '../src/pi/personal-delivery';
import type { Message, Session, Snapshot, Task } from '../src/pi/shared';

function sample() {
  const owner = { id: 'local', kind: 'assistant' } as Session;
  const tasks: Task[] = ['a','b'].map((id, i) => ({
    id, title: 'Worker ' + id, topic: 'Equipment allocation', goal: 'Not a report', sessionId: 'worker-' + id,
    created: 1, updated: 8, matterId: 'planning', status: 'done', takeover: false,
    delegationId: 'request', workspace: '/work/' + id, summary: 'private note', files: [], pending: [],
    currentRunId: 'run-' + id, runs: [{ id: 'run-' + id, status: 'done', sessionId: 'worker-' + id,
      delegationId: 'request', summary: 'internal run', at: 4 + i }],
    projectParticipation: { ownerId: owner.id, token: 'grant-' + id, directory: { dev: 1, ino: i+1 } },
  }));
  const sessions: Session[] = [owner, ...tasks.map(task => ({
    id: task.sessionId, title: task.title, kind: 'task', taskId: task.id, workspace: task.workspace,
    updated: task.updated, created: task.created, managed: true,
  } as Session))];
  const snapshot: Snapshot = { sessions, tasks, assistantId: owner.id, settings: {} as Snapshot['settings'],
    workExecutions: tasks.map(t => ({ sessionId: t.sessionId, taskId: t.id, ownerId: owner.id, token: t.projectParticipation!.token })) };
  const evidence = tasks.map((t, i) => ({ kind: 'input' as const, taskId: t.id, runId: t.currentRunId!,
    label: 'sheet-' + t.id, version: 'v-' + t.id, disposition: i ? 'superseded' as const : 'adopted' as const }));
  const verification = { state: 'verified' as const, conclusion: 'Reserve the atrium for two days.',
    decided: true as const, basis: [], evidence, limitations: [], repairTaskIds: [], fingerprint: 'test' };
  const report: PersonalDeliveryReport = {
    id: 'receipt', delegationId: 'request', at: 9, verification,
    items: tasks.map(t => ({ taskId: t.id, matterId: t.matterId, runId: t.currentRunId!, sessionId: t.sessionId,
      title: t.title, files: [], readSources: [], summary: 'review ' + t.id })),
  };
  const messages: Message[] = [
    { id: 'prompt', at: 1, role: 'user', text: 'Earlier receipt reference' },
    { id: 'answer', at: 2, role: 'assistant', text: 'Details available here' },
    { id: 'hidden', at: 3, role: 'tool', tool: 'read', text: 'internal payload' },
    { id: 'coordination', at: 5, role: 'assistant', text: 'internal plan', personalTurn: { kind:'coordination', requestId:'c' } },
    { id: 'foreign', at: 6, role: 'user', text: 'internal original workspace', priorWorkspace: true },
    { id: report.id, role: 'assistant', at: report.at, personalDelivery: report, text: 'internal stored text' },
  ];
  return { tasks, sessions, snapshot, report, messages };
}

test('search indexes the visible report, distinguishes title-only, and never indexes raw execution fields', () => {
  const { snapshot, tasks, messages } = sample();
  const index = mainIndex(messages, reportCards(messages, tasks));
  const hits = personalSearchItems(snapshot, 'atrium', [], index);
  assert.equal(hits.length, 1);
  assert.equal(hits[0].report?.id, 'receipt');
  assert.equal(hits[0].report?.text, 'Reserve the atrium for two days.');
  assert.equal(personalSearchItems(snapshot, 'atrium', [], index, true).length, 0);
  assert.equal(personalSearchItems(snapshot, 'equipment', [], index, true).length, 1);
  assert.equal(personalSearchItems(snapshot, '已完成', [], index, true).length, 0);
  for (const term of ['internal','private','payload','Worker','Not a report','sheet-a','/work/a']) {
    assert.deepEqual(personalSearchItems(snapshot, term, [], index), []);
    assert.deepEqual(textHits(index, term), []);
  }
  assert.match(excerpt('x'.repeat(400) + 'clue' + 'x'.repeat(150), 'clue'), /clue/);
});

test('only independently visible main text is a fallback when a managed report loses access', () => {
  const { messages, tasks } = sample();
  const fallback = mainIndex(messages, reportCards(messages, [tasks[0]]));
  assert.deepEqual(textHits(fallback, 'atrium'), []);
  assert.deepEqual(textHits(fallback, 'internal'), []);
  assert.equal(textHits(fallback, 'earlier')[0].id, 'prompt');
  assert.equal(textHits(fallback, 'details')[0].id, 'answer');
  assert.deepEqual(textHits(mainIndex(messages, reportCards(messages, tasks), ['planning']), 'atrium'), []);
});

test('only an explicit disposition from the complete current report labels the chosen and superseded inputs', async () => {
  const { snapshot, report, tasks } = sample();
  let revoked = '';
  const access = new AssistantWorkAccess({
    catalogScope: 'test', snapshot: () => snapshot, readable: id => id !== revoked,
    temporaryMatters: () => new Set(), reports: () => [report], messages: () => assert.fail('No raw chat needed'),
    deliveryView: async () => assert.fail('No file needed'), archiveText: () => assert.fail('No archive needed'),
  });
  const req = { op: 'detail' as const, ownerId: 'local', itemId: 'planning' };
  const current = await access.handle(req);
  assert.equal(current.item.report?.decision, report.verification?.conclusion);
  assert.equal(current.executions.find(e => e.taskId === 'a')?.review?.disposition, 'adopted');
  assert.equal(current.executions.find(e => e.taskId === 'b')?.review?.disposition, 'superseded');
  assert.deepEqual(current.executions.find(e => e.taskId === 'b')?.review?.sources, ['sheet-b']);
  report.verification!.state = 'choice';
  const uncertain = await access.handle(req);
  assert.equal(uncertain.item.report?.decision, undefined);
  assert.ok(uncertain.executions.every(e => !e.review?.disposition));
  report.verification!.state = 'verified';
  revoked = 'b';
  const partial = await access.handle(req);
  assert.equal(partial.item.report, undefined);
  assert.doesNotMatch(JSON.stringify(partial), /atrium|sheet-b|review b/);
  revoked = '';
  tasks[0].currentRunId = 'changed';
  assert.equal((await access.handle(req)).item.report, undefined);
});

test('a handoff message uses only a current reviewed result, preserves chronology and has no automatic actions', () => {
  const { tasks, messages } = sample();
  const task = { ...tasks[0], projectParticipation: undefined, handoff: { branch: true, project: 'Planning', permissions: [] },
    created: 4, summary: tasks[0].runs[0].summary };
  const scope = renderToStaticMarkup(createElement(HandoffScope, { value: [], busy: false, onChange: () => assert.fail() }));
  assert.equal(scope.match(/type="checkbox"/g)?.length, 3);
  assert.doesNotMatch(scope, /checked/);
  const receipt = renderToStaticMarkup(createElement(HandoffReceipt, { task, browse: () => assert.fail(), stopFollowup: async () => assert.fail() }));
  assert.match(receipt, /仅查看原对话和交付/);
  assert.match(receipt, /查看事项/);
  assert.match(receipt, /停止助理跟进/);
  assert.doesNotMatch(receipt, /\/work\/a/);
  const timeline = handoffTimeline(messages, [task]);
  assert.equal(timeline.messages.length, messages.length + 1);
  assert.equal(timeline.messages[3].at, 4);
  assert.equal(timeline.cards.get(timeline.messages[3].id), task);
  assert.equal(handoffResult(task)?.text, task.summary);
  assert.equal(handoffResult({ ...task, currentRunId: 'replaced' }), undefined);
  assert.equal(handoffResult({ ...task, needsVerification: true }), undefined);
  assert.equal(handoffTimeline(messages, [{...task, takeover: true}]).cards.size, 0);
});

test('selected categories never enable unrelated tools or a direct route to desktop and agents', () => {
  assert.deepEqual(requestedPermissions(undefined), []);
  assert.throws(() => requestedPermissions('write'));
  assert.throws(() => requestedPermissions(['toString']));
  for (const tool of ['write','run_shell','edit','read','mcp_call','web_search','spawn_agent','tool_search']) {
    assert.equal(handoffToolAllowed([], tool), false);
  }
  for (const tool of ['mac_click','spawn_agent','read','codemode','browser_open','run_capability']) {
    assert.equal(handoffToolAllowed(['write','execute','external'], tool), false);
  }
  assert.ok(handoffToolAllowed(['external'], 'mcp_call'));
  assert.equal(handoffToolAllowed(['execute'], 'mcp_call'), false);
});
