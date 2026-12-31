import type { Bridge, Session } from '../shared';
import { htmlPath } from './work-preview-model';

export const pageAreaCommentLimit = 4000;
export type PageAreaReference = Readonly<{
  id?: string;
  sessionId: string;
  workspace: string;
  path: string;
  hash: string;
  viewportWidth: number;
  viewportHeight: number;
  scrollX: number;
  scrollY: number;
  x: number;
  y: number;
  width: number;
  height: number;
  comment: string;
}>;

type Owner = Pick<Session, 'id' | 'workspace'>;
export type DraftArea = PageAreaReference & { id: string; commentStart: number };

export function matchesArea(owner: Owner, area: PageAreaReference) {
  return area.sessionId === owner.id && area.workspace === owner.workspace && !!area.workspace &&
    htmlPath(area.path) && !area.path.includes('\\') && area.path.split('/').every(part => part && part !== '.') &&
    !!area.hash && /^[a-z0-9_-]+$/i.test(area.hash) &&
    [area.x, area.y, area.width, area.height, area.viewportWidth, area.viewportHeight].every(Number.isSafeInteger) &&
    area.x >= 0 && area.y >= 0 && area.width > 0 && area.height > 0 &&
    area.x + area.width <= area.viewportWidth && area.y + area.height <= area.viewportHeight &&
    [area.scrollX, area.scrollY].every(n => Number.isFinite(n) && n >= 0) &&
    !!area.comment.trim() && area.comment.length <= pageAreaCommentLimit;
}

export class AreaVersionError extends Error {
  constructor(readonly area: PageAreaReference, readonly changed: boolean) {
    super(changed ? '文件已更新，请重新框选。' : '无法核对文件，请重新打开预览。');
  }
}

// A confirmed change invalidates this particular selection, even if the file is
// later restored. Reselecting creates a new object. A failed read is retryable.
const changedAreas = new WeakSet<PageAreaReference>();
export function noteAreaVersion(area: PageAreaReference, hash?: string) {
  if (hash && hash !== area.hash && 'commentStart' in area) changedAreas.add(area);
}
export function changedArea(area: PageAreaReference) {
  return changedAreas.has(area);
}

// Never trust the last successful poll. Both Add and Send check the current
// project file through the same scoped reader used for Work source selections.
export async function checkPageAreas(owner: Owner, areas: readonly PageAreaReference[], bridge: Pick<Bridge, 'workFileHash'>) {
  if (!areas.every(area => matchesArea(owner, area))) throw Error('会话、项目或选区已变化，请重新框选。');
  const reads = new Map<string, Promise<string>>();
  await Promise.all(areas.map(async area => {
    let hash: string;
    try {
      const read = reads.get(area.path) ?? bridge.workFileHash(owner.id, area.path, owner.workspace);
      reads.set(area.path, read);
      hash = await read;
    } catch {
      throw new AreaVersionError(area, false);
    }
    noteAreaVersion(area, hash);
    if (changedArea(area) || area.hash !== hash) throw new AreaVersionError(area, !!hash);
  }));
}

export function areaLocation(area: PageAreaReference) {
  const { viewportWidth, viewportHeight, scrollX, scrollY, x, y, width, height } = area;
  return `视口 ${viewportWidth} × ${viewportHeight} px，滚动偏移 (${scrollX}, ${scrollY})，视口内左上角 (${x}, ${y})，大小 ${width} × ${height} px`;
}

// The editable message owns the comment. Reselecting just moves the reference
// unless the user also changed the comment in the preview. Never replace a
// substring by searching the draft (it could be part of an older instruction).
export function addPageArea(owner: Owner, draft: string, area: PageAreaReference, previous?: DraftArea) {
  if (!matchesArea(owner, area) || (area.id !== undefined && (!previous || previous.id !== area.id ||
      !matchesArea(owner, previous) || previous.path !== area.path))) throw Error('选区已变化，请重新框选。');
  let text = draft;
  let start = previous?.commentStart ?? 0;
  if (!previous || previous.comment !== area.comment) {
    const end = start + (previous?.comment.length ?? 0);
    if (previous && draft.slice(start, end) === previous.comment &&
        (!start || draft[start - 1] === '\n') && (end === draft.length || draft[end] === '\n')) {
      text = draft.slice(0, start) + area.comment + draft.slice(end);
    } else {
      const prefix = draft ? draft + '\n' : '';
      start = prefix.length;
      text = prefix + area.comment;
    }
  }
  const item: DraftArea = { ...area, id: crypto.randomUUID(), commentStart: start };
  if (text.length > 180_000) throw Error('草稿过长，请先缩短已有内容。');
  return { item, text };
}

export function withPageAreas(owner: Owner, body: string, areas: readonly DraftArea[]) {
  const parts = body ? [body] : [];
  for (const area of areas) {
    if (!matchesArea(owner, area)) throw Error('会话、项目或选区已变化，请重新框选。');
    parts.push(`网页预览区域「${area.path}」（版本 ${area.hash.slice(0, 12)}）\n${areaLocation(area)}`);
  }
  const result = parts.join('\n\n');
  if (result.length > 180_000) throw Error('消息过长，请缩短正文或引用。');
  return result;
}
