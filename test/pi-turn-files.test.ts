import assert from 'node:assert/strict';
import test from 'node:test';
import type { Message, Session } from '../src/pi/shared';
import {
  changedFiles,
  changeTurns,
  compareSnapshot,
  isAppliedFileChange,
} from '../src/pi/renderer/workbench-diff-model';
import { currentTab, workTab } from '../src/pi/renderer/workspace-tabs';
import { WORKSPACE_CACHE, restoreWorkspace } from '../src/pi/renderer/workspace-cache';

const user = (id: string): Message => ({ id, role: 'user', text: id, at: 0 });
const write = (id: string, file: string, patch: Partial<Message> = {}): Message => ({
  id,
  role: 'tool',
  at: 0,
  text: '',
  file,
  applied: true,
  before: 'a\n',
  after: 'b\n',
  ...patch,
});

test('file summary deduplicates paths and retains all distinct successful versions in transcript order', () => {
  const first = write('first', 'src/report.md', { outcome: 'ok' });
  assert.ok(isAppliedFileChange(first), 'native Pi success receipt');
  for (const outcome of ['error', 'rejected', 'superseded', 'cancelled', 'conflict', 'unknown'])
    assert.ok(!isAppliedFileChange({ ...first, outcome }));
  const second = write('second', 'src/report.md', { before: 'b\n', after: 'a\n' });
  const sameName = write('other', 'notes/report.md');
  const failure = write('bad', 'bad.md', { error: true });
  const withdrawn = write('old', 'withdrawn.md', { outcome: 'superseded' });
  const proposal = write('proposal', 'proposal.md', { applied: false });
  const running = write('running', 'running.md', { running: true });
  const cancelled = write('cancelled', 'cancelled.md', { outcome: 'cancelled' });
  for (const message of [failure, withdrawn, proposal, running, cancelled])
    assert.ok(!isAppliedFileChange(message));
  const [latest, historical] = changeTurns([
    user('turn-one'),
    first,
    second,
    first,
    sameName,
    failure,
    withdrawn,
    proposal,
    running,
    cancelled,
    user('turn-two'),
  ]);
  assert.equal(latest.id, 'turn-two');
  assert.equal(latest.changes.length, 0);
  assert.equal(historical.id, 'turn-one');
  assert.equal(historical.changes.length, 3);
  assert.deepEqual(
    [...changedFiles(historical.changes)].map(([path, versions]) => [path, versions.map((m) => m.id)]),
    [
      ['src/report.md', ['first', 'second']],
      ['notes/report.md', ['other']],
    ],
  );
  assert.equal(historical.proposals.length, 5);
  const deltas = historical.changes.map(compareSnapshot);
  assert.equal(
    deltas.reduce((sum, diff) => sum + ('parts' in diff ? diff.plus : 0), 0),
    3,
  );
  assert.equal(
    deltas.reduce((sum, diff) => sum + ('parts' in diff ? diff.minus : 0), 0),
    3,
  );
});

test('applied write with missing snapshot stays an applied file with unknown line counts', () => {
  const receipt = write('missing', 'artifact.md', { before: undefined, after: undefined });
  const [turn] = changeTurns([user('turn'), receipt]);
  assert.equal(changedFiles(turn.changes).size, 1);
  assert.ok('reason' in compareSnapshot(receipt));
});

test('restart discards legacy turn and session diff tabs and keeps Git and file tabs', () => {
  const session: Session = {
    id: 'session',
    kind: 'chat',
    title: 'session',
    workspace: '/tmp/test',
    permission: 'ask',
    model: 'test',
    created: 0,
    updated: 0,
    pinned: false,
    archived: false,
    status: 'idle',
  };
  const file = workTab(session.id, { tab: 'files', path: 'report.md', messageId: 'saved' });
  const git = workTab(session.id, { tab: 'repository' });
  const legacy = [
    { id: 'session-diff', sessionId: session.id, type: 'work', selection: { tab: 'changes' } },
    { id: 'turn-diff', sessionId: session.id, type: 'work', selection: { tab: 'changes', turnId: 'turn-one' } },
  ];
  const restored = restoreWorkspace({
    getItem: key => key === WORKSPACE_CACHE ? JSON.stringify({
      version: 1,
      roots: { [session.id]: {
        open: true,
        deck: { tabs: [file, ...legacy, git], history: [file.id, git.id, ...legacy.map(tab => tab.id)] },
        reading: { [file.id]: { source: true, diff: true, collapsedChanges: ['first'] } },
      } },
    }) : null,
    setItem: () => {},
    removeItem: () => {},
  }, [session]);
  const deck = restored.decks[session.id];
  assert.deepEqual(deck.tabs, [file, git]);
  assert.deepEqual(currentTab(deck, session.id), git);
  assert.deepEqual([...restored.reading.values()], [{ source: true }]);
});
