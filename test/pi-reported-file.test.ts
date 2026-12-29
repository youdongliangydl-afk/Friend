import test from 'node:test';
import assert from 'node:assert/strict';
import { reportedFile } from '../src/pi/renderer/reported-file';
import type { Task, View } from '../src/pi/shared';

test('report links use the selected task and the historical revision, never a newer or ambiguous file', () => {
  const path = 'report.md';
  function task(id: string) {
    return {
      id,
      sessionId: id,
      files: [
        { at: 10, sessionId: id, path, version: 'new' },
        { at: 2, sessionId: id, path, version: 'old' },
      ],
    } as Task;
  }
  const a = task('a'),
    b = task('b');
  const view = {
    session: { id: 'manager', kind: 'assistant' },
    messages: [
      { id: 'user', role: 'user', text: 'report', at: 1 },
      { id: 'inspect', role: 'tool', tool: 'task_inspect', at: 3, text: JSON.stringify({ taskId: 'a' }) },
      { id: 'reply', role: 'assistant', text: 'report', at: 5 },
    ],
  } as View;
  assert.equal(reportedFile(view, [a, b], path, 'reply'), a.files[1]);
  assert.equal(reportedFile(view, [b], path, 'reply'), undefined);
  view.messages.splice(1, 1);
  assert.equal(reportedFile(view, [a, b], path, 'reply'), undefined);
  assert.equal(reportedFile(view, [a], 'another-file', 'reply'), undefined);
  view.session.kind = 'chat';
  view.messages.splice(1, 0, { id: 'exact', role: 'tool', applied: true, file: path, text: 'data', at: 4 });
  assert.equal(reportedFile(view, [], path, 'reply')?.version, 'exact');
});

test('an assistant workspace prefix must match the recorded worker and a delivered file', () => {
  const file = { at: 2, path: 'note.md', sessionId: 'worker', version: 'version' };
  const task = { id: 'note', sessionId: 'worker', workspace: '/workspaces/worker', files: [file] } as Task;
  const view = { session: { kind: 'assistant' }, messages: [] } as unknown as View;
  assert.equal(reportedFile(view, [task], 'worker/note.md'), file);
  assert.equal(reportedFile(view, [task], 'another/note.md'), undefined);
  assert.equal(reportedFile(view, [task], 'worker/../note.md'), undefined);
});

test('a workspace move never gives a new line reference an old same-name snapshot', () => {
  const path = 'src/demo.ts';
  const view = {
    session: { id: 'owner', kind: 'chat' },
    messages: [
      { id: 'old', role: 'tool', file: path, applied: true, priorWorkspace: true, at: 1, text: 'data' },
      { id: 'past', role: 'assistant', priorWorkspace: true, at: 2, text: 'old answer' },
      { id: 'current', role: 'assistant', at: 3, text: 'current answer' },
    ],
  } as View;
  assert.equal(reportedFile(view, [], path, 'past'), undefined);
  assert.equal(reportedFile(view, [], path, 'old')?.version, 'old');
  assert.deepEqual(reportedFile(view, [], path, 'current'), {sessionId:'owner',path,version:undefined});
});
