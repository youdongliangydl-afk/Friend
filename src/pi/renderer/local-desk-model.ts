import type { LocalDeskRequest, LocalDeskRow, LocalDeskView } from '../local-desk-contract';

// Pure projection helpers for the always-on progress strip. Nothing here reads a
// conversation, the file system or localStorage: the host projection is the only source.
export type DeskGroup = LocalDeskRow['group'];
export type DeskItem = LocalDeskView['items'][number];
export type DeskPreview = NonNullable<LocalDeskView['preview']>;

export const deskGroups: readonly DeskGroup[] = ['attention', 'working', 'finished'];
export const deskGroupLabels: Record<DeskGroup, string> = {
  attention: '待你处理',
  working: '进行中',
  finished: '最近结束',
};

export type DeskMutation =
  | { op: 'project'; enabled: boolean }
  | { op: 'exclude'; excluded: boolean }
  | { op: 'add'; text: string }
  | { op: 'check'; itemId: string; checked: boolean }
  | { op: 'remove'; itemId: string }
  | { op: 'bind'; sourceId: string; bound: boolean }
  | { op: 'locate'; sourceId: string }
  | { op: 'openFile'; sourceId: string; version: string };

/** A preview kept across refreshes, tied to the owner and source it was read under. */
export type HeldPreview = DeskPreview & { sourceId: string; ownerId: string };

export interface DeskFileEntry {
  key: string;
  path: string;
  version: string;
  name: string;
}

export function isDeskGroup(value: unknown): value is DeskGroup {
  return value === 'attention' || value === 'working' || value === 'finished';
}

/** Null unless the host returned a usable grant for this session. */
export function ownerIdOf(view: LocalDeskView | undefined): string | null {
  const ownerId = view?.ownerId;
  return typeof ownerId === 'string' && ownerId ? ownerId : null;
}

export function readRequest(sessionId: string): LocalDeskRequest {
  return { sessionId, op: 'read' };
}

/** Every mutation carries the ownerId of the read that produced the current view. */
export function mutationRequest(
  sessionId: string,
  ownerId: string | null,
  mutation: DeskMutation,
): LocalDeskRequest | undefined {
  if (!ownerId) return undefined;
  switch (mutation.op) {
    case 'project':
      return { sessionId, ownerId, op: 'project', enabled: mutation.enabled };
    case 'exclude':
      return { sessionId, ownerId, op: 'exclude', excluded: mutation.excluded };
    case 'add':
      return { sessionId, ownerId, op: 'add', text: mutation.text };
    case 'check':
      return { sessionId, ownerId, op: 'check', itemId: mutation.itemId, checked: mutation.checked };
    case 'remove':
      return { sessionId, ownerId, op: 'remove', itemId: mutation.itemId };
    case 'bind':
      return { sessionId, ownerId, op: 'bind', sourceId: mutation.sourceId, bound: mutation.bound };
    case 'locate':
      return { sessionId, ownerId, op: 'locate', sourceId: mutation.sourceId };
    case 'openFile':
      return { sessionId, ownerId, op: 'openFile', sourceId: mutation.sourceId, version: mutation.version };
  }
}

/**
 * Personal context: the read and every binding, checklist or snapshot mutation act on
 * the assistant itself, so they name the owner as the session. Project and exclude are
 * refused here: they must name an ordinary or task session the user explicitly picked.
 */
export function personalMutationRequest(ownerId: string, mutation: DeskMutation): LocalDeskRequest | undefined {
  if (!ownerId) return undefined;
  if (mutation.op === 'project' || mutation.op === 'exclude') return undefined;
  return mutationRequest(ownerId, ownerId, mutation);
}

/** Project and exclude name the session the user picked from 可见范围, never the assistant. */
export function scopeMutationRequest(
  ownerId: string,
  targetSessionId: string,
  mutation: Extract<DeskMutation, { op: 'project' | 'exclude' }>,
): LocalDeskRequest | undefined {
  if (!ownerId || !targetSessionId) return undefined;
  return mutationRequest(targetSessionId, ownerId, mutation);
}

