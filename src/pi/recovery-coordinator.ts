import { randomUUID } from 'node:crypto';
import type { PiCatalog } from './catalog';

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

  constructor(
    private readonly catalog: PiCatalog,
    private readonly clock: () => number,
    waitForSettings: boolean,
  ) {
    // Embedded, synchronous hosts have no credential barrier and no recovery
    // authority until start. Desktop settings always supply the barrier.
    this.ready = !waitForSettings;
  }

  get allowed() {
    return this.ready && !this.asleep && !this.closed;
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
        .prepare('UPDATE pi_execution_lifecycle SET state=?,at=? WHERE id=1 AND epoch=?')
        .run(state, this.clock(), this.epoch).changes !== 1
    ) {
      this.ready = false;
      throw Error('本次启动已失去调度权。');
    }
  }

  prepared() {
    if (!this.owns || this.closed) return;
    this.record(this.asleep ? 'asleep' : 'ready');
    this.ready = this.startupDue = true;
  }

  /** Both resume and startup can race credential loading. Consume startup
   * once, at the first safe clock tick, even if the laptop slept meanwhile. */
  run(cause: Cause | undefined, tick: (cause?: Cause) => void) {
    if (!this.allowed || this.inside || (this.owns && cause === 'startup' && !this.startupDue)) return;
    this.inside = true;
    try {
      const first = this.startupDue;
      this.startupDue = false;
      tick(first ? 'startup' : cause);
    } finally {
      this.inside = false;
    }
  }

  suspend() {
    if (this.closed || this.asleep) return;
    this.asleep = true;
    if (this.ready) this.record('asleep');
  }
  resume() {
    if (this.closed || !this.asleep) return false;
    if (this.ready) this.record('ready');
    this.asleep = false;
    return this.allowed;
  }
  close() {
    if (this.closed) return;
    this.closed = true;
    this.record('closing');
  }
  drained() {
    if (this.closed && this.owns) {
      this.record('closed');
      this.owns = false;
    }
  }
}
