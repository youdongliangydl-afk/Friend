import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import {
  reconcileReading, unreadReplies, type ConversationReading, type ReadingChange,
} from '../src/pi/renderer/conversation-reading';

// The layout fixture supplies only real scroll metrics and row positions. CSS.escape
// is a browser global and these synthetic ids contain only letters and digits.
const css = Object.getOwnPropertyDescriptor(globalThis, 'CSS');
if (!css) {
  Object.defineProperty(globalThis, 'CSS', { configurable: true, value: { escape: (s: string) => s } });
  after(() => { Reflect.deleteProperty(globalThis, 'CSS'); });
}
const first = { id: 'reply1', at: 100, text: 'private' };
const second = { id: 'reply2', at: 200 };
const third = { id: 'reply3', at: 201 };

function viewport() {
  const rows = new Map([['before', 0], ['reading', 200], ['after', 400]]);
  function row(id: string, y: number) {
    const top = y - box.scrollTop;
    return {
      dataset: { messageId: id },
      getClientRects: () => [1],
      getBoundingClientRect: () => ({ top, bottom: top + 200, height: 200 }),
    };
  }
  const box = {
    scrollTop: 0, scrollHeight: 1300, clientHeight: 500,
    getBoundingClientRect: () => ({ top: 0 }),
    querySelectorAll: () => Array.from(rows, ([id, y]) => row(id, y)),
    querySelector: (selector: string) => {
      const id = selector.split('"')[1];
      const y = rows.get(id);
      return y === undefined ? null : row(id, y);
    },
  };
  let saved: ConversationReading | undefined;
  function update(change: ReadingChange, last = first as { id: string; at: number }, gesture = false, id = 'owner') {
    const state = reconcileReading(box as unknown as HTMLElement, id, saved, change, last, gesture);
    assert.ok(state);
    saved = state;
    return state;
  }
  return { box, rows, update, restore: (state: ConversationReading) => { saved = state; } };
}

test('RC50 D06SR viewport clamp and stale scroll before resize do not detach a bottom reader', () => {
  const { box, update } = viewport();
  Object.assign(box, { scrollHeight: 4972, clientHeight: 666, scrollTop: 4307 });
  assert.equal(update('restore').latest, true);
  Object.assign(box, { clientHeight: 704, scrollTop: 4269 });
  assert.equal(update('layout').latest, true);
  Object.assign(box, { clientHeight: 642, scrollTop: 4307 });
  assert.equal(box.scrollHeight - box.clientHeight - box.scrollTop, 23);
  assert.equal(update('scroll').latest, true);
  Object.assign(box, { scrollHeight: 5564, clientHeight: 714 });
  assert.equal(update('layout', third).latest, true);
  assert.equal(box.scrollTop, 4850);
  assert.equal(update('scroll', third).latest, true);
});

test('both response orders and a late image keep the actual bottom in view', () => {
  for (const changes of [[260, 332], [332, 260], [592]]) {
    const { box, update } = viewport();
    update('restore');
    for (const growth of [...changes, 173]) {
      box.scrollHeight += growth;
      assert.equal(update('layout', second).latest, true);
      assert.equal(box.scrollTop, box.scrollHeight - box.clientHeight);
    }
  }
});

test('scrolling up by just one line while queue height changes is intentional', () => {
  const { box, update } = viewport();
  update('restore');
  box.scrollTop -= 18;
  box.clientHeight -= 62;
  assert.equal(update('scroll', first, true).latest, false);
  box.scrollHeight += 500;
  const saved = update('layout', second);
  assert.equal(box.scrollTop, 782);
  assert.equal(unreadReplies(saved, [first, second], false), 1);
  assert.equal(update('latest', second).latest, true);
  assert.equal(box.scrollTop, box.scrollHeight - box.clientHeight);
});

test('a user reading history stays put on stream, status and queue changes; replies count once', () => {
  const { box, update } = viewport();
  update('restore');
  box.scrollTop = 245;
  const away = update('scroll');
  assert.deepEqual(away.anchor, { id: 'reading', offset: -45 });
  assert.equal(unreadReplies(away, [first], false), 0);
  for (let i = 0; i < 4; i++) {
    box.scrollHeight += 25;
    const current = update('layout');
    assert.equal(unreadReplies(current, [first], true), 1);
    assert.equal(box.scrollTop, 245);
  }
  const saved = update('layout', second);
  assert.equal(unreadReplies(saved, [first, second], false), 1);
  assert.equal(unreadReplies(saved, [first, second, third], false), 2);
  assert.equal(unreadReplies(saved, [second, third], false), 2);
  assert.equal(unreadReplies(saved, [{ id: 'older', at: 50 }], false), 0);
  assert.equal(unreadReplies(update('latest', third), [first, second, third], false), 0);
});

test('an image above the reader, virtualized anchor loss and reattachment preserve the same line', () => {
  const { box, rows, update } = viewport();
  update('restore');
  box.scrollTop = 230;
  update('navigate');
  box.scrollHeight += 125;
  rows.set('reading', 325);
  assert.equal(update('layout').top, 355);
  rows.delete('reading');
  box.scrollHeight = 525;
  box.scrollTop = 25; // A shorter temporary window clamps the native scroll position.
  const virtual = update('layout');
  assert.equal(virtual.latest, false);
  assert.deepEqual(virtual.anchor, { id: 'reading', offset: -30 });
  box.scrollHeight = 1700;
  rows.set('reading', 510);
  assert.equal(update('layout').top, 540);
  assert.equal(update('scroll').latest, false);
});

test('returning from Work restores a scoped anchor, ignores hidden layouts and accounts for new replies', () => {
  const original = viewport();
  original.update('restore');
  original.box.scrollTop = 260;
  const saved = original.update('scroll');
  assert.equal(JSON.stringify(saved).includes('private'), false);
  const remount = viewport();
  remount.restore(saved);
  remount.box.clientHeight = 0;
  assert.equal(remount.update('restore', second), saved);
  remount.box.clientHeight = 400;
  remount.rows.set('reading', 340);
  const restored = remount.update('restore', second);
  assert.equal(restored.top, 400);
  assert.equal(unreadReplies(restored, [first, second], false), 1);
  const other = remount.update('restore', third, false, 'differentOwner');
  assert.equal(other.top, 900);
  assert.equal(other.latest, true);
  assert.equal(other.anchor, undefined);
});

test('history navigation and returning to the original report preserve the pre-jump position', () => {
  const history = viewport();
  const saved = history.update('restore');
  history.box.scrollTop = 230;
  const old = history.update('navigate');
  assert.equal(old.latest, false);
  history.box.scrollHeight += 280;
  assert.equal(history.update('layout', second).top, 230);
  history.restore(saved);
  assert.equal(history.update('restore', second).top, 1080);
});
