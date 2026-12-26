import { randomUUID } from 'node:crypto';
import { lstatSync } from 'node:fs';
import type { PiHost } from './host';
import type { Assignment } from './manager';
import type { Message, Task } from './shared';
import { toolAuthorityDigest } from './tool-effects';
import { captureReviewVersion } from './review-version';
import { reviewHistory } from './review-history';
import { reviewBatchCurrent, reviewBatchProgress, verifyReviewBatch } from './review-batch';
import {
  matchesReview,
  MAX_AUTO_REVIEWS,
  ReviewCheckpoints,
  reviewScope,
  type ReviewStep,
  type ReviewBinding,
} from './review-checkpoints';
import type { ReviewInterruptionCause } from './review-interruption';
import type { RecoveryCoordinator } from './recovery-coordinator';
import type { ReviewProgress } from './review-progress';

type Guard = {
  owner(): string | undefined;
  task(id: string): Assignment | undefined;
  current(owner: string, t: Assignment): boolean;
  single(t: Assignment): boolean;
  safe(owner: string, t: Assignment): Message[] | undefined;
  files(t: Assignment, messages: Message[]): Task['files'];
  messages(t: Assignment, messages: Message[]): Message[];
  block(t: Assignment, cause: ReviewInterruptionCause, requestId: string): void;
  save(t: Assignment): void;
  waiting(owner: string, t: Assignment): boolean;
};
const active = (s: ReviewStep) => s.state === 'waiting' || s.state === 'checking';
type Reading = { binding: ReviewBinding; paths: string[] };
const limited = process.env.FRIEND_DURABLE_REVIEW !== '0';

function fileKey(file?: string) {
  if (!file) return;
  const info = lstatSync(file, { bigint: true });
  if (!info.isFile() || info.isSymbolicLink()) throw Error('原始记录不可用。');
  return [file, String(info.dev), String(info.ino), String(info.birthtimeNs)];
}

/** One sqlite state machine; the manager remains the only dispatcher. Never
 * start a model, alter a document or consume an approval from a read path. */
