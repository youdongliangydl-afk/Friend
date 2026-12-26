import { active, type StoredSession } from './catalog';
import type { RecoveryCoordinator } from './recovery-coordinator';
import { textError, type HostExtension, type PiHost } from './host';
import type { Session, Message, Pending } from './shared';
import {
  validScheduleSpec,
  type PiSchedule,
  type ScheduleMiss,
  type ScheduleRun,
  type ScheduleSpec,
  type ScheduleState,
} from './schedule';

const PREFIX = 'chat:';
const MAX_PROMPT = 4000;
const taskId = (sessionId: string) => PREFIX + sessionId;
const sessionId = (id: string) => id.slice(PREFIX.length);
export interface ChatScheduleConfig {
  prompt: string;
  rule: ScheduleSpec;
}
export type ChatScheduleAction = {
  type: 'chatSchedule';
  id: string;
  op: 'save' | 'pause' | 'resume' | 'delete' | 'catchUp';
  config?: ChatScheduleConfig;
  catchUpToken?: string;
};
export interface ChatScheduleHistory {
  id: string;
  at: number;
  status: 'running' | 'waiting' | 'success' | 'failed' | 'interrupted' | 'missed';
  summary: string;
}
export interface ChatScheduleView {
  sessionId: string;
  config: ChatScheduleConfig;
  description: string;
  enabled: boolean;
  paused: boolean;
  running: boolean;
  next?: number;
  missed?: number;
  missedCount: number;
  catchUpToken?: string;
  runs: ChatScheduleHistory[];
}
interface Binding {
  session_id: string;
  workspace: string;
  prompt: string;
}

