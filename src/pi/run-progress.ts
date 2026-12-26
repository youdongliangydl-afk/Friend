/** Display evidence only. Neither a progress row nor its sequence grants execution rights. */
export const runMilestoneKinds = [
  'created', 'dispatched', 'revised', 'waiting', 'ready', 'pending', 'timeout', 'cancelled',
  'invalid', 'interrupted', 'received', 'attention', 'decision', 'resumed', 'generated',
  'review', 'recovering', 'checked', 'blocked', 'done', 'ended', 'failed', 'stopped', 'withdrawn',
] as const;
export const runMilestoneReasons = [
  'transport', 'receipt', 'configuration', 'budget', 'expired', 'changed', 'authority',
  'uncertain', 'paused', 'stopped', 'restart', 'manual', 'quota', 'approval', 'question',
] as const;
export type RunMilestone = {
  seq: number;
  kind: typeof runMilestoneKinds[number];
  at: number;
  finished?: number;
  total?: number;
  reason?: typeof runMilestoneReasons[number];
  version?: number;
};
export type RunProgress = {
  runId: string;
  seq: number;
  milestones: RunMilestone[];
  /** Only on partial replies to a previously validated detail read. */
  after?: number;
};
export type RunProgressCursor = { taskId: string; sessionId: string; runId: string; seq: number };

export function progressId(id: unknown): id is string {
  return typeof id === 'string' && /^[a-zA-Z0-9_.:-]{1,256}$/u.test(id);
}
const count = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

export function progressCursor(value: unknown): value is RunProgressCursor {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const c = value as Partial<RunProgressCursor>;
  return Object.keys(value).length === 4 && ['taskId','sessionId','runId','seq'].every(k => Object.hasOwn(c,k)) &&
    progressId(c.taskId) && progressId(c.sessionId) &&
    progressId(c.runId) && count(c.seq) && c.seq > 0;
}

/** Require a contiguous, immutable prefix. Timestamps can tie or move backwards across sleep. */
export function parseRunProgress(value: unknown, prior?: RunProgress): RunProgress | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return;
  const { runId, seq, milestones, after = 0 } = value as Partial<RunProgress>;
  if (!progressId(runId) || !count(seq) || !seq || !count(after) || after > seq ||
      !Array.isArray(milestones) || milestones.length !== seq - after) return;
  const previous = prior?.runId === runId ? prior : undefined;
  if (after > (previous?.seq ?? 0)) return;
  const merged = previous?.milestones.slice() ?? [];
  for (let i = 0; i < milestones.length; i++) {
    const raw = milestones[i];
    if (!raw || typeof raw !== 'object') return;
    const { kind, at, finished, total, reason, version } = raw;
    const n = after + i + 1;
    if (raw.seq !== n || !runMilestoneKinds.includes(kind) || !count(at) || at > 8.64e15 ||
        (reason !== undefined && !runMilestoneReasons.includes(reason)) ||
        (version !== undefined && (!count(version) || !version)) ||
        ((finished !== undefined || total !== undefined) &&
          (!count(finished) || !count(total) || !total || finished > total))) return;
    const row: RunMilestone = {
      seq:n, kind, at,
      ...(finished !== undefined && {finished,total}), ...(reason && {reason}), ...(version && {version}),
    };
    if (n <= merged.length) {
      const old = merged[n-1];
      if (old.seq !== n || old.kind !== kind || old.at !== at || old.finished !== finished ||
          old.total !== total || old.reason !== reason || old.version !== version) return;
    } else merged.push(row);
  }
  return { runId, seq:merged.length, milestones:merged };
}