export class ReviewRecovery {
  readonly steps: ReviewCheckpoints;
  private checkedStartup = false;
  private readonly resume = new Set<string>();
  private readonly ongoing = new Set<string>();
  private readonly delayed = new Set<string>();
  constructor(
    readonly host: PiHost,
    private readonly guard: Guard,
    private readonly now: () => number,
    private readonly lifecycle?: RecoveryCoordinator,
  ) {
    this.steps = new ReviewCheckpoints(host.catalog.db, now, lifecycle?.epoch ?? randomUUID());
  }
  private eligible(owner: string, t: Assignment) {
    return (
      !!this.lifecycle?.active &&
      owner === this.guard.owner() &&
      this.guard.single(t) &&
      this.guard.current(owner, t) &&
      !t.inputWait &&
      !t.pendingRejection &&
      !t.replyOnly &&
      !t.localInquiry &&
      !t.dependency &&
      !t.nextProject &&
      !t.deliveryId &&
      !t.runs.find((r) => r.id === t.current)?.kind
    );
  }
  private scope(owner: string, t: Assignment) {
    const db = this.host.catalog.db;
    const session = (id: string) => {
      const s = this.host.catalog.get(id);
      const profile = this.host.config.get().profiles.find((p) => p.id === s.profileId);
      if (
        !profile ||
        profile.locked ||
        profile.unlocking ||
        profile.model !== s.model ||
        !s.piSessionId ||
        !s.file
      )
        return;
      const latest = db
        .prepare(
          `SELECT id FROM commands c WHERE sid=? AND state<>'discarded'
      AND NOT EXISTS(SELECT 1 FROM assistant_events a WHERE a.sid=c.sid AND a.request_id=c.id)
      ORDER BY rowid DESC LIMIT 1`,
        )
        .get(id)?.id;
      return [
        id,
        s.piSessionId,
        fileKey(s.file),
        s.workspace,
        s.profileId,
        profile.provider,
        profile.api,
        profile.baseUrl,
        s.model,
        s.effectEpoch,
        s.permission,
        s.disabledTools,
        s.agentMode,
        s.agentModeDefinition?.version,
        latest,
      ];
    };
    const a = session(owner),
      b = session(t.sessionId);
    if (!a || !b) return;
    return reviewScope(
      a,
      b,
      t.matterId,
      t.current,
      t.delegationId,
      t.authority,
      t.projectParticipation,
      t.runOutputPaths,
      t.runEditTarget,
      t.goal,
      t.userRequestEntry,
      t.startEntry,
    );
  }
  private effectAuthority(t: Assignment) {
    return toolAuthorityDigest(this.host.catalog.get(t.sessionId), {
      taskId: t.id,
      runId: t.current!,
      delegationId: t.delegationId,
      authority: t.authority,
    });
  }
  private read(owner: string, t: Assignment): Reading | undefined {
    if (!this.eligible(owner, t) || !t.current) return;
    try {
      const messages = this.guard.safe(owner, t);
      if (!messages) return;
      const guard = this.scope(owner, t);
      if (!guard) return;
      const authorized = () => this.eligible(owner, t) && this.scope(owner, t) === guard;
      const files = this.guard.files(t, messages);
      const version = captureReviewVersion({
        workspace: t.workspace,
        files,
        messages: this.guard.messages(t, messages),
        sessionId: t.sessionId,
        runId: t.current,
        taskId: t.id,
        db: this.host.catalog.db,
        authority: this.effectAuthority(t),
        authorized,
      });
      if (!version?.count || !authorized()) return;
      const paths = [
        ...new Set(
          files.filter((f) => f.runId === t.current && f.sessionId === t.sessionId).map((f) => f.path),
        ),
      ];
      if (paths.length !== version.count) return;
      return {
        binding: {
          owner,
          delegationId: t.delegationId,
          taskId: t.id,
          runId: t.current,
          sessionId: t.sessionId,
          authority: t.authority,
          scope: guard,
          inputVersion: version.digest,
          total: version.count,
        },
        paths,
      };
    } catch {
      return;
    }
  }
  step(t: Assignment) {
    if (!t.current || !this.lifecycle) return;
    return this.steps.step(t.id, t.current);
  }
  /** Both the manual decision and its grant commit before the acknowledgement.
   * The caller saves the assignment inside the same transaction. */
  arm(t: Assignment, manual = false) {
    const owner = this.guard.owner();
    if (!owner || !t.wake || !this.lifecycle?.active) return;
    const reading = this.read(owner, t);
    if (!reading) return;
    const previous = this.step(t);
    if (manual && previous && !matchesReview(previous, reading.binding))
      throw Error('原交付版本或所属授权已变化，不能沿用这次核验许可。');
    return this.steps.atomic(() => {
      const checkpoint = this.steps.begin(reading.binding, t.wake!.id, manual ? 'manual' : 'initial');
      this.guard.save(t);
      return checkpoint;
    });
  }
  private refuse(t: Assignment, s: ReviewStep, reason: ReviewInterruptionCause) {
    if (!active(s)) return;
    this.steps.atomic(() => {
      if (!this.steps.retire(s, reason === 'changed' ? 'invalid' : 'blocked', reason)) return;
      this.resume.delete(t.id);
      this.delayed.delete(t.id);
      if (t.wake?.id === s.wake_id) t.wake = undefined;
      if (this.guard.current(s.owner, t) && !t.pendingRejection)
        this.guard.block(t, reason, s.request_id ?? s.wake_id);
      else this.guard.save(t);
    });
  }
  private invalidate(t: Assignment | undefined, s: ReviewStep, reason: 'authority' | 'stopped' | 'changed') {
    this.steps.atomic(() => {
      if (!this.steps.retire(s, 'invalid', reason)) return;
      this.resume.delete(s.task_id);
      this.delayed.delete(s.task_id);
      if (t?.wake?.id === s.wake_id) {
        t.wake = t.checked = t.checkedScope = t.checkedDelivery = t.reviewInterruption = undefined;
        this.guard.save(t);
      }
    });
  }
  /** Invalidate the prior grant in the same transaction as the superseding
   * assignment edit. A handover or new run cannot leave an older step armed. */
  persist(t: Assignment, save: () => void) {
    const s = this.lifecycle && this.steps.latest(t.id);
    if (!s || (!active(s) && s.state !== 'blocked')) return save();
    const stopped = t.status === 'stopped' || t.status === 'cancelled';
    const changed =
      t.current !== s.run_id || t.delegationId !== s.delegation_id || t.sessionId !== s.session_id;
    const revoked = t.takeover || t.authority !== s.authority || t.projectParticipation?.withdrawn;
    if (!stopped && !changed && !revoked) return save();
    this.steps.atomic(() => {
      const reason = revoked ? 'authority' : stopped ? 'stopped' : 'changed';
      this.steps.retire(s, 'invalid', reason);
      if (t.wake?.id === s.wake_id) t.wake = undefined;
      if (t.reviewInterruption?.runId === s.run_id) t.reviewInterruption = undefined;
      if (t.checked === s.run_id) t.checked = t.checkedScope = t.checkedDelivery = undefined;
      this.resume.delete(t.id);
      this.delayed.delete(t.id);
      save();
    });
  }
  stop(id: string, activeRequest?: string) {
    if (!this.lifecycle?.active) return;
    for (const s of this.steps.unfinished()) {
      if ((s.owner === id && s.request_id === activeRequest) || s.session_id === id)
        this.invalidate(this.guard.task(s.task_id), s, 'stopped');
    }
  }
  retire(t: Assignment) {
    const s = this.step(t);
    if (!s || !active(s)) return;
    if (t.status === 'done' || t.status === 'failed') {
      const receipt = t.personalReview;
      const matched =
        receipt?.taskId === t.id &&
        receipt.authority === s.authority &&
        receipt.runId === s.run_id &&
        receipt.delegationId === s.delegation_id;
      this.steps.retire(
        s,
        matched && t.status === 'done' ? 'completed' : 'ended',
        undefined,
        matched ? reviewScope(receipt) : undefined,
      );
    } else if (
      t.status === 'cancelled' ||
      t.status === 'stopped' ||
      t.takeover ||
      t.authority !== s.authority
    )
      this.steps.retire(s, 'invalid', t.status === 'stopped' ? 'stopped' : 'authority');
  }
  private paused(s: ReviewStep, t: Assignment) {
    const owner = this.host.catalog.get(s.owner);
    const work = this.host.catalog.get(t.sessionId);
    return !!owner.quota || !!work.quota || this.guard.waiting(s.owner, t);
  }
  /** Reconcile once at the credential barrier. Subsequent ticks only revisit
   * explicitly parked quota or decision waits, without touching other work. */
  recover() {
    if (!this.lifecycle?.active) return;
    const startup = !this.checkedStartup;
    if (!startup && !this.delayed.size) return;
    this.checkedStartup = true;
    for (let s of this.steps.unfinished()) {
      if (s.epoch === this.steps.epoch || (!startup && !this.delayed.has(s.task_id))) continue;
      const t = this.guard.task(s.task_id);
      if (
        t?.status === 'review' &&
        !t.wake &&
        t.reviewInterruption &&
        !t.pendingRejection &&
        t.authority === s.authority &&
        t.current === s.run_id &&
        this.eligible(s.owner, t)
      ) {
        // A provisional rejection has no final decision. Keep the existing
        // single decision and explicitly mark the broken review receipt.
        this.steps.retire(s, 'blocked', 'receipt');
        continue;
      }
      if (
        !t ||
        t.status !== 'review' ||
        t.pendingRejection ||
        !this.eligible(s.owner, t) ||
        t.wake?.id !== s.wake_id ||
        t.current !== s.run_id ||
        t.authority !== s.authority ||
        t.delegationId !== s.delegation_id ||
        s.session_id !== t.sessionId
      ) {
        this.invalidate(t, s, 'authority');
        continue;
      }
      if (!limited || !this.host.catalog.reconcileOnBoot || !this.lifecycle.recovered) {
        this.refuse(t, s, 'stopped');
        continue;
      }
      if (this.paused(s, t)) {
        this.delayed.add(t.id);
        continue;
      }
      this.delayed.delete(t.id);
      if (
        this.host.catalog.unresolved(s.owner).length ||
        this.host.catalog.unresolved(t.sessionId).length ||
        this.host.catalog.queue(s.owner).length ||
        this.host.catalog.queue(t.sessionId).length
      ) {
        this.refuse(t, s, 'uncertain');
        continue;
      }
      const candidate = this.read(s.owner, t);
      if (!candidate || !matchesReview(s, candidate.binding)) {
        this.refuse(t, s, 'changed');
        continue;
      }
      if (s.request_id) {
        const attempt = this.steps.attempt(s.request_id);
        if (!attempt || attempt.step_id !== s.step_id || attempt.epoch !== s.epoch) {
          this.refuse(t, s, 'uncertain');
          continue;
        }
        const phase = attempt.phase;
        if (phase === 'reserved') {
          if (this.host.catalog.has(s.request_id, s.owner)) {
            this.refuse(t, s, 'uncertain');
            continue;
          }
        } else {
          const partial =
            s.inspect_call &&
            reviewBatchProgress(this.host.catalog.db, { ...candidate.binding, stepId: s.step_id });
          const call =
            partial && partial.total === s.total && partial.finished > 0 ? s.inspect_call : undefined;
          const proof = reviewHistory(
            this.host,
            s.owner,
            s.request_id,
            s.task_id,
            s.run_id,
            call ?? undefined,
          );
          if (phase === 'admitted' && proof !== 'unsent') {
            this.refuse(t, s, 'uncertain');
            continue;
          }
          if (phase !== 'admitted') {
            if (proof !== 'safe' || phase !== 'received') {
              this.refuse(t, s, 'uncertain');
              continue;
            }
            s = this.steps.interrupted(s, Math.max(attempt.created, attempt.updated));
            const limit = this.steps.expire(s);
            if (limit) {
              this.refuse(t, s, limit);
              continue;
            }
          }
        }
        if (attempt.kind === 'auto' && s.deadline !== null && this.now() >= s.deadline) {
          this.refuse(t, s, 'expired');
          continue;
        }
      }
      // The old process is gone. An in-memory allowance, checked snapshot or
      // model fragment cannot stand in for a new inspection of the same version.
      t.checked = t.checkedScope = t.checkedDelivery = undefined;
      t.wake.recoveryReview = true;
      t.wake.attempts = 1;
      t.reviewInterruption = {
        id: randomUUID(),
        ownerId: s.owner,
        runId: s.run_id,
        authority: s.authority,
        delegationId: s.delegation_id,
        requestId: s.request_id ?? s.wake_id,
        cause: 'receipt',
      };
      this.resume.add(t.id);
      this.guard.save(t);
    }
  }
  parked(t: Assignment) {
    return this.delayed.has(t.id);
  }
  canRearm(owner: string, id: string) {
    return this.steps.rearm(owner, id);
  }

