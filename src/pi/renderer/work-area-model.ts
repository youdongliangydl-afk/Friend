import type { PageAreaReference } from './page-area-reference';

type Size = Pick<PageAreaReference, 'viewportWidth' | 'viewportHeight'>;
type Offset = Pick<PageAreaReference, 'scrollX' | 'scrollY'>;
type Selection = Pick<PageAreaReference, 'x' | 'y' | 'width' | 'height'> & Offset;
export type AreaEdit = Size & Offset & Pick<PageAreaReference, 'hash' | 'comment' | 'id'> & {
  selected?: Selection;
  stale?: boolean;
};
export type PreviewState = {
  mode: 'fit' | 'phone' | 'both';
  width: number;
  area?: AreaEdit;
};

// Per-window, per-project state. Never cache page contents or put unsent opinions
// into web storage. Opening the file again always requires a new scoped read.
const previews = new Map<string, PreviewState>();
export function rememberPreview(key: string, state: PreviewState) {
  previews.delete(key);
  previews.set(key, state);
  if (previews.size > 100) previews.delete(previews.keys().next().value!);
}
export function savedPreview(key: string): PreviewState {
  const state = previews.get(key);
  if (!state) return { mode: 'both', width: 390 };
  const area = state.area;
  // Return to the exact viewport the user annotated, even after browsing further.
  return area?.selected ? {
    ...state, area: { ...area, scrollX: area.selected.scrollX, scrollY: area.selected.scrollY },
  } : state;
}

export function reselectArea(ref: PageAreaReference, hash: string): AreaEdit {
  const { id, comment, viewportWidth, viewportHeight, scrollX, scrollY } = ref;
  return { id, comment, hash, viewportWidth, viewportHeight, scrollX, scrollY };
}
export function currentArea(area: AreaEdit, hash: string) {
  return area.hash === hash ? area : { ...area, hash, selected: undefined, stale: true };
}

type Point = { x: number; y: number };
export function areaPoint(rect: Pick<DOMRect, 'left' | 'top' | 'width' | 'height'>, size: Size,
  clientX: number, clientY: number): Point {
  const point = (value: number, displayed: number, extent: number) =>
    Math.max(0, Math.min(extent, Math.round(value * extent / displayed)));
  return {
    x: point(clientX - rect.left, rect.width, size.viewportWidth),
    y: point(clientY - rect.top, rect.height, size.viewportHeight),
  };
}
export function areaBox(from: Point, to: Point, {scrollX, scrollY}: Offset): Selection | undefined {
  const width = Math.abs(from.x - to.x);
  const height = Math.abs(from.y - to.y);
  if (width < 3 || height < 3) return;
  return { x: Math.min(from.x, to.x), y: Math.min(from.y, to.y), width, height, scrollX, scrollY };
}

export function areaReference(area: AreaEdit, sessionId: string, workspace: string, path: string): PageAreaReference | undefined {
  const { id, selected, hash, comment, stale, viewportWidth, viewportHeight } = area;
  if (stale || !selected || !hash || !comment.trim()) return;
  return { id, sessionId, workspace, path, hash, viewportWidth, viewportHeight, comment, ...selected };
}