/** Binds one schedule to a user-selected ordinary conversation. PiSchedule owns the clock and durable claims. */
export class ChatSchedules {
  constructor(
    private readonly host: PiHost,
    private readonly schedule: PiSchedule,
    private readonly recovery?: RecoveryCoordinator,
  ) {
    host.catalog.db.exec(`
      CREATE TABLE IF NOT EXISTS pi_chat_schedules(
        session_id TEXT PRIMARY KEY, workspace TEXT NOT NULL, prompt TEXT NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS pi_chat_schedule_details(
        run_id TEXT PRIMARY KEY, session_id TEXT NOT NULL, summary TEXT NOT NULL
      ) STRICT;
    `);
  }
  private binding(id: string) {
    return this.host.catalog.db.prepare('SELECT * FROM pi_chat_schedules WHERE session_id=?').get(id) as
      | Binding
      | undefined;
  }
  private catchUpBinding(s: StoredSession, binding: Binding, state: ScheduleState, miss: ScheduleMiss) {
    return this.recovery!.binding(s, [binding.workspace, binding.prompt, state.spec, state.paused, miss]);
  }
  private ordinary(id: string) {
    const session = this.host.catalog.sessions.get(id);
    if (!session || session.kind !== 'chat' || session.taskId) return undefined;
    const db = this.host.catalog.db;
    const delegations = db
      .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='pi_delegations'")
      .get();
    if (delegations && db.prepare('SELECT 1 FROM pi_delegations WHERE child=?').get(id)) return undefined;
    return session;
  }
  private available(id: string, binding?: Binding) {
    const s = this.ordinary(id);
    return s && !s.archived && (!binding || binding.workspace === s.workspace) ? s : undefined;
  }
  private detail(run: ScheduleRun, summary: string) {
    this.host.catalog.db
      .prepare('INSERT OR REPLACE INTO pi_chat_schedule_details VALUES(?,?,?)')
      .run(run.id, sessionId(run.taskId), summary.slice(0, 1000));
  }
  /** Called by the single application clock for both assistant and ordinary chat schedules. */
  busy(id: string) {
    if (!id.startsWith(PREFIX)) return false;
    const sid = sessionId(id),
      binding = this.binding(sid);
    const s = binding && this.available(sid, binding);
    return (
      !s ||
      s.workMode === 'goal' ||
      !!s.quota ||
      active(s) ||
      this.host.catalog.queue(sid).length > 0 ||
      this.host.catalog.unresolved(sid).length > 0
    );
  }
  due(run: ScheduleRun) {
    if (!run.taskId.startsWith(PREFIX)) return false;
    const id = sessionId(run.taskId),
      binding = this.binding(id);
    if (this.schedule.describe(run.taskId)?.activeRun?.id !== run.id) return false;
    // An already admitted request remains tied to its original claim even if a callback is repeated.
    if (this.host.catalog.has(run.id, id)) return true;
    if (!binding || this.busy(run.taskId)) {
      this.detail(run, '会话当前不可执行，需手动确认补跑。');
      this.schedule.finish(run.id, 'interrupted');
      this.host.changed(id);
      return false;
    }
    try {
      this.recovery?.arm(this.host.catalog.get(id), run.id);
      this.host.send({ type: 'send', id, text: binding.prompt, mode: 'followUp', requestId: run.id });
      if (this.schedule.describe(run.taskId)?.activeRun?.id === run.id) {
        this.detail(run, '已向原会话提交消息，等待会话结束。');
        this.host.changed(id);
      }
      return true;
    } catch (error) {
      if (this.schedule.describe(run.taskId)?.activeRun?.id !== run.id) return false;
      const summary = textError(error);
      const admitted = this.host.catalog.has(run.id, id);
      this.detail(run, summary);
      this.schedule.finish(run.id, admitted ? 'interrupted' : 'failed');
      this.host.changed(id);
      return false;
    }
  }
  miss(miss: ScheduleMiss) {
    if (!miss.taskId.startsWith(PREFIX)) return;
    const id = sessionId(miss.taskId);
    if (this.binding(id)) this.host.changed(id);
  }
  event(s: Session, type: Parameters<NonNullable<HostExtension['event']>>[1], detail?: Message | Pending) {
    const run = this.schedule.describe(taskId(s.id))?.activeRun;
    if (!run || !this.binding(s.id)) return;
    if (type === 'request') {
      this.detail(
        run,
        `等待你的${detail && 'kind' in detail && detail.kind === 'approval' ? '审批' : '回复'}`,
      );
      this.host.changed(s.id);
    } else if (type === 'answer') {
      this.detail(run, '已回复确认，等待会话结束。');
    } else if (type === 'settled') {
      const current = this.host.catalog.get(s.id);
      // Goal-mode collaboration may have synchronously submitted a continuation.
      if (active(current)) return;
      const command = this.host.catalog.db
        .prepare('SELECT state FROM commands WHERE id=? AND sid=?')
        .get(run.id, s.id);
      const status =
        current.status === 'idle' && !current.error && command?.state === 'consumed'
          ? 'success'
          : current.status === 'failed'
            ? 'failed'
            : 'interrupted';
      this.detail(run, current.error || (status === 'success' ? '会话已结束。' : '消息或执行结果待核实。'));
      if (this.schedule.finish(run.id, status)) this.host.changed(s.id);
    }
  }
  private pause(s: StoredSession) {
    const run = this.schedule.pause(taskId(s.id))?.activeRun;
    if (run) this.recovery?.invalidateDispatch(s, run.id);
  }
  pauseForArchive(id: string) {
    if (!this.binding(id)) return;
    const s = this.host.catalog.get(id);
    this.pause(s);
    this.recovery?.invalidate(s);
    this.host.changed(id);
  }
  act(action: ChatScheduleAction): { id?: string; message?: string } {
    const id = action.id,
      key = taskId(id),
      s = this.ordinary(id);
    if (!s) throw Error('仅普通会话可设置定时任务');
    const binding = this.binding(id),
      state = this.schedule.describe(key);
    if (action.op === 'save') {
      if (!this.available(id, binding)) throw Error('请恢复原会话及工作区');
      if (state?.activeRun) throw Error('请等待本次定时任务结束后再修改');
      const config = action.config;
      if (
        !config ||
        typeof config.prompt !== 'string' ||
        config.prompt.length > MAX_PROMPT ||
        !config.prompt.trim() ||
        config.prompt.includes('\0')
      )
        throw Error('定时消息无效');
      if (!validScheduleSpec(config.rule)) throw Error('定时计划参数无效');
      this.host.catalog.atomic(() => {
        this.host.catalog.db
          .prepare('INSERT OR REPLACE INTO pi_chat_schedules VALUES(?,?,?)')
          .run(id, s.workspace, config.prompt.trim());
        this.schedule.set(key, config.rule);
        if (state?.paused) this.schedule.pause(key);
      });
      this.recovery?.invalidate(s);
      this.host.changed(id);
      return { id, message: '日程已保存' };
    }
    if (!binding || !state) throw Error('当前会话未设置定时任务');
    let message: string;
    switch (action.op) {
      case 'pause':
        this.pause(s);
        message = '日程已暂停';
        break;
      case 'resume':
        if (!this.available(id, binding)) throw Error('请恢复原会话及工作区');
        if (state.spec.kind === 'once' && !this.schedule.next(key) && state.spec.at <= Date.now())
          throw Error('单次计划已结束，请重新设置执行时间');
        this.schedule.resume(key);
        message = '日程已恢复';
        break;
      case 'delete':
        if (state.activeRun) throw Error('请等待本次定时任务结束后再删除');
        this.host.catalog.atomic(() => {
          this.schedule.purge(key);
          this.host.catalog.db.prepare('DELETE FROM pi_chat_schedules WHERE session_id=?').run(id);
          this.host.catalog.db.prepare('DELETE FROM pi_chat_schedule_details WHERE session_id=?').run(id);
        });
        message = '日程已删除';
        break;
      case 'catchUp': {
        if (!state.missed.length) throw Error('暂无需要补跑的日程');
        if (this.busy(key)) throw Error('请等待原会话空闲并核实待处理消息后补跑');
        this.recovery?.requireReady();
        const run = this.host.catalog.atomic(() => {
          const latest = this.schedule.latestMiss(key);
          const current = this.schedule.describe(key);
          const source = this.binding(id);
          if (!latest || !current || !source || !this.available(id, source))
            throw Error('错过记录已变化，请重新查看。');
          this.recovery?.verify(s, this.catchUpBinding(s, source, current, latest), action.catchUpToken);
          return this.schedule.catchUp(key, false, latest.id);
        });
        if (!run) throw Error('已有任务正在运行或错过记录已处理');
        // Failed admissions must not re-arm a stale click for the same miss.
        this.recovery?.invalidate(s);
        if (!this.due(run)) throw Error('补跑提交失败，请查看运行历史');
        message = '已向原会话提交补跑';
        break;
      }
      default:
        throw Error('无效的日程操作');
    }
    this.recovery?.invalidate(s);
    this.host.changed(id);
    return { id, message };
  }
  list(): ChatScheduleView[] {
    const rows = this.host.catalog.db
      .prepare('SELECT * FROM pi_chat_schedules ORDER BY session_id')
      .all() as unknown as Binding[];
    return rows.flatMap((binding) => {
      const id = binding.session_id,
        key = taskId(id),
        s = this.ordinary(id);
      const state = this.schedule.describe(key);
      if (!state || !s) return [];
      const details = new Map(
        this.host.catalog.db
          .prepare('SELECT run_id,summary FROM pi_chat_schedule_details WHERE session_id=?')
          .all(id)
          .map((row) => [String(row.run_id), String(row.summary)]),
      );
      const runs: ChatScheduleHistory[] = this.schedule.history(key).map((run) => ({
        id: run.id,
        at: run.startedAt,
        status: run.status === 'running' && s.status === 'waiting' ? 'waiting' : run.status,
        summary:
          details.get(run.id) ||
          (run.status === 'interrupted'
            ? '上次执行中断，结果待核实。'
            : run.kind === 'manual'
              ? '手动补跑'
              : '按计划发送'),
      }));
      const reasons: Record<ScheduleMiss['reason'], string> = {
        startup: '应用未运行',
        resume: '设备休眠',
        late: '触发超时',
        busy: '会话不可执行',
        interrupted: '之前的执行中断',
      };
      for (const miss of this.schedule.missHistory(key))
        runs.push({
          id: miss.id,
          at: miss.lastScheduledAt,
          status: 'missed',
          summary: `${reasons[miss.reason]} · 错过 ${miss.count} 次${miss.resolvedAt ? ' · 已补跑' : ''}`,
        });
      const latest = state.missed.length ? this.schedule.latestMiss(key) : undefined;
      const missed = latest?.lastScheduledAt;
      const catchUpToken = latest && !state.activeRun
        ? this.recovery?.decision(id, s, this.catchUpBinding(s, binding, state, latest))
        : undefined;
      return [
        {
          sessionId: id,
          config: { prompt: binding.prompt, rule: state.spec },
          description: state.description,
          enabled: !state.paused && state.nextRunAt !== undefined,
          paused: state.paused,
          running: !!state.activeRun,
          next: state.nextRunAt,
          missed,
          catchUpToken,
          missedCount: state.missed.reduce((sum, item) => sum + item.count, 0),
          runs: runs.sort((a, b) => b.at - a.at).slice(0, 30),
        },
      ];
    });
  }
}
