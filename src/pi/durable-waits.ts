import { randomUUID } from 'node:crypto';
import type { AgentCheckpoints } from './agent-checkpoints';
import { active, type StoredSession } from './catalog';
import type { ChildReports } from './child-reports';
import type { PiHost } from './host';
import type { RecoveryCoordinator } from './recovery-coordinator';
import { RunProgressStore } from './run-progress-store';
import type { SpawnLedger } from './spawn-ledger';
import { effectDigest as digest } from './tool-effect-contract';
import { toolAuthorityDigest } from './tool-effects';
import { WaitAuthority, type WaitAdmission, type WaitProof } from './wait-authority';
import {
  WaitLedger,
  waitSignalKey,
  type WaitInput,
  type WaitPolicy,
  type WaitRecord,
  type WaitTarget,
} from './wait-ledger';
import { WaitResults } from './wait-results';
import type { WaitResultInput } from './wait-view';

const stale = () => {
  throw Error('原等待已结束或身份不再匹配。请在原会话核对结果。');
};
type End = Exclude<WaitRecord['state'], 'ready' | 'waiting'>;

// The live Pi tool owns its normal result. Only after loss of the whole client
// can an explicitly approved frozen answer compete for an internal summary.
// No job here creates a child, answers an approval or resends an old user input.
export class DurableWaits {
  readonly ledger: WaitLedger;
  private readonly authority: WaitAuthority;
  private readonly results: WaitResults;
  private readonly progress: RunProgressStore;
  private readonly epoch: string;
  private readonly retiring = new Set<string>();
  private get db() {
    return this.host.catalog.db;
  }

  constructor(
    private readonly host: PiHost,
    private readonly reports: ChildReports,
    private readonly checkpoints: AgentCheckpoints,
    private readonly spawns: SpawnLedger,
    scheduled: (id: string) => boolean,
    private readonly recovery?: RecoveryCoordinator,
  ) {
    this.epoch = recovery?.epoch ?? randomUUID();
    this.ledger = new WaitLedger(this.db);
    this.authority = new WaitAuthority(host, scheduled);
    this.results = new WaitResults(host, reports, checkpoints, spawns, this.ledger, this.authority);
    this.progress = new RunProgressStore(this.db);
  }

  status(id: string) {
    return this.results.status(id);
  }
  peek(input: WaitResultInput) {
    return this.results.peek(input);
  }

  admit(s: StoredSession, a: WaitAdmission) {
    if (a.fresh || a.mode === 'steer') this.cancel(s.id, 'cancelled');
    this.authority.admit(
      s,
      a,
      this.recovery?.active && this.host.catalog.reconcileOnBoot ? this.epoch : undefined,
    );
  }

  private scope(s: StoredSession, targets: WaitTarget[]) {
    const grant = this.host.extension.toolAuthority?.(s);
    if (grant === false || s.archived) return;
    const bindings = [];
    for (const t of targets) {
      const row = this.db
        .prepare(
          `SELECT scope,turn,origin FROM pi_child_receipts
        WHERE owner=? AND child=? AND request=? AND invalidated=0`,
        )
        .get(s.id, t.child, t.request);
      if (!row || !row.scope) return;
      bindings.push([t.child, t.request, row.scope, row.turn, row.origin]);
    }
    try {
      return digest([toolAuthorityDigest(s, grant), s.profileId, s.model, bindings]);
    } catch {
      return;
    }
  }

  private note(w: WaitRecord) {
    this.progress.wait(w.owner, w.state, w.ready.length, w.targets.length, w.id);
    if (w.state !== 'waiting' && w.state !== 'ready') {
      for (const t of w.targets) {
        if (w.state === 'pending' || w.state === 'cancelled' || w.state === 'timeout')
          this.checkpoints.wait(w.owner, t.child, t.request, w.state);
      }
    }
  }

  register(
    owner: string,
    callId: string | undefined,
    policy: WaitPolicy,
    collect: boolean,
    requests: Map<string, string | undefined>,
    timeout: number,
  ) {
    // Zero is a snapshot poll. A legacy embedding without a real parent
    // invocation cannot opt in, reserve a wake or synthesize an assignment.
    if (!callId || !timeout) return;
    const turn = this.host.currentRequestId?.(owner);
    const s = this.host.catalog.get(owner);
    if (!turn || !active(s) || this.host.stopping(owner)) return;
    const targets: WaitTarget[] = [];
    for (const [child, request] of requests) {
      if (!request) return;
      targets.push({ child, request });
    }
    const scope = this.scope(s, targets);
    if (!scope) return;
    const created = Date.now();
    const input: WaitInput = {
      owner,
      turn,
      callId,
      policy,
      collect,
      targets,
      scope,
      epoch: this.epoch,
      created,
      deadline: created + timeout,
      authorized: false,
    };
    const approval = this.authority.approval(s, input);
    const wait = this.host.catalog.atomic(() => {
      input.authorized = !!approval;
      const w = this.ledger.register(input);
      if (w.authorized && approval && w.epoch === this.epoch) this.authority.save(w.id, approval);
      // Retire only this request's idle-parent auto-report. In particular a
      // timed-out or approval-blocked wait must never wake via the legacy queue.
      const drop = this.db.prepare(
        'DELETE FROM pi_child_reports WHERE owner=? AND turn=? AND child=? AND request=?',
      );
      for (const t of targets) drop.run(owner, turn, t.child, t.request);
      this.note(w);
      return w;
    });
    const current = this.update(wait);
    this.host.changed(owner);
    return current;
  }

