import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TerminalTransition } from '../src/pi/terminal-transition';

test('a live terminal blocks workspace replacement even before a busy sample arrives', async () => {
  const attached = new Set(['a']);
  const guard = new TerminalTransition(id => attached.has(id));
  let calls = 0;
  const work = async () => ++calls;
  assert.throws(() => guard.assertDetached('a'), /明确终止/);
  await assert.rejects(guard.run('a', work), /终端/);
  assert.equal(calls, 0);
  assert.equal(await guard.run('b', work), 1);
  attached.delete('a');
  assert.equal(await guard.run('a', work), 2);
});

test('a terminal cannot start mid-transition and failed transitions release only their own session', async () => {
  const guard = new TerminalTransition(() => false);
  let fail!: (error: Error) => void;
  const pending = guard.run('a', () => new Promise<void>((_, reject) => { fail = reject; }));
  assert.throws(() => guard.assertStable('a'), /变更/);
  assert.doesNotThrow(() => guard.assertStable('b'));
  await assert.rejects(guard.run('a', async () => {}), /变更/);
  fail(Error('目录已变化'));
  await assert.rejects(pending, /目录已变化/);
  assert.doesNotThrow(() => guard.assertStable('a'));
});
