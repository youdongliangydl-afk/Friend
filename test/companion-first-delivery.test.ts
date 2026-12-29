import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Message, Task } from '../src/pi/shared';
import { reportCards } from '../src/pi/renderer/assistant-desk';
import { firstConfirmedDelivery } from '../src/pi/renderer/first-delivery';

const task: Task = {
  id: 'task', sessionId: 'work', matterId: 'matter', title: '简报', topic: '简报', goal: '摘要', summary: '',
  workspace: '/test', delegationId: 'job', status: 'done', takeover: false, created: 1, updated: 4, pending: [],
  currentRunId: 'run',
  files: [{path: '简报.txt', sessionId: 'work', version: '1', runId: 'run', at: 2, snapshotAvailable: true}],
  runs: [{id: 'run', sessionId: 'work', delegationId: 'job', at: 4, status: 'done', summary: ''}],
};
function report(id: string): Message {
  return {
    id, at: 5, role: 'assistant', text: '已完成',
    personalDelivery: {id, delegationId: 'job', at: 5,
      items: [{taskId: 'task', sessionId: 'work', runId: 'run', matterId: 'matter', title: '简报', summary: '已核对',
        files: task.files, readSources: []}]},
  };
}
function select(messages: Message[], tasks = [task]) {
  return firstConfirmedDelivery(messages, reportCards(messages, tasks));
}

test('only a real completed and accessible Personal report can carry the single opt-in prompt', () => {
  const chat: Message = {id: 'reply', role: 'assistant', text: '已完成', finalAnswer: true, at: 1};
  const partial = report('partial');
  partial.personalDelivery!.unstarted = [{taskId:'task', sessionId:'work', matterId:'matter', title:'简报', reason:'failed'}];
  const needsCheck = report('incomplete');
  needsCheck.personalDelivery!.verification = {state:'incomplete', basis:[], conclusion:'', limitations:[],
    evidence:[], repairTaskIds:[], fingerprint:'receipt'};
  const first = report('first');
  const history = [chat, partial, needsCheck, {...report('error'), error: true}, {...report('busy'), running: true}];
  assert.equal(select(history), undefined);
  assert.equal(select([...history, first, report('later')]), first.id);
  assert.equal(select([first], []), undefined);
  assert.equal(select([first], [{...task, runs: []}]), undefined);
  assert.equal(select([first], [{...task, files: [{...task.files[0], snapshotAvailable: false}]}]), undefined);
  assert.equal(select([first], [{...task, files: []}]), undefined);
});
