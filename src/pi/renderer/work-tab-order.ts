import type { WorkContentTab } from './WorkTools';

type Tab = Pick<WorkContentTab, 'id' | 'kind'>;

// Opaque local sort keys only. Route IDs can include full paths or URLs.
// This is a stable fingerprint, not an authentication or encryption scheme.
export function fingerprint(value: string) {
  let a = 0x811c9dc5, b = 0x9e3779b9;
  for (let i = 0; i < value.length; i++) {
    a = Math.imul(a ^ value.charCodeAt(i), 0x01000193);
    b = Math.imul(b ^ value.charCodeAt(i), 0x5bd1e995);
  }
  return [a,b].map(n => (n >>> 0).toString(16).padStart(8,'0')).join('');
}

function tabKey(t: Tab) {
  // The single changes pane can point at a different turn after navigation.
  return fingerprint(t.kind === 'changes' ? 'changes' : t.kind + ':' + t.id);
}

function storageKey(sessionId: string) {
  return 'friend.work-tab-order.v1.' + fingerprint(sessionId);
}

export function readTabOrder(sessionId?: string): string[] {
  if (!sessionId) return [];
  try {
    const order: unknown = JSON.parse(localStorage.getItem(storageKey(sessionId)) ?? '[]');
    if (Array.isArray(order) && order.every(k => typeof k === 'string' && /^[a-f0-9]{16}$/.test(k))
        && new Set(order).size === order.length) return order;
  } catch { /* Storage may be unavailable or malformed. */ }
  return [];
}

export function saveTabOrder(sessionId: string | undefined, order: string[]) {
  if (!sessionId) return;
  try {
    localStorage.setItem(storageKey(sessionId), JSON.stringify(order));
  } catch { /* Keep the in-memory order even if storage is full. */ }
}

export function orderedTabs<T extends Tab>(items: T[], order: string[]) {
  if (!order.length) return items;
  const rank = new Map(order.map((key, i) => [key,i]));
  return items.map(item => ({item, rank: rank.get(tabKey(item)) ?? order.length}))
    .sort((a,b) => a.rank - b.rank).map(t => t.item);
}

// Only live items can move. Remember hidden positions for later without
// constructing tabs, restoring callbacks or affecting selection.
export function moveTab(items: Tab[], order: string[], from: number, to: number) {
  if (from === to || !items[from] || !items[to]) return order;
  const keys = items.map(tabKey);
  const visible = new Set(keys);
  if (visible.size !== items.length) return order;
  const slots = new Set([...order, ...keys]);
  keys.splice(to, 0, ...keys.splice(from, 1));
  let next = 0;
  const hidden = [...slots].filter(k => !visible.has(k));
  const forget = new Set(hidden.slice(0, Math.max(0, hidden.length - 128)));
  return [...slots].filter(k => !forget.has(k)).map(k => visible.has(k) ? keys[next++] : k);
}

// Landing anywhere on another tab swaps past it, even when a quick drag
// ends on the near half. A gap is the insertion point between its neighbours.
export function dropIndex(boxes: {left: number; right: number}[], from: number, x: number) {
  for (const [i, box] of boxes.entries()) {
    if (x < box.left) return i > from ? i - 1 : i;
    if (x <= box.right) return i;
  }
  return boxes.length - 1;
}

export function startTabDrag(strip: HTMLElement, button: HTMLElement, down: PointerEvent,
    suppressClick: () => void, move: (from: number, to: number) => void) {
  const tabs = [...strip.querySelectorAll<HTMLElement>('[data-work-tab]')];
  const from = tabs.indexOf(button.parentElement!);
  if (from < 0 || tabs.length < 2 || down.button !== 0 || down.isPrimary === false) return;
  const origin = tabs[from];
  const id = down.pointerId;
  const capture = {capture:true};
  let x = down.clientX, y = down.clientY;
  let dragging = false, done = false;
  let line: HTMLElement | undefined;
  let frame = 0;

  function update() {
    const bounds = strip.getBoundingClientRect();
    const inside = y >= bounds.top - 12 && y <= bounds.bottom + 12 &&
      x >= bounds.left - 12 && x <= bounds.right + 12;
    const to = inside ? dropIndex(tabs.map(t => t.getBoundingClientRect()), from, x) : from;
    const target = to !== from ? tabs[to] : undefined;
    if (target !== line) {
      line?.removeAttribute('data-insert');
      line = target;
      line?.setAttribute('data-insert', to < from ? 'before' : 'after');
    }
    if (inside && !frame) {
      const speed = x < bounds.left + 24 ? -10 : x > bounds.right - 24 ? 10 : 0;
      if (speed && (speed < 0 ? strip.scrollLeft > 0 : strip.scrollLeft + strip.clientWidth < strip.scrollWidth)) {
        frame = requestAnimationFrame(() => {
          frame = 0;
          strip.scrollLeft += speed;
          update();
        });
      }
    }
    return to;
  }

  function pointer(e: PointerEvent) {
    if (done || e.pointerId !== id) return;
    x = e.clientX;
    y = e.clientY;
    if (!dragging && Math.abs(x - down.clientX) >= 4) {
      dragging = true;
      suppressClick();
      origin.setAttribute('data-moving', '');
    }
    // Pointerup can be the first event after pointerdown.
    const to = dragging ? update() : from;
    if (e.type === 'pointerup') {
      finish();
      if (from !== to) move(from, to);
    }
  }
  function scroll() {
    if (dragging) update();
  }
  function key(e: KeyboardEvent) {
    if (e.key !== 'Escape') return;
    e.preventDefault();
    e.stopPropagation();
    cancel();
  }
  function cancel() {
    if (!done) suppressClick();
    finish();
  }
  function finish() {
    if (done) return;
    done = true;
    if (frame) cancelAnimationFrame(frame);
    origin.removeAttribute('data-moving');
    line?.removeAttribute('data-insert');
    strip.removeEventListener('scroll', scroll);
    button.removeEventListener('lostpointercapture', cancel);
    window.removeEventListener('pointermove', pointer, capture);
    window.removeEventListener('pointerup', pointer, capture);
    window.removeEventListener('pointercancel', cancel, capture);
    window.removeEventListener('blur', cancel);
    window.removeEventListener('keydown', key, capture);
    if (button.hasPointerCapture?.(id)) button.releasePointerCapture(id);
  }
  // If the platform already released capture, window listeners still
  // receive the final pointerup for a quick in-window drag.
  try { button.setPointerCapture(id); } catch { /* No active pointer. */ }
  button.addEventListener('lostpointercapture', cancel);
  strip.addEventListener('scroll', scroll);
  window.addEventListener('pointermove', pointer, capture);
  window.addEventListener('pointerup', pointer, capture);
  window.addEventListener('pointercancel', cancel, capture);
  window.addEventListener('blur', cancel);
  window.addEventListener('keydown', key, capture);
  return cancel;
}
