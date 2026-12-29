import type { View } from '../shared';

export type ContextMotionView = Pick<View, 'contextUsage'> &
  Partial<Pick<View, 'session' | 'modelActive' | 'pending' | 'compaction' | 'context'>>;

export function contextMotion(view: ContextMotionView) {
  const { session } = view;
  const identity = session?.id && session.model
    ? JSON.stringify([session.kind, session.id, session.profileId, session.model, session.thinkingChoice])
    : '';
  const at = (view.compaction ?? view.context?.compaction)?.at;
  return {
    identity,
    // Personal buffers deltas and also shows delegated approvals. Its own waits are
    // excluded by the host's per-runner modelActive signal, not that shared list.
    working: !!identity && session?.status === 'running' && view.modelActive === true &&
      (session.kind === 'assistant' || !view.pending?.length),
    failed: session?.status === 'failed' || session?.status === 'interrupted',
    compactedAt: at !== undefined && Number.isSafeInteger(at) && at > 0 ? at : undefined,
    limit: view.contextUsage?.window?.limit,
  };
}

type Reading = { fraction: number; limit: number };

/** One tracker per mounted ring. A new summary clears the measured window until the next reply. */
export class CompressionTracker {
  private identity = '';
  private latestAt = 0;
  private previous?: Reading;
  private pending?: Reading;

  // A summary awaiting its first measured reply must not flash on return
  // from an inactive window. Keep its timestamp to reject history replays.
  cancelPending() {
    this.pending = undefined;
  }

  update(input: ReturnType<typeof contextMotion>, fraction: number | undefined): number | undefined {
    const { identity, compactedAt, limit, failed } = input;
    const at = compactedAt ?? 0;
    if (identity !== this.identity) {
      this.identity = identity;
      this.latestAt = at;
      this.previous = this.pending = undefined;
    }
    // The summary can arrive before its optional reason. Ignore replayed/older timestamps.
    const from = at > this.latestAt ? this.previous : this.pending;
    this.previous = this.pending = undefined;
    if (!identity || at < this.latestAt) return;
    this.latestAt = at;
    if (failed) return;
    if (fraction === undefined && limit === undefined) {
      this.pending = from;
      return;
    }
    if (fraction === undefined || !Number.isFinite(fraction) || fraction < 0 || fraction > 1 ||
        limit === undefined || !Number.isSafeInteger(limit) || limit <= 0) return;
    this.previous = { fraction, limit };
    // Consume on the first measurement, even if usage stayed flat or grew.
    if (from && limit === from.limit && fraction < from.fraction) return from.fraction;
  }
}
