import assert from 'node:assert/strict';
import test from 'node:test';
import type { Session } from '../src/pi/shared';
import { canDragSession, SessionPointer } from '../src/pi/renderer/session-drag';
import {
  insertionSide, moveSessionRow, orderedSessionRows, readSessionOrders, type RowList, type SessionOrders,
} from '../src/pi/renderer/session-order';

const a: Session = {
  id: 'a', title: '第一行', workspace: '/private/first', permission: 'ask', model: 'm',
  kind: 'chat', pinned: false, archived: false, created: 1, updated: 5, status: 'idle',
};
const b: Session = { ...a, title: '侧边会话', id: 'b', parentId: a.id, updated: 4 };
const c: Session = { ...a, title: '第三行', id: 'c', updated: 3 };
const listKey = 'project:' + a.workspace;
const ids = ['a', 'b', 'c'];
const list = { key: listKey, ids };
function ordered(orders: SessionOrders, rows = [a, b, c], key = listKey) {
  const lookup = new Map<string, RowList>();
  const sorted = orderedSessionRows(rows, key, orders, row => canDragSession(row, false), lookup);
  return { lookup, order: sorted.map(row => row.id) };
}

test('adjacent row centers swap in both directions and edges allow exact insertion', () => {
  for (const y of [113, 118, 123]) {
    assert.equal(insertionSide(list, 'a', 'b', y, 100, 36), 'after');
    assert.equal(insertionSide(list, 'b', 'a', y, 100, 36), 'before');
  }
  assert.equal(insertionSide(list, 'a', 'c', 105, 100, 36), 'before');
  assert.equal(insertionSide(list, 'c', 'a', 130, 100, 36), 'after');
  for (const [from, to, edge] of [['a', 'b', 'after'], ['b', 'a', 'before']] as const)
    assert.deepEqual(ordered(moveSessionRow(new Map(), list, from, to, edge)).order, ['b', 'a', 'c']);
});

test('manual order survives reload and updates without serializing paths, titles or roles', () => {
  const original = structuredClone([a, b, c]);
  const initial = new Map();
  assert.deepEqual(ordered(initial).order, ids);
  const moved = moveSessionRow(initial, list, 'c', 'a', 'before');
  const raw = JSON.stringify([...moved]);
  assert.equal(raw, '[["project",["c","a","b"]]]');
  const restored = readSessionOrders(raw);
  assert.deepEqual(ordered(restored, [b, c, a]).order, ['c', 'a', 'b']);
  assert.deepEqual(ordered(restored, [{ ...a, id: 'new' }, b, c, a]).order, ['new', 'c', 'a', 'b']);
  assert.deepEqual([a, b, c], original);
  assert.deepEqual(ids, list.ids);
  assert.equal(initial.size, 0);
});

test('per-list moves preserve filters, private slots and independent pinned or flat orders', () => {
  const prior = moveSessionRow(new Map(), list, 'c', 'a', 'before');
  const next = moveSessionRow(prior, { key: listKey, ids: ['c', 'b'] }, 'b', 'c', 'before');
  assert.deepEqual(ordered(next).order, ['b', 'a', 'c']);
  assert.deepEqual(ordered(next, [a, c]).order, ['a', 'c']);
  for (const key of ['pinned', 'flat', 'section:group']) {
    assert.deepEqual(ordered(next, [a, b, c], key).order, ids);
    const moved = moveSessionRow(next, { key, ids }, 'b', 'c', 'after');
    assert.deepEqual(ordered(moved, [a, b, c], key).order, ['a', 'c', 'b']);
    assert.deepEqual(ordered(moved).order, ['b', 'a', 'c']);
  }
  const managed = { ...a, id: 'managed', managed: true };
  const result = ordered(next, [a, managed, b, c]);
  assert.deepEqual(result.order, ['b', 'managed', 'a', 'c']);
  assert.equal(result.lookup.has('managed'), false);
  assert.equal(result.lookup.get('a'), result.lookup.get('b'));
  assert.equal(moveSessionRow(next, list, 'a', 'not-visible', 'before'), next);
  assert.equal(moveSessionRow(next, list, 'a', 'a', 'after'), next);
});

test('two projects store independent manual positions using only session IDs', () => {
  const left = moveSessionRow(new Map(), list, 'b', 'a', 'before');
  const other = { key: 'project:/private/other', ids: ['y', 'z'] };
  const right = moveSessionRow(left, other, 'y', 'z', 'after');
  assert.deepEqual(ordered(right).order, ['b', 'a', 'c']);
  assert.deepEqual(ordered(right, other.ids.map(id => ({ ...a, id })), other.key).order, ['z', 'y']);
  assert.deepEqual(ordered(readSessionOrders('corrupted')).order, ids);
  assert.deepEqual(ordered(readSessionOrders('[["project",["bad","bad",3,"c"]]]')).order, ['a', 'b', 'c']);
});

test('release-only row reorder is single-use, threshold-bound, cancellable and never authorizes other targets', () => {
  const start = () => new SessionPointer(5, a, 'selected', 50, 50);
  const key = 'row:after:b';
  const direct = start();
  assert.equal(direct.release(5, 'selected', key, 50, 86), true);
  assert.equal(direct.release(5, 'selected', key, 50, 86), false);
  assert.equal(start().release(5, 'selected', key, 52, 53), false);
  assert.equal(start().release(5, 'other', key, 50, 86), false);
  assert.equal(start().release(6, 'selected', key, 50, 86), false);
  const blurred = start();
  blurred.move(5, 50, 79, key);
  blurred.cancel();
  assert.equal(blurred.release(5, 'selected', key, 50, 86), false);
  const sparse = start();
  sparse.limitToRows();
  assert.equal(sparse.release(5, 'selected', key, 50, 86), true);
  for (const target of ['pin', 'project:/private/second', 'section:group', undefined]) {
    const guarded = start();
    guarded.move(5, 50, 80, target);
    guarded.limitToRows();
    assert.equal(guarded.release(5, 'selected', target, 50, 86), false);
  }
});