/**
 * Rows the strip may show and count. Fails closed: no owner, an unprojected
 * relation, an unknown group or an excluded session contributes nothing.
 */
export function visibleRows(view: LocalDeskView | undefined, sessionId: string): LocalDeskRow[] {
  if (!view || ownerIdOf(view) === null) return [];
  const rows = Array.isArray(view.rows) ? view.rows : [];
  const seen = new Set<string>();
  const out: LocalDeskRow[] = [];
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    if (typeof row.id !== 'string' || !row.id) continue;
    if (typeof row.sessionId !== 'string' || !row.sessionId) continue;
    if (typeof row.title !== 'string' || !row.title.trim()) continue;
    if (!isDeskGroup(row.group)) continue;
    // Only an explicitly projected relation is observable; anything else is dropped.
    if (row.relation !== 'observed' && row.relation !== 'managed') continue;
    if (view.sessionExcluded === true && row.sessionId === sessionId) continue;
    if (seen.has(row.id)) continue;
    seen.add(row.id);
    out.push(row);
  }
  return out;
}

export function groupRows(rows: LocalDeskRow[]): Record<DeskGroup, LocalDeskRow[]> {
  const groups: Record<DeskGroup, LocalDeskRow[]> = { attention: [], working: [], finished: [] };
  for (const row of rows) if (isDeskGroup(row.group)) groups[row.group].push(row);
  return groups;
}

export function deskCounts(view: LocalDeskView | undefined, sessionId: string) {
  const groups = groupRows(visibleRows(view, sessionId));
  return { attention: groups.attention.length, working: groups.working.length, finished: groups.finished.length };
}

/** One always-on line. Counts come from the same rows the detail lists. */
export function summaryLine(view: LocalDeskView | undefined, sessionId: string): string {
  if (!view) return '';
  if (ownerIdOf(view) === null) return '暂无授权范围 · 请在侧栏打开「个人助理」初始化';
  if (view.sessionExcluded === true) return '本会话已排除在可见范围外';
  const counts = deskCounts(view, sessionId);
  const parts: string[] = [];
  if (counts.attention) parts.push(counts.attention + ' 项待你处理');
  if (counts.working) parts.push(counts.working + ' 项进行中');
  // The line leads with what waits on the user; finished work only fills an otherwise empty line.
  if (!parts.length) {
    parts.push('当前授权范围内没有待处理或进行中的事项');
    if (counts.finished) parts.push(counts.finished + ' 项最近结束');
  }
  return parts.join(' · ');
}

export function rowSourceId(row: LocalDeskRow): string {
  return row.id;
}

export function findRow(
  view: LocalDeskView | undefined,
  sessionId: string,
  sourceId: string,
): LocalDeskRow | undefined {
  return visibleRows(view, sessionId).find((row) => rowSourceId(row) === sourceId);
}

/**
 * Ids the user explicitly bound to this review board. This is board membership only,
 * never an authorization list: what may be seen always comes from the projected rows.
 */
export function boundSources(view: LocalDeskView | undefined): string[] {
  if (!view || ownerIdOf(view) === null) return [];
  const sources = Array.isArray(view.sources) ? view.sources : [];
  const out: string[] = [];
  for (const source of sources) {
    if (typeof source !== 'string' || !source) continue;
    if (!out.includes(source)) out.push(source);
  }
  return out;
}

export function isBound(view: LocalDeskView | undefined, sourceId: string): boolean {
  return boundSources(view).includes(sourceId);
}

/** Board entries: bound ids that are still visible, always named by the current row. */
export function boardRows(view: LocalDeskView | undefined, sessionId: string): LocalDeskRow[] {
  const bound = boundSources(view);
  if (!bound.length) return [];
  return visibleRows(view, sessionId).filter((row) => bound.includes(rowSourceId(row)));
}

