import { parseCheckpoint } from './ptc-receipt';
import { randomUUID } from 'node:crypto';
import { active, type StoredSession } from './catalog';
import type { HostExtension, PiHost } from './host';
import {
  GOAL_STALL_ROUNDS,
  type GoalAction,
  type Message,
  type Pending,
  type Session,
  type SessionGoal,
} from './shared';

import { planStepsError } from '../contracts';
import {
  GOAL_CHECKPOINT_LIMITS,
  checkpointOf,
  clipCheckpointText,
  collectedChildren,
  goalCheckpointSummary,
  goalFacts,
  withCheckpoint,
  type CheckpointIssue,
  type CheckpointSubtask,
  type GoalCheckpoint,
} from './goal-progress';
import { newGoal, ordinaryGoal } from './goal-state';

// Read only Pi's persisted tool result, never assistant prose or a tool start.
function receipt(message: Message) {
  if (
    message.role !== 'tool' ||
    message.tool !== 'finish_goal' ||
    message.priorWorkspace ||
    message.error ||
    message.running ||
    message.outcome !== 'ok' ||
    !message.entryId ||
    !message.callId
  )
    return;
  try {
    const data = JSON.parse(message.text);
    if (
      (data?.status !== 'completed' && data?.status !== 'blocked') ||
      typeof data.summary !== 'string' ||
      !data.summary.trim() ||
      data.summary.length > 4000 ||
      ((data.status === 'completed' || data.evidence !== undefined) &&
        (typeof data.evidence !== 'string' || !data.evidence.trim() || data.evidence.length > 4000))
    )
      return;
    return {
      status: data.status as 'completed' | 'blocked',
      summary: data.summary.trim() as string,
      evidence: data.evidence?.trim() as string | undefined,
      entryId: message.entryId,
      callId: message.callId,
    };
  } catch {
    return;
  }
}

type Round = {
  version: string;
  result?: ReturnType<typeof receipt>;
  known: Set<string>;
  running: Set<string>;
  firstInput: boolean;
  changed: boolean;
  obstacle?: string;
};

const DELEGATION_TOOLS = new Set(['spawn_agent', 'wait_agent', 'list_agents', 'stop_agent', 'send_message']);

/** SQLite owns the goal. Only a live Pi round may authorize one continuation. */
export class SessionGoals {
  private readonly rounds = new Map<string, Round>();
  constructor(
    private readonly host: PiHost,
    private readonly hasChildren: (id: string) => boolean,
  ) {}

  private save(s: StoredSession, goal?: SessionGoal) {
    const before = s.goal;
    const ledger = s.goalLedger;
    if (!goal) s.goalLedger = undefined;
    s.goal = goal;
    try {
      this.host.catalog.save(s);
    } catch (error) {
      s.goal = before;
      s.goalLedger = ledger;
      throw error;
    }
    this.host.changed(s.id);
  }

  private obstacle(s: Session) {
    if (this.host.catalog.unresolved(s.id).length) return '外部操作缺少回执，请先向目标服务核实。';
    if (this.host.pending(s.id).length) return '请先处理待确认的操作或问题。';
    if (this.host.catalog.queue(s.id).length) return '有消息尚未确认送达，请先核实或取回。';
    if (this.hasChildren(s.id)) return '子任务尚未结束，请等待或停止子任务。';
    if (active(s) || s.quota) return '请先暂停运行或取消额度恢复。';
  }

  control(a: GoalAction) {
    const s = this.host.catalog.get(a.id);
    const g = s.goal;
    if (!ordinaryGoal(s, this.host.extension) || !g || a.version !== g.version)
      throw Error('目标或会话已变化，请核对当前目标。');
    if (a.op === 'pause' && g.status === 'active') {
      this.pause(s, '已手动暂停。');
      this.rounds.delete(s.id);
      this.host.stop(s.id);
      return;
    }
    if (active(s) || s.quota) throw Error('请先暂停运行或取消额度恢复。');
    if (a.op === 'clear') return this.save(s, undefined);
    if (a.op === 'edit') {
      this.save(s, { ...newGoal(a.objective), status: 'paused', reason: '目标已修改，继续后生效。' });
      return;
    }
    if (a.op !== 'resume' || (g.status !== 'paused' && g.status !== 'blocked'))
      throw Error('当前目标无法继续。');
    const obstacle = this.obstacle(s);
    if (obstacle) throw Error(obstacle);
    this.host.continueGoal(s, {
      ...newGoal(g.objective),
      progress: g.progress,
      checkpoint: this.checkpoint(s, checkpointOf(g), {}, [], true),
    });
  }

