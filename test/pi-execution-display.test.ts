import assert from 'node:assert/strict';
import test from 'node:test';
import type { Message, View } from '../src/pi/shared';
import { executionEvents, executionProgress, executionScope, executionTurns, filterEvents } from '../src/pi/renderer/execution-model';
import { interruptedTurnStart, verificationAnchor, verificationToolAllowed } from '../src/pi/work-resume';
import { checkEvidence, measuredRepair, repairAdvice } from '../src/pi/renderer/work-issue-model';

const prompt: Message = { role: 'user', at: 1000, id: 'ask', text: '调整底部留白' };
const plan: Message = { role: 'tool', at: 1200, id: 'plan', tool: 'update_plan', text: '', outcome: 'ok',
  planSteps: [{id: 'read', status: 'completed', text: '读取页面'}, {id: 'edit', status: 'in_progress', text: '核对间距'},
    {id: 'verify', status: 'pending', text: '复核'}] };
const edit: Message = { role: 'tool', at: 3200, id: 'write', text: '', tool: 'edit', file: 'ui/footer.html',
  applied: true, hash: 'c', afterHash: 'c', outcome: 'ok' };
function check(after = false, width = 360): Message {
  const metric = { file: edit.file, line: 3, expected: '30px', actual: after ? '30px' : '12px', metric: 'bottom',
    viewport: { width, height: 800 }, rect: { x: 20, y: after ? 738 : 756, width: 200, height: 32 } };
  return { role: 'tool', tool: 'run_tests', id: after ? 'after' : 'before', at: after ? 4000 : 2300, testManifestHash: 'aa',
    error: !after, outcome: after ? 'ok' : 'error',
    text: JSON.stringify({ status: after ? 'passed' : 'failed', output: JSON.stringify(metric), exitCode: after ? 0 : 1 }) };
}
function view(messages: Message[]): View {
  return { session: { id: 'example', kind: 'chat', title: '页面', workspace: '/project', status: 'interrupted',
    created: 1, updated: 2, model: 'fixture', permission: 'ask', pinned: false, archived: false },
    messages, queue: [], pending: [], delta: '', tools: [] };
}

test('Work dock reports only recorded steps and cannot inherit an earlier plan', () => {
  const current = executionTurns([prompt, plan, edit]).current;
  const v = view([prompt, plan, edit]);
  const progress = executionProgress(v, current);
  assert.equal(progress.label, '核对间距');
  assert.equal(progress.count, 2);
  assert.equal(progress.total, 3);
  assert.equal(executionProgress({...v, submission:{id:'new',at:4000,recorded:false}}, current).total, 0);
  assert.equal(executionProgress(v, executionTurns([prompt, plan, {...prompt, id:'new'}]).current).total, 0);
  assert.equal(executionTurns([prompt, plan, {...edit, priorWorkspace:true}]).current, undefined);
  assert.equal(executionTurns([prompt, plan, {...edit, backgroundStart:3}]).current, undefined);
  assert.equal(executionProgress(v, executionTurns([prompt, {...plan, outcome:'rejected'}]).current).total, 0);
});

test('history keeps the transcript order and intersects text, time and status filters', () => {
  const events = executionEvents(executionTurns([prompt, plan, check(), edit, check(true)]).current, []);
  assert.deepEqual(events.map(e => e.state), ['normal','issue','normal','normal']);
  assert.deepEqual(filterEvents(events, 'changed', 'footer ' + events[2].time).map(e => e.row.id), ['write']);
  assert.deepEqual(filterEvents(events, 'issue', 'run_tests').map(e => e.row.id), ['before']);
  assert.equal(filterEvents(events, 'all', '核对间距').length, 1);
  assert.equal(filterEvents(events, 'all', prompt.text).length, 0);
  assert.equal(filterEvents(events, 'issue', 'footer').length, 0);
});

test('verification is scoped to the final edit with exact measurement evidence', () => {
  const first = check(), second = check(true);
  const v = view([prompt, first, edit, second]);
  assert.match(repairAdvice(checkEvidence(v, first))!, /底部留白/);
  assert.equal(measuredRepair(v, first, second)?.viewport, '360x800');
  const other = check(true, 480);
  assert.equal(measuredRepair(view([first, edit, other]), first, other), undefined);
  assert.equal(measuredRepair(view([first, second]), first, second), undefined);
  function scope(rows: Message[]) {
    return executionScope(view(rows), executionTurns(rows).current!);
  }
  assert.match(scope(v.messages), /通过/);
  assert.match(scope([...v.messages, edit]), /没有/);
  assert.match(scope([prompt, edit, first]), /未通过/);
  assert.match(scope([prompt, edit, {...second, tool:'run_shell'}]), /没有/);
  assert.match(scope([prompt, edit, {...second, text:'exit: 0'}]), /尚无/);
});

test('resume checks only the correct interrupted write and cannot repeat writes, send or start a shell', () => {
  const v = view([prompt, edit]);
  assert.equal(verificationAnchor(v)?.id, edit.id);
  assert.equal(verificationAnchor(view([prompt, edit, check(true)])), undefined);
  assert.equal(verificationAnchor(view([prompt, edit, {...prompt, id: 'next'}])), undefined);
  assert.equal(verificationAnchor(view([prompt, {...edit, afterHash:'other'}])), undefined);
  assert.equal(verificationAnchor({...v, session:{...v.session, status:'idle'}}), undefined);
  assert.equal(verificationAnchor({...v, unresolved:[{id:'unknown',target:'edit',at:2}]}), undefined);
  assert.equal(verificationAnchor({...v, queue:[{id:'q',status:'queued',mode:'steer',text:'x',attachments:[]}]}), undefined);
  for (const name of ['write', 'edit', 'mcp_call', 'run_shell', 'start_job', 'spawn_agent']) {
    assert.equal(verificationToolAllowed('work-recheck-fixture', name), false);
    assert.equal(verificationToolAllowed('ordinary', name), true);
  }
  assert.ok(verificationToolAllowed('work-recheck-fixture', 'read'));
  assert.ok(verificationToolAllowed('work-recheck-fixture', 'run_tests'));
});

test('pause preview is bound to a recoverable write and its own local user turn', () => {
  const ask = { ...prompt, entryId: 'entry1' };
  const follow = { ...ask, entryId: 'entry2', id: 'follow' };
  assert.equal(interruptedTurnStart(view([ask, follow, edit])), follow);
  assert.equal(interruptedTurnStart(view([ask, edit, follow])), undefined);
  assert.equal(interruptedTurnStart(view([ask, { ...follow, priorWorkspace: true }, edit])), undefined);
  assert.equal(interruptedTurnStart(view([ask, { ...follow, entryId: undefined }, edit])), undefined);
  assert.equal(interruptedTurnStart(view([ask, check(true), edit])), ask);
  assert.equal(interruptedTurnStart(view([ask, edit, check(true)])), undefined);
  assert.equal(interruptedTurnStart(view([ask, { ...edit, afterHash:'no-match' }])), undefined);
  assert.equal(interruptedTurnStart(view([edit])), undefined);
});
