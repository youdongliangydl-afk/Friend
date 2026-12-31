import assert from 'node:assert/strict';
import test from 'node:test';
import { delegatedReceipts } from '../src/pi/renderer/child-receipts';
import type { DelegatedReceipt } from '../src/pi/renderer/DisplayCards';
import type { Message, Session } from '../src/pi/shared';

function session(id: string, parentId?: string, workspace = '/project'): Session {
  return {
    id,
    parentId,
    workspace,
    kind: 'chat',
    title: 'Child ' + id,
    created: 1,
    updated: 1,
    model: 'model',
    permission: 'ask',
    pinned: false,
    archived: false,
    status: 'idle',
  };
}

function tool(id: string, name: string, result: unknown): Message {
  return { id, role: 'tool', tool: name, text: JSON.stringify(result), at: 1 };
}

const parent = session('parent', undefined, '/project');
const a = session('a', 'parent');
const b = session('b', 'parent');
const c = session('c', 'parent');
const otherParent = session('other-parent', undefined, '/project');
const sibling = session('sibling', 'other-parent');
const moved = session('moved', 'parent', '/other-project');
const sessions = [parent, otherParent, a, b, c, sibling, moved];

test('single receipts keep their card data and support a send_message redispatch', () => {
  const spawned = tool('spawn-message', 'spawn_agent', {
    id: 'a',
    status: 'starting',
    title: 'Child a',
    model: 'model',
  });
  const waited = tool('wait-message', 'wait_agent', {
    id: 'a',
    status: 'idle',
    active: false,
    summary: 'completed reply',
  });
  const stopped = tool('stop-message', 'stop_agent', { id: 'a', status: 'interrupted', active: false });
  const resent = tool('send-message', 'send_message', { id: 'a', status: 'running', active: true });
  const cards: DelegatedReceipt[] = delegatedReceipts([spawned, waited, stopped, resent], 'parent', sessions);
  assert.equal(cards.length, 1);
  assert.partialDeepStrictEqual(cards[0], {
    session: a,
    message: resent,
    status: 'running',
    summary: 'completed reply',
    summaryMessageId: 'wait-message',
  });
  assert.equal(cards[0].batch, undefined);
});

test('a single capped reply is marked truncated without being mistaken for a batch collection', () => {
  const message = tool('wait-message', 'wait_agent', {
    id: 'a',
    status: 'idle',
    active: false,
    summary: 'partial',
    truncated: true,
  });
  assert.partialDeepStrictEqual(delegatedReceipts([message], 'parent', sessions)[0], {
    message,
    status: 'idle',
    summary: 'partial',
    summaryMessageId: 'wait-message',
    truncated: true,
  });
});

test('batch receipts require a direct child in readyIds, a matching workspace and a complete reply', () => {
  const batch = tool('batch-message', 'list_agents', {
    agents: [
      { id: 'a', status: 'running' },
      { id: 'b', status: 'idle' },
      { id: 'sibling', status: 'idle' },
      { id: 'moved', status: 'idle' },
    ],
    readyIds: ['a', 'b', 'sibling', 'moved', 'reused'],
    receipts: [
      { id: 'a', status: 'idle', active: false, summary: 'A result' },
      { id: 'b', status: 'idle', active: false, summary: 'B result' },
      { id: 'sibling', status: 'idle', active: false, summary: 'forged sibling' },
      { id: 'moved', status: 'idle', active: false, summary: 'cross-project' },
      { id: 'unknown', status: 'idle', summary: 'unknown child' },
      { id: 'c', status: 'idle', summary: 'not ready' },
      { id: 'a', status: 'idle', active: true, summary: 'still running' },
      { id: 'b', status: 'idle', active: false, summary: 'truncated', truncated: true },
    ],
  });
  const cards = delegatedReceipts([batch], 'parent', sessions);
  assert.equal(cards.length, 2);
  assert.partialDeepStrictEqual(cards[0], {
    session: a,
    message: batch,
    status: 'idle',
    summary: 'A result',
    summaryMessageId: 'batch-message',
    batch: true,
  });
  assert.partialDeepStrictEqual(cards[1], {
    session: b,
    message: batch,
    status: 'idle',
    summary: 'B result',
    summaryMessageId: 'batch-message',
    batch: true,
  });
});

