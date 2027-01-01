import assert from 'node:assert/strict';
import test from 'node:test';
import type { BotAction, BotReply } from '../src/pi/bots-contract';
import { restoreBotsEntry, subscribeBots } from '../src/pi/renderer/BotsEntry';

const reply = (revision: number): BotReply => ({
  state: {
    revision, bots: [], groups: [],
    memories: { items: [], allowed: { personal: false, work: false, bots: true } },
  },
});

function deferredReply() {
  let resolve!: (result: BotReply) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<BotReply>((succeed, fail) => { resolve = succeed; reject = fail; });
  return { promise, resolve, reject };
}

function bridgeFixture() {
  const reads: Array<{ action: BotAction; pending: ReturnType<typeof deferredReply> }> = [];
  const revisions: number[] = [];
  const errors: boolean[] = [];
  let notify = () => {};
  let closed = 0;
  const client = subscribeBots(action => {
    const pending = deferredReply();
    reads.push({ action, pending });
    return pending.promise;
  }, listener => {
    notify = listener;
    return () => { closed++; };
  }, state => revisions.push(state.revision), failed => errors.push(failed));
  return { client, reads, revisions, errors, notify: () => notify(), closed: () => closed };
}

test('the Bots startup marker is independent of ordinary mode and respects startup destinations', () => {
  assert.equal(restoreBotsEntry(true, undefined, true), true);
  assert.equal(restoreBotsEntry(true, 'last', true), true);
  assert.equal(restoreBotsEntry(true, 'assistant', true), false);
  assert.equal(restoreBotsEntry(true, 'new', true), false);
  assert.equal(restoreBotsEntry(true, 'last', false), false);
  assert.equal(restoreBotsEntry('true', 'last', true), false);
});

test('Bots publishes newer action state and preserves the action reply when an old snapshot arrives', async () => {
  const { client, reads, revisions, errors, notify } = bridgeFixture();
  assert.deepEqual(reads[0].action, { type: 'snapshot' });
  const action = client.act({ type: 'pause', groupId: 'room' });
  const latest = { ...reply(4), id: 'room' };
  reads[1].pending.resolve(latest);
  assert.strictEqual(await action, latest);
  reads[0].pending.resolve(reply(1));
  notify();
  reads[2].pending.resolve(reply(3));
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.deepEqual(revisions, [4]);
  assert.deepEqual(errors, [false]);
  client.close();
});

test('Bots retries failed reads, surfaces action failures, and ignores updates after dismissal', async () => {
  const { client, reads, revisions, errors, notify, closed } = bridgeFixture();
  reads[0].pending.reject(Error('first snapshot failed'));
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.deepEqual(errors, [true]);

  const retry = client.reload();
  reads[1].pending.resolve(reply(2));
  await retry;
  assert.deepEqual(errors, [true, false]);
  assert.deepEqual(revisions, [2]);

  const action = client.act({ type: 'resume', groupId: 'room' });
  const failure = Error('resume failed');
  reads[2].pending.reject(failure);
  await assert.rejects(action, failure);
  assert.deepEqual(errors, [true, false]);

  notify();
  client.close();
  client.close();
  reads[3].pending.resolve(reply(9));
  notify();
  await client.reload();
  await assert.rejects(client.act({ type: 'snapshot' }), /重新打开/);
  assert.equal(closed(), 1);
  assert.equal(reads.length, 4);
  assert.deepEqual(revisions, [2]);
  assert.deepEqual(errors, [true, false]);
});

test('a draft queued before leaving can save without reviving the old Bots subscription', async () => {
  const { client, reads, revisions, errors, closed } = bridgeFixture();
  reads[0].pending.resolve(reply(1));
  await new Promise<void>(resolve => setImmediate(resolve));
  client.close();

  const autosave: BotAction = { type: 'draft', groupId: 'room', text: '这行还没发送' };
  const saved = client.act(autosave);
  assert.deepEqual(reads[1].action, autosave);
  reads[1].pending.resolve(reply(2));
  assert.equal((await saved).state.revision, 2);
  await assert.rejects(client.act({ type: 'pause', groupId: 'room' }), /重新打开/);
  assert.equal(closed(), 1);
  assert.deepEqual(revisions, [1]);
  assert.deepEqual(errors, [false]);
});