  /** Return an id only after durable admission. A normal event with no
   * eligible local file continues through the pre-existing path. */
  claim(owner: string, t: Assignment, requestId: string, restricted: boolean) {
    if (!this.lifecycle?.active || !t.wake || t.status !== 'review') return requestId;
    let s = this.step(t);
    if (!s || s.wake_id !== t.wake.id) {
      s = this.arm(t, restricted);
      if (!s) return requestId;
    }
    if (!active(s) || s.owner !== owner) return;
    const reading = this.read(owner, t);
    if (!reading || !matchesReview(s, reading.binding)) {
      this.refuse(t, s, 'changed');
      return;
    }
    const attempt = s.request_id ? this.steps.attempt(s.request_id) : undefined;
    const same = attempt && this.resume.has(t.id) && ['admitted', 'reserved'].includes(attempt.phase);
    if (attempt && !same) {
      if (!restricted || attempt.phase !== 'received') {
        this.refuse(t, s, 'uncertain');
        return;
      }
      s = this.steps.interrupted(s);
      const limit = this.steps.expire(s);
      if (!limited || limit) {
        this.refuse(t, s, limit ?? 'stopped');
        return;
      }
    }
    const claim = this.steps.claim(
      s.step_id,
      reading.binding,
      same ? 'resume' : attempt ? 'auto' : 'new',
      same ? attempt.request_id : requestId,
    );
    if (!claim) {
      this.refuse(t, s, 'uncertain');
      return;
    }
    this.resume.delete(t.id);
    return claim.request_id;
  }
  /** Validate before child.send, every inspection and the final status write.
   * Never treat the rendered snapshot or a successful inspect as a grant. */
  private check(owner: string, requestId: string, t: Assignment, alsoBatch = false) {
    const s = this.steps.forRequest(requestId);
    if (!s) return;
    const valid =
      s.epoch === this.steps.epoch &&
      s.owner === owner &&
      s.task_id === t.id &&
      s.wake_id === t.wake?.id &&
      s.state === 'checking' &&
      this.eligible(owner, t) &&
      this.lifecycle?.allowed;
    const candidate = valid ? this.read(owner, t) : undefined;
    const attempt = this.steps.attempt(requestId);
    const stale =
      attempt?.kind === 'auto' &&
      (s.deadline === null || this.now() >= s.deadline || this.now() < s.deadline - 1800000);
    if (
      !candidate ||
      !matchesReview(s, candidate.binding) ||
      !attempt ||
      attempt.epoch !== s.epoch ||
      stale ||
      (alsoBatch &&
        (!s.batch_digest ||
          s.finished !== s.total ||
          !reviewBatchCurrent(this.host.catalog.db, this.batch(t, s, candidate), s.batch_digest)))
    ) {
      if (s.epoch === this.steps.epoch && s.owner === owner && s.task_id === t.id && active(s))
        this.refuse(t, s, stale ? 'expired' : 'changed');
      throw Error('原核验对象、权限或验收依据已失效，已停止本次核验。');
    }
    return { step: s, reading: candidate };
  }
  dispatch(owner: string, id: string) {
    const s = this.steps.forRequest(id);
    if (!s) return;
    const t = this.guard.task(s.task_id);
    if (!t || this.steps.attempt(id)?.phase !== 'admitted') throw Error('没有有效的核验投递许可。');
    this.check(owner, id, t);
  }
  private batch(t: Assignment, s: ReviewStep, v: Reading) {
    const allowed = () => {
      const current = this.steps.find(s.step_id);
      return (
        !!current &&
        current.state === 'checking' &&
        current.request_id === s.request_id &&
        current.epoch === this.steps.epoch &&
        current.wake_id === t.wake?.id &&
        this.eligible(s.owner, t) &&
        current.authority === t.authority &&
        current.run_id === t.current &&
        current.delegation_id === t.delegationId &&
        current.session_id === t.sessionId &&
        !this.host.catalog.unresolved(s.owner).length &&
        !this.host.catalog.unresolved(s.session_id).length &&
        !this.host.catalog.queue(s.owner).length &&
        !this.host.catalog.queue(s.session_id).length
      );
    };
    return { ...v.binding, stepId: s.step_id, workspace: t.workspace, paths: v.paths, allowed };
  }
  async inspect(owner: string, id: string, t: Assignment, signal: AbortSignal, callId?: string) {
    const v = this.check(owner, id, t);
    if (!v) return;
    const { step, reading } = v;
    if (this.ongoing.has(step.step_id)) throw Error('本轮只读核验仍在进行。');
    this.ongoing.add(step.step_id);
    try {
      if (!callId || !this.steps.reading(step, callId)) throw Error('本次核验缺少原调用凭证。');
      const input = this.batch(t, step, reading);
      const result = await verifyReviewBatch(this.host.catalog.db, input, signal);
      signal.throwIfAborted();
      this.check(owner, id, t);
      if (
        !input.allowed() ||
        result.total !== reading.binding.total ||
        result.finished !== result.total ||
        !this.steps.checked(step, result.digest, result.finished)
      )
        throw Error('本次核验尚未完成或已失效。');
    } finally {
      this.ongoing.delete(step.step_id);
    }
  }
  verdict(owner: string, id: string, t: Assignment) {
    if (this.ongoing.has(this.steps.forRequest(id)?.step_id ?? '')) throw Error('请等待本次核验完成。');
    this.check(owner, id, t, true);
  }
  // A host-side verdict wins over a late worker acknowledgement. Publication
  // needs the same object, but never needs a new attempt or model invocation.
  publicationMatches(t: Assignment, messages: Message[], files: Task['files']) {
    const s = this.step(t);
    if (!s || s.state !== 'completed' || !t.current) return true;
    const allowed = () =>
      this.guard.owner() === s.owner &&
      s.run_id === t.current &&
      this.guard.task(t.id) === t &&
      s.authority === t.authority &&
      t.status === 'done' &&
      s.delegation_id === t.delegationId &&
      s.session_id === t.sessionId &&
      !t.takeover &&
      !!t.personalReview &&
      s.terminal === reviewScope(t.personalReview);
    if (!allowed()) return false;
    try {
      const result = captureReviewVersion({
        db: this.host.catalog.db,
        taskId: t.id,
        runId: t.current,
        workspace: t.workspace,
        sessionId: t.sessionId,
        messages: this.guard.messages(t, messages),
        files,
        authority: this.effectAuthority(t),
        authorized: allowed,
      });
      return !!result && result.digest === s.input_version && result.count === s.total;
    } catch {
      return false;
    }
  }
  /** Persist the first interruption even when the process is still alive.
   * A fresh manual grant gets a new step, never a fresh account. */
  pause(t: Assignment, id: string, retry: boolean, cause: ReviewInterruptionCause) {
    const s = this.steps.forRequest(id);
    if (!s || s.task_id !== t.id || s.epoch !== this.steps.epoch || !active(s)) return { retry, cause };
    const record = this.steps.interrupted(s);
    const limit = this.steps.expire(record);
    const safe = retry && limited && !limit && this.steps.attempt(id)?.phase === 'received';
    if (!safe) this.steps.retire(record, 'blocked', limit ?? cause);
    return { retry: safe, cause };
  }
  finish(id: string | undefined, t: Assignment) {
    if (!id) return;
    const step = this.steps.forRequest(id);
    if (!step || step.task_id !== t.id || step.epoch !== this.steps.epoch || !active(step)) return;
    this.retire(t);
    const after = this.steps.find(step.step_id);
    if (after && active(after) && (!t.wake || t.wake.id !== step.wake_id))
      this.steps.retire(after, 'invalid', 'stopped');
  }
  progress(t: Assignment): ReviewProgress | undefined {
    const step = this.step(t);
    if (
      !step ||
      step.owner !== this.guard.owner() ||
      !this.host.reviewUsage ||
      step.delegation_id !== t.delegationId ||
      step.session_id !== t.sessionId ||
      step.authority !== t.authority ||
      t.takeover
    )
      return;
    const summary = this.host.reviewUsage.summarize(step.owner, step.delegation_id);
    const counted = reviewBatchProgress(this.host.catalog.db, {
      stepId: step.step_id,
      owner: step.owner,
      delegationId: step.delegation_id,
      taskId: step.task_id,
      runId: step.run_id,
      sessionId: step.session_id,
      authority: step.authority,
    });
    return {
      state: step.state,
      ...(step.reason && { reason: step.reason }),
      finished:
        step.state !== 'invalid' && counted?.total === step.total
          ? Math.max(step.finished, counted.finished)
          : step.finished,
      total: step.total,
      autoUsed: step.auto_used,
      autoLimit: MAX_AUTO_REVIEWS,
      deadline: step.deadline ?? undefined,
      ...summary,
    };
  }
}