test('plain list_agents status and malformed batch receipts cannot create or replace cards', () => {
  const first = tool('first', 'list_agents', {
    readyIds: ['a'],
    receipts: [{ id: 'a', status: 'idle', summary: 'full reply' }],
  });
  const listOnly = tool('list-only', 'list_agents', {
    agents: [
      { id: 'a', status: 'idle' },
      { id: 'b', status: 'idle' },
    ],
  });
  const unready = tool('unready', 'list_agents', {
    readyIds: [],
    receipts: [{ id: 'a', status: 'idle', summary: 'unready' }],
  });
  const empty = tool('empty', 'list_agents', {
    readyIds: ['a', 'b'],
    receipts: [{ id: 'a', status: 'running' }, null, { id: 'b', status: 'idle', summary: 42 }],
  });
  const cards = delegatedReceipts([listOnly, first, unready, empty], 'parent', sessions);
  assert.equal(cards.length, 1);
  assert.partialDeepStrictEqual(cards[0], { summary: 'full reply', summaryMessageId: 'first' });
});

test('a later status-only result retains the exact earlier summary message link', () => {
  const first = tool('batch-message', 'list_agents', {
    readyIds: ['a'],
    receipts: [{ id: 'a', status: 'idle', summary: 'batch reply' }],
  });
  const second = tool('batch-status', 'list_agents', {
    agents: [{ id: 'a', status: 'running' }],
    readyIds: ['a'],
    receipts: [{ id: 'a', status: 'running' }],
  });
  // Invalid terminal-state-only entries do not erase the prior full result.
  const cards = delegatedReceipts([first, second], 'parent', sessions);
  assert.equal(cards[0].summaryMessageId, 'batch-message');
  assert.equal(cards[0].summary, 'batch reply');
  assert.equal(cards[0].batch, true);

  const wait = tool('wait-status', 'wait_agent', { id: 'a', status: 'running' });
  const result = delegatedReceipts([first, wait], 'parent', sessions);
  assert.partialDeepStrictEqual(result[0], {
    message: wait,
    status: 'running',
    summary: 'batch reply',
    summaryMessageId: 'batch-message',
  });
  assert.equal(result[0].batch, true, 'retain provenance of the displayed summary');
});

test('tool failures, running output and unrelated direct-parent-like ids stay excluded', () => {
  const failed = {
    ...tool('failed', 'wait_agent', { id: 'a', status: 'idle', summary: 'bad' }),
    error: true,
  };
  const running = {
    ...tool('running', 'wait_agent', { id: 'a', status: 'idle', summary: 'bad' }),
    running: true,
  };
  const siblingReceipt = tool('sibling-message', 'wait_agent', {
    id: 'sibling',
    status: 'idle',
    summary: 'bad',
  });
  const movedReceipt = tool('moved-message', 'wait_agent', { id: 'moved', status: 'idle', summary: 'bad' });
  assert.deepEqual(
    delegatedReceipts([failed, running, siblingReceipt, movedReceipt], 'parent', sessions),
    [],
  );
});

test('A05 an explicit second page is not a new delivery and keeps the original truncated card', () => {
  const first = tool('initial', 'wait_agent', {
    id: 'a', status: 'idle', active: false, entryId: 'result', summary: 'first part', truncated: true,
  });
  const page = tool('page', 'wait_agent', {
    id: 'a', status: 'idle', active: false, entryId: 'result', summary: 'last part', readOnly: true, offset: 12000,
  });
  assert.deepEqual(delegatedReceipts([first, page], 'parent', sessions), delegatedReceipts([first], 'parent', sessions));
});

test('a child label only appears for a registered worktree different from the visible parent', () => {
  const parent = session('root');
  const child = { ...session('isolated',parent.id,'/project-fix'), isChild:true, delegationWorktreeName:'project-fix' };
  const message = tool('spawn', 'spawn_agent', { id:child.id, status:'running' });
  const cards = (current: Session) => delegatedReceipts([message],parent.id,[parent,current]);
  assert.equal(cards(child)[0].worktree, 'project-fix');
  assert.equal(cards({ ...child, workspace:parent.workspace })[0].worktree, undefined);
  assert.equal(cards({ ...child, delegationWorktreeName:undefined }).length, 0);
  assert.equal(cards({ ...child, isChild:false }).length, 0);
});
