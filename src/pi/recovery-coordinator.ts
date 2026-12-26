import { createHash, randomUUID } from 'node:crypto';
import type { PiCatalog, StoredSession } from './catalog';

type BootState = 'starting' | 'ready' | 'asleep' | 'closing' | 'closed';
type Cause = 'startup' | 'resume';

function stillRunning(pid: number) {
  if (!Number.isSafeInteger(pid) || pid < 2) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

/** One lifecycle around the existing desktop clock. No work is started by a
 * view, a timeout or the existence of a lease alone. */
export class RecoveryCoordinator {
  readonly epoch = randomUUID();
  private owns = false;
  private ready: boolean;
  private asleep = false;
  private closed = false;
  private startupDue = false;
  private inside = false;
  private interrupted = false;
  private generation = 0;
  private decisions = new WeakMap<object, { binding: string; token: string }>();
  private readonly viewed = new Set<string>();
  private readonly dispatches = new WeakMap<StoredSession, {
    request?: string; generation: number; scope: string; revoked?: boolean;
  }>();

  constructor(
    private readonly catalog: PiCatalog,
    private readonly clock: () => number,
    waitForSettings: boolean,
  ) {
    // Embedded, synchronous hosts have no credential barrier and no recovery
    // authority until start. Desktop settings always supply the barrier.
    this.ready = !waitForSettings;
  }

  private currentOwner() {
    if (this.closed) return false;
    if (!this.owns) return this.ready; // synchronous embedded hosts only
    const state = this.catalog.db.prepare(
      'SELECT state FROM pi_execution_lifecycle WHERE id=1 AND epoch=? AND pid=?',
    ).get(this.epoch, process.pid)?.state;
    if (state === (this.ready ? (this.asleep ? 'asleep' : 'ready') : 'starting')) return true;
    // An old worker, timer or cancel packet must not act after a takeover.
    this.ready = this.owns = false;
    this.rotate();
    return false;
  }
  get allowed() {
    return this.ready && !this.asleep && this.currentOwner();
  }
  private rotate() {
    this.generation++;
    this.decisions = new WeakMap();
  }
  private scope(s: StoredSession) {
    return createHash('sha256').update(JSON.stringify([
      s.id, s.workspace, s.effectEpoch, s.permission, s.workMode, s.agentMode,
      s.profileId, s.model, s.taskId, s.takeover, s.archived, s.privateAssignmentHistory,
    ])).digest('hex');
  }
  binding(s: StoredSession, facts: unknown) {
    return createHash('sha256').update(JSON.stringify([
      this.scope(s), s.piSessionId, s.file, s.transcriptCwd, facts,
    ])).digest('hex');
  }
  refreshDecisions(changed: (id: string) => void) {
    for (const id of this.viewed) if (this.catalog.sessions.has(id)) changed(id);
    this.viewed.clear();
  }
  // Only a digest of the current binding and a process-local random handle
  // survive a view refresh. Neither the handle nor a grant is stored in SQLite.
  decision(id: string, subject: object, binding: string) {
    const prior = this.decisions.get(subject);
    if (prior?.binding === binding) return prior.token;
    const token = randomUUID();
    this.viewed.add(id);
    this.decisions.set(subject, { binding, token });
    return token;
  }
  verify(subject: object, binding: string, token?: string) {
    const prior = this.decisions.get(subject);
    if (!this.currentOwner() || !prior || !token || prior.token !== token || prior.binding !== binding)
      throw Error('记录已变化，请重新查看后确认。');
  }
  invalidate(subject: object) {
    this.decisions.delete(subject);
  }
  requireReady() {
    if (!this.allowed) throw Error('正在准备或暂停执行，请稍后重试。');
  }
  // Registration precedes worker startup. A suspend/resume pair while the
  // command is buffered also invalidates the original admission.
  arm(s: StoredSession, request?: string) {
    this.requireReady();
    this.dispatches.set(s, { request, generation: this.generation, scope: this.scope(s) });
  }
  // Keep the exact buffered key so that a revoked run cannot be mistaken for
  // an ordinary send after pause/resume. An absent request denotes only quota.
  invalidateDispatch(s: StoredSession, request?: string) {
    const pending = this.dispatches.get(s);
    if (pending && pending.request === request) pending.revoked = true;
  }
  dispatch(s: StoredSession, request?: string) {
    const pending = this.dispatches.get(s);
    if (request !== undefined && pending?.request !== request) return false;
    this.requireReady();
    if (!pending || pending.revoked || pending.generation !== this.generation ||
        pending.request !== request || pending.scope !== this.scope(s))
      throw Error('恢复状态已变化，请核对本次执行。');
    this.dispatches.delete(s);
    return true;
  }
  get recovered() {
    return this.owns && this.interrupted;
  }
  get active() {
    return this.owns && this.allowed;
  }

  begin() {
    if (this.closed || this.owns) return;
    this.ready = false;
    this.rotate();
    this.catalog.atomic(() => {
      const db = this.catalog.db;
      const prior = db.prepare('SELECT * FROM pi_execution_lifecycle WHERE id=1').get();
      if (prior && prior.state !== 'closed' && stillRunning(Number(prior.pid)))
        throw Error('之前的执行进程仍未退出，已暂停恢复。');
      this.interrupted =
        !!prior &&
        (prior.state === 'ready' ||
          prior.state === 'asleep' ||
          (prior.state === 'starting' && prior.was_interrupted === 1));
      db.prepare(
        `INSERT INTO pi_execution_lifecycle(id,epoch,pid,state,at,was_interrupted)
        VALUES(1,?,?,'starting',?,?)
        ON CONFLICT(id) DO UPDATE SET epoch=excluded.epoch,pid=excluded.pid,state=excluded.state,
        at=excluded.at,was_interrupted=excluded.was_interrupted`,
      ).run(this.epoch, process.pid, this.clock(), Number(this.interrupted));
    });
    this.owns = true;
  }

  private record(state: BootState) {
    if (!this.owns) return;
    if (
      this.catalog.db
        .prepare('UPDATE pi_execution_lifecycle SET state=?,at=? WHERE id=1 AND epoch=? AND pid=?')
        .run(state, this.clock(), this.epoch, process.pid).changes !== 1
    ) {
      this.ready = this.owns = false;
      this.rotate();
      if (!this.closed) throw Error('本次启动已失去调度权。');
    }
  }

  prepared() {
    if (!this.owns || this.closed) return;
    this.record(this.asleep ? 'asleep' : 'ready');
    this.rotate();
    this.ready = this.startupDue = true;
  }

  /** Both resume and startup can race credential loading. Consume startup
   * once, at the first safe clock tick, even if the laptop slept meanwhile. */
  run(cause: Cause | undefined, tick: (cause?: Cause) => void) {
    if (!this.allowed || this.inside || (this.owns && cause === 'startup' && !this.startupDue)) return;
    this.inside = true;
    try {
      tick(this.startupDue ? 'startup' : cause);
      this.startupDue = false;
    } catch (error) {
      if (this.startupDue) this.ready = false;
      throw error;
    } finally {
      this.inside = false;
    }
  }

  suspend() {
    if (this.closed || this.asleep) return;
    this.asleep = true;
    this.rotate();
    if (this.ready) this.record('asleep');
  }
  resume() {
    if (this.closed || !this.asleep) return false;
    if (this.ready) this.record('ready');
    this.rotate();
    this.asleep = false;
    return this.allowed;
  }
  close() {
    if (this.closed) return;
    this.closed = true;
    this.rotate();
    this.record('closing');
  }
  drained() {
    if (this.closed && this.owns) {
      this.record('closed');
      this.owns = false;
    }
  }
}