  private end(w: WaitRecord, end: End) {
    const record = this.ledger.finish(w.id, end, Date.now());
    if (record && record.state !== w.state) this.note(record);
    return record;
  }

  cancel(id: string, end: 'cancelled' | 'invalid' | 'interrupted' = 'cancelled') {
    this.authority.revoke(id);
    const records = [...this.ledger.records(id), ...this.ledger.open(id)];
    for (const w of records) {
      if (w.state === 'waiting' || ['offered', 'claimed', 'sent'].includes(w.admission)) {
        this.end(w, end);
        this.retiring.delete(w.id);
      }
    }
  }

  // Observe existing results too. For any, use the recorded arrival rather
  // than caller array order. Only accepted source facts can win a deadline.
  private update(w: WaitRecord): WaitRecord {
    if (w.state !== 'waiting') return w;
    const stop = (end: End) => this.end(w, end) ?? stale();
    if (Date.now() >= w.deadline) return stop('timeout');
    const s = this.host.catalog.sessions.get(w.owner);
    if (!s || this.scope(s, w.targets) !== w.scope) return stop('invalid');
    // A peer that disappeared with the old app has supplied no signal.
    // First persist every already frozen eligible result, independent of
    // target order. Only an unmet condition is interrupted by that absence.
    const available = [];
    let disconnected = false;
    for (const target of w.targets) {
      const source = this.results.source(w.owner, target);
      if (!source) return stop('invalid');
      if (source.fact) available.push(source.fact);
      else if (source.state === 'interrupted') disconnected = true;
    }
    available.sort((a, b) => a.at - b.at);
    for (const fact of available) {
      const key = waitSignalKey(w.id, fact);
      const applied = this.ledger.settle(w.id, { ...fact, source: 'child', scope: w.scope, key }, Date.now());
      if (!applied.record || applied.outcome === 'conflict' || applied.outcome === 'rejected')
        return stop('invalid');
      w = applied.record;
      if (applied.outcome !== 'duplicate') this.note(w);
      if (w.state !== 'waiting') break;
    }
    return disconnected && w.state === 'waiting' ? stop('interrupted') : w;
  }

  read(w: WaitRecord, signal: AbortSignal) {
    const record = this.ledger.get(w.id);
    if (!record) return stale();
    if (signal.aborted) {
      this.end(record, 'cancelled');
      signal.throwIfAborted();
    }
    return this.update(record);
  }

  childChanged(child: string) {
    for (const w of this.ledger.open(child)) {
      if (w.state === 'waiting') this.update(w);
      this.host.changed(w.owner);
    }
  }

  received(owner: string) {
    for (const w of this.ledger.records(owner)) {
      if (w.state !== 'ready' || !w.delivery || !['offered', 'claimed', 'sent'].includes(w.admission))
        continue;
      const delivered = this.db
        .prepare(
          `SELECT count(*) AS n FROM pi_child_receipts r
        JOIN pi_wait_targets t ON t.child=r.child AND t.request=r.request
        JOIN assistant_events e ON e.sid=r.owner AND e.request_id=r.delivery AND e.entry_id=r.parent_entry
        JOIN pi_input_handoffs h ON h.sid=r.owner AND h.request_id=r.delivery AND h.phase='received'
          AND h.entry_id=r.parent_entry
        WHERE t.wait_id=? AND r.owner=? AND r.delivery=? AND r.channel='report' AND r.invalidated=0`,
        )
        .get(w.id, owner, w.delivery);
      if (w.ready.length && delivered?.n === w.ready.length) {
        this.ledger.mark(w.id, w.delivery, 'received');
        this.retiring.delete(w.id);
      } else if (
        this.db
          .prepare(
            `SELECT 1 FROM pi_child_receipts r
          JOIN pi_wait_targets t ON t.request=r.request AND t.child=r.child
          WHERE t.wait_id=? AND r.owner=? AND r.parent_entry IS NOT NULL`,
          )
          .get(w.id, owner)
      ) {
        this.ledger.hold(w.id, 'received');
      }
    }
  }

