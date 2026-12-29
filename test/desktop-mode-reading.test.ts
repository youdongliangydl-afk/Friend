import { test } from 'node:test';
import assert from 'node:assert/strict';
import { WorkspaceReading } from '../src/pi/renderer/workspace-reading';

test('work reading anchors survive switching modes without leaking into a second session', () => {
  const state = new WorkspaceReading(2);
  const slot = state.forSession('a');
  slot.current = { sessionId: 'a', height: 1200, top: 130, viewport: 590, latest: false, anchor: { id: 'm1', offset: 29 } };
  assert.equal(state.forSession('b').current, undefined);
  assert.equal(state.forSession('a'), slot);
  state.retain(new Set(['b']));
  assert.equal(state.forSession('a').current, undefined);
  assert.equal(slot.current.anchor?.id, 'm1');
});

test('unmounted reading positions are bounded', () => {
  const state = new WorkspaceReading(2);
  const first = state.forSession('one');
  const second = state.forSession('two');
  state.forSession('three');
  assert.equal(state.forSession('two'), second);
  assert.notEqual(state.forSession('one'), first);
});
