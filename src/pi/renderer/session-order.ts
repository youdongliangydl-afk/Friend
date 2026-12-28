import type { Session } from '../shared';

export const sessionOrderKey = 'friend:work-session-order-v1';
export type SessionOrders = Map<string, string[]>;
export type RowList = { key: string; ids: string[] };
export type Side = 'before' | 'after';

// Runtime keys identify the precise list, including its workspace. Persist
// only category and opaque session IDs, never a folder path or group title.
function category(key: string) { return key.split(':', 1)[0]; }

// Lists of the same kind share one immutable order. Reuse its index while
// rendering multiple projects or receiving progress updates.
const ranks = new WeakMap<string[], Map<string, number>>();
function rankOf(ids: string[]) {
  let rank = ranks.get(ids);
  if (!rank) {
    rank = new Map(ids.map((id, index) => [id, index]));
    ranks.set(ids, rank);
  }
  return rank;
}

export function readSessionOrders(raw: string | null): SessionOrders {
  const result: SessionOrders = new Map();
  if (!raw) return result;
  try {
    const saved: unknown = JSON.parse(raw);
    if (Array.isArray(saved)) for (const entry of saved) {
      if (!Array.isArray(entry) || typeof entry[0] !== 'string' || !Array.isArray(entry[1])) continue;
      const ids = new Set(entry[1].filter((id): id is string => typeof id === 'string' && !!id));
      if (ids.size > 1 && ['project', 'pinned', 'section', 'flat'].includes(entry[0])) result.set(entry[0], [...ids]);
    }
  } catch { /* A damaged local preference must not hide current sessions. */ }
  return result;
}

// Identity and membership always come from the filtered Work snapshot. New
// rows retain their recency order. Non-editable rows keep their original slots.
export function orderedSessionRows(
  rows: Session[], key: string, orders: SessionOrders, canOrder: (session: Session) => boolean,
  lists: Map<string, RowList>,
) {
  const allowed = rows.filter(canOrder);
  const order = orders.get(category(key));
  if (order && allowed.length > 1) {
    const index = rankOf(order);
    allowed.sort((a, b) => (index.get(a.id) ?? -1) - (index.get(b.id) ?? -1));
  }
  const list = { key, ids: allowed.map(row => row.id) };
  for (const row of allowed) lists.set(row.id, list);
  let position = 0;
  return order ? rows.map(row => canOrder(row) ? allowed[position++] : row) : rows;
}

export function insertionSide(list: RowList, from: string, target: string, y: number, top: number, height: number): Side {
  const offset = y - top - height / 2;
  if (Math.abs(offset) <= Math.max(3, height * 0.18)) return list.ids.indexOf(from) < list.ids.indexOf(target) ? 'after' : 'before';
  return offset < 0 ? 'before' : 'after';
}

export function moveSessionRow(
  orders: SessionOrders, list: RowList, from: string, target: string, side: Side,
): SessionOrders {
  const ids = list.ids;
  if (from === target || !ids.includes(from) || !ids.includes(target)) return orders;
  const visible = ids.filter(id => id !== from);
  visible.splice(visible.indexOf(target) + Number(side === 'after'), 0, from);
  if (visible.every((id, index) => id === ids[index])) return orders;
  // Reordering a filtered list must not evict hidden pins, branches or sections.
  const old = orders.get(category(list.key)) ?? [];
  const previous = new Set(old);
  const current = new Set(ids);
  const slots = [...ids.filter(id => !previous.has(id)), ...old];
  let offset = 0;
  return new Map(orders).set(category(list.key), slots.map(id => current.has(id) ? visible[offset++] : id));
}