/** Visible rows the user has not put on the board yet. */
export function bindableRows(view: LocalDeskView | undefined, sessionId: string): LocalDeskRow[] {
  const bound = boundSources(view);
  return visibleRows(view, sessionId).filter((row) => !bound.includes(rowSourceId(row)));
}

export function relationLabel(row: LocalDeskRow): string {
  return row.relation === 'managed' ? '已接手' : '仅观察';
}

/** Missing facts read as unknown; the strip never fills them from a conversation. */
export function textOrUnknown(value: unknown): string {
  return typeof value === 'string' && value.trim() ? value : '未知';
}

export function rowNextLabel(row: LocalDeskRow): string | undefined {
  const next = row.next;
  return typeof next === 'string' && next.trim() ? next : undefined;
}

export function formatDeskTime(at: unknown): string {
  if (typeof at !== 'number' || !Number.isFinite(at) || at <= 0) return '未知';
  const date = new Date(at);
  if (Number.isNaN(date.getTime())) return '未知';
  return new Intl.DateTimeFormat('zh-CN', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(date);
}

/** Only an exact pinned version may be opened; today's same-named file never counts. */
export function openableFiles(row: LocalDeskRow): DeskFileEntry[] {
  const files = Array.isArray(row.files) ? row.files : [];
  const out: DeskFileEntry[] = [];
  for (const file of files) {
    if (!file || typeof file.path !== 'string' || !file.path) continue;
    if (typeof file.version !== 'string' || !file.version) continue;
    const key = file.path + '@' + file.version;
    if (out.some((entry) => entry.key === key)) continue;
    out.push({
      key,
      path: file.path,
      version: file.version,
      name: file.path.split(/[\\/]/).filter(Boolean).pop() || file.path,
    });
  }
  return out;
}

export function reviewItems(view: LocalDeskView | undefined): DeskItem[] {
  if (!view || ownerIdOf(view) === null) return [];
  const items = Array.isArray(view.items) ? view.items : [];
  return items.filter(
    (item) => !!item && typeof item.id === 'string' && !!item.id && typeof item.text === 'string',
  );
}

export function canToggleProject(view: LocalDeskView | undefined): boolean {
  return !!view && ownerIdOf(view) !== null && view.canObserveProject === true;
}

export function previewStillVisible(
  view: LocalDeskView | undefined,
  sessionId: string,
  sourceId: string,
  path: string,
  version: string,
): boolean {
  const row = findRow(view, sessionId, sourceId);
  if (!row) return false;
  const files = Array.isArray(row.files) ? row.files : [];
  return files.some((file) => !!file && file.path === path && file.version === version);
}

/** Accepts a preview only from the explicit openFile answer, under the same owner. */
export function holdPreview(
  view: LocalDeskView,
  sessionId: string,
  sourceId: string,
  ownerId: string,
): HeldPreview | undefined {
  const preview = view.preview;
  if (!preview || ownerIdOf(view) !== ownerId) return undefined;
  if (typeof preview.path !== 'string' || !preview.path) return undefined;
  if (typeof preview.version !== 'string' || !preview.version) return undefined;
  if (typeof preview.text !== 'string') return undefined;
  if (!previewStillVisible(view, sessionId, sourceId, preview.path, preview.version)) return undefined;
  return {
    path: preview.path,
    version: preview.version,
    text: preview.text,
    truncated: preview.truncated === true,
    sourceId,
    ownerId,
  };
}

/** A revoked source, a new owner or a vanished version drops the text at once. */
export function retainPreview(
  view: LocalDeskView | undefined,
  sessionId: string,
  held: HeldPreview | undefined,
): HeldPreview | undefined {
  if (!held || !view) return undefined;
  if (ownerIdOf(view) !== held.ownerId) return undefined;
  if (!previewStillVisible(view, sessionId, held.sourceId, held.path, held.version)) return undefined;
  return held;
}
