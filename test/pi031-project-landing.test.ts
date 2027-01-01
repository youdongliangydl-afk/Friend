import assert from 'node:assert/strict';
import test from 'node:test';
import type { Session } from '../src/pi/shared';
import { projectSessions, WorkVisits } from '../src/pi/renderer/work-search';

function chat(id: string, workspace: string, updated: number, patch: Partial<Session> = {}): Session {
  return { id, kind: 'chat', workspace, updated, archived: false, ...patch } as Session;
}

const project = '/projects/signup';
const other = '/projects/other/signup';
const mobile = chat('mobile', project, 1);
const exportData = chat('export', project, 100);
const notes = chat('notes', other, 200);

test('project landing is per exact workspace and per window, independent of background updates', () => {
  const visits = new WorkVisits();
  const sessions = [notes, mobile, exportData];
  assert.deepEqual(visits.projectLanding(project, sessions), { type: 'open', session: exportData, resume: false });
  visits.rememberProject(mobile);
  visits.rememberProject(notes);
  const updated = { ...exportData, updated: 1000 };
  assert.deepEqual(visits.projectLanding(project, [updated, notes, mobile]), {
    type: 'open', session: mobile, resume: true,
  });
  assert.deepEqual(visits.projectLanding(other, sessions), { type: 'open', session: notes, resume: true });
  assert.deepEqual(new WorkVisits().projectLanding(project, sessions), {
    type: 'open', session: exportData, resume: false,
  });
});

test('archive, removal, move and loss of Work visibility leave a choice instead of jumping to a different chat', () => {
  const visits = new WorkVisits();
  visits.rememberProject(mobile);
  visits.rememberProject(notes);
  for (const previous of [
    undefined,
    { ...mobile, archived: true },
    { ...mobile, workspace: other },
    { ...mobile, temporary: true },
    { ...mobile, managed: true },
  ]) {
    const sessions = previous ? [previous, notes, exportData] : [notes, exportData];
    assert.deepEqual(visits.projectLanding(project, sessions), { type: 'choose', previous: true });
    assert.deepEqual(projectSessions(sessions, project), [exportData]);
    assert.deepEqual(visits.projectLanding(other, sessions), { type: 'open', session: notes, resume: true });
  }
  assert.deepEqual(projectSessions([notes], project), []);
  assert.deepEqual(visits.projectLanding(project, [notes]), { type: 'choose', previous: true });
  visits.rememberProject(exportData);
  assert.deepEqual(visits.projectLanding(project, [notes, exportData]), {
    type: 'open', session: exportData, resume: true,
  });
});

test('fallback rows use the current Work scope, omit inactive sessions, and keep user-owned child conversations', () => {
  const child = chat('child', project, 2, { isChild: true, parentId: mobile.id });
  const hidden = [
    chat('temp', project, 9, { temporary: true }),
    chat('archived', project, 10, { archived: true }),
    chat('assistant', project, 11, { kind: 'assistant' }),
    chat('managed', project, 12, { managed: true }),
    chat('task', project, 13, { kind: 'task', taskId: 't' }),
    chat('private', project, 14, { privateAssignmentHistory: true }),
    chat('diagnosis', project, 15, { projectDiagnosis: true }),
  ];
  assert.deepEqual(projectSessions([...hidden, notes, child, exportData, mobile], project), [exportData, child, mobile]);
  const visits = new WorkVisits();
  visits.rememberProject(child);
  for (const session of hidden) visits.rememberProject(session);
  assert.deepEqual(visits.projectLanding(project, [child, ...hidden]), {
    type: 'open', session: child, resume: true,
  });
  assert.deepEqual(new WorkVisits().projectLanding(project, hidden), { type: 'choose', previous: false });
});