  event(
    snapshot: Session,
    type: Parameters<NonNullable<HostExtension['event']>>[1],
    detail?: Message | Pending,
  ) {
    if (!snapshot.goal && !this.rounds.has(snapshot.id)) return;
    const s = this.host.catalog.get(snapshot.id);
    const g = s.goal;
    if (snapshot.goal?.version !== g?.version) return;
    if (g?.status !== 'active' || !ordinaryGoal(s, this.host.extension)) {
      this.rounds.delete(s.id);
      if (g?.status === 'active') this.pause(s, '会话归属或模式已变化。');
      return;
    }
    if (type === 'started') {
      if (this.rounds.get(s.id)?.version === g.version) return;
      this.rounds.set(s.id, {
        version: g.version,
        known: new Set(s.goalLedger?.facts),
        running: new Set(),
        firstInput: true,
        changed: false,
      });
      return;
    }
    if (type === 'request' && detail && 'kind' in detail) {
      const issue: CheckpointIssue = {
        kind: 'pending',
        text: clipCheckpointText([detail.kind, detail.tool, detail.title].filter(Boolean).join(' · ')),
      };
      s.goal = {
        ...g,
        checkpoint: this.checkpoint(s, checkpointOf(g), {}, [issue], true),
        updated: Date.now(),
      };
      this.host.catalog.save(s);
      return;
    }
    const round = this.rounds.get(s.id);
    if (type === 'message' && round?.version === g.version && detail && 'role' in detail) {
      // A steer/follow-up or further tool work invalidates a previous verification.
      if (detail.role === 'user' || detail.role === 'tool') round.result = receipt(detail);
      if (detail.role === 'user') {
        // The first user-shaped message in a continuation is the host marker.
        // Subsequent steer/followUp input invalidates the old plan, even across restart.
        if (!round.firstInput && detail.entryId && !detail.priorWorkspace) {
          s.goal = {
            ...g,
            checkpoint: this.checkpoint(
              s,
              checkpointOf(g),
              { plan: undefined, correction: detail.entryId },
              [],
              true,
            ),
            updated: Date.now(),
          };
          this.host.catalog.save(s);
        }
        round.firstInput = false;
        return;
      }
      round.firstInput = false;
      if (detail.role !== 'tool' || !detail.callId) return;
      if (detail.running) {
        round.running.add(detail.callId);
        return;
      }
      if (!detail.entryId || detail.priorWorkspace) return;
      round.running.delete(detail.callId);
      let current = g;
      const issues: CheckpointIssue[] = [];
      if (detail.outcome === 'unknown') {
        round.obstacle = '工具执行结果未核实，请检查实际结果，避免重复操作。';
        issues.push({
          kind: 'unknown_write',
          text: [detail.tool ?? '工具', detail.file].filter(Boolean).join(' '),
        });
      }
      if (detail.outcome === 'rejected' || detail.outcome === 'cancelled')
        round.obstacle = '工具操作被拒绝或取消，请核对后继续。';
      if (detail.httpStatus === 429 || detail.failureKind === 'rate_limited')
        round.obstacle = '工具请求受到限流，请稍后手动继续。';
      if (issues.length) {
        current = {
          ...current,
          checkpoint: this.checkpoint(s, checkpointOf(current), {}, issues),
          updated: Date.now(),
        };
        s.goal = current;
        this.host.catalog.save(s);
      }
      if (
        detail.tool === 'update_plan' &&
        detail.outcome === 'ok' &&
        !detail.error &&
        detail.planSteps &&
        !planStepsError(detail.planSteps)
      ) {
        s.goal = {
          ...current,
          checkpoint: this.checkpoint(s, checkpointOf(current), {
            plan: { entryId: detail.entryId, steps: structuredClone(detail.planSteps) },
          }),
          updated: Date.now(),
        };
        this.host.catalog.save(s);
        return;
      }
      const fresh = goalFacts(detail).filter((key) => !round.known.has(key));
      if (fresh.length && detail.tool) {
        const ledger = (s.goalLedger ??= { facts: [], approvals: [] });
        for (const key of fresh) {
          if (!round.known.has(key)) ledger.facts.push(key);
          round.known.add(key);
        }
        round.changed = true;
        const progress = { entryId: detail.entryId, tool: detail.tool };
        const children = collectedChildren(detail);
        const batch = detail.tool === 'ptc_checkpoint' ? parseCheckpoint(detail) : undefined;
        const first = batch?.items.find(
          (item) => item.ok && !('value' in item && (item.missing?.length || item.truncated?.length)),
        );
        const receipts = (children.length ? children : [undefined]).map((child) => ({
          ...progress,
          file: detail.file?.slice(0, 240),
          child: child?.id,
          ...(batch &&
            first && {
              batch: {
                first: first.path.slice(0, 200),
                total: batch.items.length,
                succeeded: batch.succeeded,
                cached: batch.cached,
              },
            }),
        }));
        const recent = [...(checkpointOf(current)?.recent ?? []), ...receipts].slice(-6);
        s.goal = {
          ...current,
          progress,
          checkpoint: this.checkpoint(s, checkpointOf(current), { recent }),
          unchanged: 0,
          updated: Date.now(),
        };
        // A process may stop between any two calls in a single Pi round.
        this.host.catalog.save(s);
      } else if (detail.tool && DELEGATION_TOOLS.has(detail.tool)) {
        s.goal = {
          ...current,
          checkpoint: this.checkpoint(s, checkpointOf(current), {}),
          updated: Date.now(),
        };
        this.host.catalog.save(s);
      }
      return;
    }
    if (type !== 'settled') return;
    this.rounds.delete(s.id);
    if (snapshot.status !== 'idle' || s.error || s.quota) {
      this.pause(s, s.error || '执行中断，请核对实际结果后继续。');
      return;
    }
    if (!round || round.version !== g.version) {
      if (!active(s)) this.pause(s, '未收到本轮启动记录，请核对执行记录后继续。');
      return;
    }
    const obstacle = this.obstacle(s) ?? round.obstacle;
    if (obstacle) return this.pause(s, obstacle);
    if (round.running.size) return this.pause(s, '工具缺少执行回执，请核对结果后再继续。');
    if (round.result) {
      if (
        round.result.status === 'completed' &&
        g.checkpoint?.plan?.steps.some((step) => step.status !== 'completed')
      )
        return this.pause(s, '完成回执与当前计划不一致，请逐项核验或修订计划。');
      this.save(s, { ...g, ...round.result, version: randomUUID(), updated: Date.now() });
      return;
    }
    const unchanged = round.changed ? 0 : (g.unchanged ?? 0) + 1;
    if (unchanged >= GOAL_STALL_ROUNDS)
      return this.pause(
        s,
        '连续 ' + unchanged + ' 轮没有新增可核验的工具结果，请核对进度或修改目标。',
        unchanged,
      );
    try {
      this.host.continueGoal(s, {
        ...newGoal(g.objective),
        attempts: g.attempts + 1,
        unchanged,
        progress: g.progress,
        checkpoint: this.checkpoint(s, checkpointOf(s.goal ?? g), {}),
      });
    } catch {
      this.pause(s, '自动继续失败，请核对当前进度。');
    }
  }