  // A claim, A reservations, the internal command and its Pi handoff commit
  // together. An ambiguous IPC never falls back to a fresh provider request.
  private recover(w: WaitRecord) {
    if (
      !this.recovery?.active ||
      !this.recovery.recovered ||
      !this.host.catalog.reconcileOnBoot ||
      w.epoch === this.epoch ||
      !w.authorized ||
      !w.delivery ||
      w.admission !== 'offered' ||
      Date.now() >= w.deadline
    )
      return this.ledger.hold(w.id, 'blocked');
    if (this.authority.retiring(w.id)) {
      this.retiring.add(w.id);
      return;
    }
    const s = this.host.catalog.get(w.owner);
    const proof = this.authority.verify(w);
    if (!proof || s.status !== 'interrupted' || this.scope(s, w.targets) !== w.scope)
      return this.ledger.hold(w.id, 'permission');
    const batch = this.results.batch(w, false);
    if (!batch) return this.ledger.hold(w.id, 'unverified');
    const delivery = w.delivery;
    const target = this.reports.receipts.begin(w.owner, 'report', undefined, delivery);
    if (!target.pi || !target.destination || !target.anchor) return this.ledger.hold(w.id, 'unavailable');
    this.reports.summarize(w.owner, () => {
      this.host.reportWait(w.owner, delivery, JSON.stringify(batch), proof, () => {
        if (!this.recovery?.active || !this.ledger.claim(w.id, this.epoch, Date.now())) return stale();
        this.recovery.arm(s, delivery);
        for (const item of batch) {
          const t = w.targets.find((t) => t.child === item.id);
          if (!t || !this.reports.receipts.reserve(target, t.request, item)) return stale();
          this.reports.consume(w.owner, t.child);
        }
      });
    });
  }

  dispatch(owner: string, delivery: string, context: string | undefined, proof: WaitProof) {
    const w = this.ledger.get(proof.durableWait);
    if (
      !this.recovery?.active ||
      !w ||
      !context ||
      w.owner !== owner ||
      w.delivery !== delivery ||
      w.claimEpoch !== this.epoch ||
      w.epoch === this.epoch ||
      w.admission !== 'claimed' ||
      w.state !== 'ready' ||
      w.deadline <= Date.now() ||
      this.host.stopping(owner) ||
      !this.reports.running(owner) ||
      !this.host.catalog.internal(delivery, owner) ||
      this.scope(this.host.catalog.get(owner), w.targets) !== w.scope ||
      JSON.stringify(this.results.batch(w, true)) !== context ||
      digest(this.authority.verify(w, true) ?? null) !== digest(proof) ||
      !this.recovery.dispatch(this.host.catalog.get(owner), delivery) ||
      w.deadline <= Date.now() ||
      !this.ledger.mark(w.id, delivery, 'sent')
    )
      return stale();
  }

  // One startup scan plus the existing local clock while a known old worker
  // is exiting. No provider calls are used to ask about progress or liveness.
  advance(cause?: 'startup' | 'resume') {
    if (!this.recovery?.active) return;
    if (cause === 'startup' && this.host.catalog.reconcileOnBoot) {
      this.spawns.recover(this.checkpoints, this.reports);
      this.reports.receipts.recover();
    }
    if (!cause && !this.retiring.size) return;
    const work = cause ? this.ledger.open() : [...this.retiring].flatMap((id) => this.ledger.get(id) ?? []);
    this.retiring.clear();
    for (const prev of work) {
      try {
        if (prev.epoch === this.epoch) {
          if (cause === 'resume' && prev.state === 'waiting' && prev.deadline <= Date.now())
            this.end(prev, 'timeout');
          continue;
        }
        this.received(prev.owner);
        const w = this.update(this.ledger.get(prev.id) ?? stale());
        if (w.state === 'waiting') this.end(w, 'interrupted');
        else if (w.admission === 'offered') this.recover(w);
        else if (w.claimEpoch !== this.epoch && (w.admission === 'claimed' || w.admission === 'sent'))
          this.ledger.hold(w.id, 'uncertain');
      } catch {
        this.ledger.hold(prev.id, 'unverified');
        const w = this.ledger.get(prev.id);
        if (w?.state === 'waiting') this.end(w, 'invalid');
      }
      this.host.changed(prev.owner);
    }
  }

  closed() {
    for (const w of this.ledger.open()) {
      if (w.state === 'waiting') this.end(w, 'interrupted');
      else if (w.admission !== 'sent') this.ledger.hold(w.id, 'closed');
    }
    this.retiring.clear();
  }
}
