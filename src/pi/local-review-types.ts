/** Public types for the owner-scoped local weekly review store. */

/** Explicit, user-controlled scope for one owner's private review board. */
export interface LocalReviewScope {
  /** Canonical workspace paths the user explicitly permitted. Never inferred from defaults. */
  projects: string[];
  /** Stable session ids the user explicitly excluded. */
  excluded: string[];
}

/**
 * One user-written checklist entry.
 * The board is a single persistent list: no week rollover, no archive and no automatic clearing.
 */
export interface LocalReviewItem {
  id: string;
  text: string;
  checked: boolean;
  createdAt: number;
  updatedAt: number;
  /** Completion time while checked; null when unchecked. */
  checkedAt: number | null;
}

/**
 * Explicit binding to one visible source.
 * Only the stable session id is stored; foreign titles, bodies and files are never cached here.
 */
export interface LocalReviewBinding {
  id: string;
  sourceId: string;
  createdAt: number;
}

/** Public projection safe to hand to the owner's own UI. */
export interface LocalReviewView {
  scope: LocalReviewScope;
  items: LocalReviewItem[];
  bindings: LocalReviewBinding[];
  revision: number;
}

/** Typed operations accepted by LocalReviewStore.apply. Retries must reuse the same opId. */
export type LocalReviewOp =
  | { opId: string; type: 'item.add'; text: string }
  | { opId: string; type: 'item.setChecked'; itemId: string; checked: boolean }
  | { opId: string; type: 'item.remove'; itemId: string }
  | { opId: string; type: 'source.bind'; sourceId: string }
  | { opId: string; type: 'source.unbind'; bindingId: string };

export type LocalReviewErrorCode =
  | 'invalid-input'
  | 'forbidden'
  | 'not-found'
  | 'duplicate'
  | 'conflict'
  | 'capacity'
  | 'corrupt'
  | 'read'
  | 'write';