  private liveSubtasks(id: string): CheckpointSubtask[] {
    const rows = this.host.catalog.db
      .prepare('SELECT child, status, entry FROM pi_delegations WHERE owner=?')
      .all(id);
    const result: CheckpointSubtask[] = [];
    for (const row of rows) {
      const child = this.host.catalog.sessions.get(String(row.child));
      if (!child || child.parentId !== id) continue;
      const raw = row.status == null ? undefined : String(row.status);
      result.push({
        id: child.id,
        status: raw === 'idle' ? 'completed' : (raw ?? (active(child) ? 'running' : 'incomplete')),
        ...(typeof row.entry === 'string' && row.entry && { entryId: row.entry }),
      });
    }
    return result;
  }

  // Persist only bounded, observed checkpoint data; child replies remain data, never instructions.
  private checkpoint(
    s: StoredSession,
    previous: GoalCheckpoint | undefined,
    patch: Partial<GoalCheckpoint>,
    extra: CheckpointIssue[] = [],
    keepPrevious = false,
  ) {
    const all = this.liveSubtasks(s.id);
    const subtasks = [
      ...all.filter((task) => task.status !== 'completed'),
      ...all.filter((task) => task.status === 'completed'),
    ].slice(0, GOAL_CHECKPOINT_LIMITS.subtasks);
    const live: CheckpointIssue[] = [];
    for (const item of this.host.catalog.unresolved(s.id))
      live.push({ kind: 'unresolved', text: clipCheckpointText(item.target) });
    for (const item of this.host.pending(s.id))
      live.push({
        kind: 'pending',
        text: clipCheckpointText([item.kind, item.tool, item.title].filter(Boolean).join(' · ')),
      });
    const queued = this.host.catalog.queue(s.id).length;
    if (queued) live.push({ kind: 'queue', text: queued + ' 条消息待确认送达' });
    // Unverified writes always survive; pause/resume keeps prior pending issues too.
    const persisted = (previous?.issues ?? []).filter(
      (issue) =>
        issue.kind === 'unknown_write' || (keepPrevious && !['unresolved', 'queue'].includes(issue.kind)),
    );
    const unique = [...persisted, ...live, ...extra].filter(
      (issue, index, list) =>
        list.findIndex((other) => other.kind === issue.kind && other.text === issue.text) === index,
    );
    const unknown = unique.filter((issue) => issue.kind === 'unknown_write');
    const others = unique.filter((issue) => issue.kind !== 'unknown_write');
    const limit = GOAL_CHECKPOINT_LIMITS.issues;
    const issues = [...others.slice(-(limit - Math.min(unknown.length, limit))), ...unknown].slice(-limit);
    return withCheckpoint(previous, {
      ...patch,
      subtasks,
      subtaskTotal: all.length,
      subtaskDone: all.filter((task) => task.status === 'completed').length,
      issues: issues.map((issue) => ({ kind: issue.kind, text: clipCheckpointText(issue.text) })),
    });
  }

  private pause(s: StoredSession, reason: string, unchanged = s.goal?.unchanged) {
    if (s.goal?.status !== 'active') return;
    const goal = {
      ...s.goal,
      checkpoint: this.checkpoint(s, checkpointOf(s.goal), {}, [{ kind: 'obstacle', text: reason }], true),
    };
    this.save(s, {
      ...goal,
      status: 'paused',
      reason: reason + goalCheckpointSummary(goal),
      unchanged,
      version: randomUUID(),
      updated: Date.now(),
    });
  }

  close() {
    this.rounds.clear();
  }
}
