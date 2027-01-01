import { randomUUID } from 'node:crypto';
import { isAbsolute, parse, relative, resolve, sep } from 'node:path';
import { validScheduleSpec } from './schedule';
import type { DatabaseSync } from 'node:sqlite';
import type { QuoteWatchAction, QuoteWatchCard, QuoteWatchLine, QuoteWatchStage } from './quote-watch-contract';
import {
  chooseQuoteSource, quoteLineTotal, readQuoteSource, validQuoteAmount, type QuoteSource,
} from './quote-watch-source';

export interface QuoteWatchDelivery {
  version: string;
  title: string;
  budgetMinor: number;
  currency: 'CNY';
  lines: QuoteWatchLine[];
}

export interface QuoteWatchHost {
  db: DatabaseSync;
  changed(owner: string): void;
  current(owner: string): boolean;
  delivery(owner: string, request: string): Promise<QuoteWatchDelivery | undefined>;
  deliveryVersion(owner: string, request: string): string | undefined;
  selectSource(owner: string): Promise<string | undefined>;
  now?: () => number;
}

type Observation = NonNullable<QuoteWatchCard['checked']> & { lines: QuoteWatchLine[] };
type Plan = Omit<QuoteWatchCard, 'source' | 'checked' | 'maxDeadline' | 'stage'> & {
  stage: Exclude<QuoteWatchStage, 'ready'>;
  version: string;
  startedAt?: number;
  source?: QuoteSource;
  sourceName?: string;
  previousSourcePath?: string;
  checked?: Observation;
  baseline?: Omit<Observation, 'at'>;
};
type Round = { opened: number; checkedAt?: number; digest?: string };
const interval = 60 * 60_000;
const stableAfter = 4_000;
const retryFor = 60_000;

function running(stage: QuoteWatchStage) {
  return stage === 'scheduled' || stage === 'checking' || stage === 'unstable';
}

function unsettled(plan: Plan) {
  return running(plan.stage) || plan.stage === 'paused' || plan.stage === 'revoked' || plan.stage === 'setup';
}

function sourceIsIn(folder: string, plan: Plan) {
  const source = plan.source?.path ?? plan.previousSourcePath;
  if (!source) return false;
  const within = relative(folder, source);
  return within !== '' && !isAbsolute(within) && within !== '..' && !within.startsWith('..' + sep);
}

function stop(plan: Plan, stage: 'ended' | 'expired' | 'triggered', at: number): Plan {
  return {
    ...plan, stage, token: randomUUID(), stoppedAt: at,
    nextAt: undefined, source: undefined, previousSourcePath: undefined, baseline: undefined, unavailable: undefined,
  };
}

function revoked(plan: Plan): Plan {
  return {
    ...plan, stage: 'revoked', token: randomUUID(), nextAt: undefined, unavailable: undefined,
    previousSourcePath: plan.source?.path ?? plan.previousSourcePath, source: undefined,
  };
}

function trigger(plan: Plan, current: Observation): NonNullable<QuoteWatchCard['trigger']> {
  const previous = plan.checked ?? plan.baseline!;
  const was = new Map(previous.lines.map(row => [row.label, row.amountMinor]));
  const increases = current.lines.flatMap(({ label, amountMinor }) => {
    const prior = was.get(label);
    if (amountMinor <= (prior ?? 0)) return [];
    return [{ label, fromMinor: prior, toMinor: amountMinor }];
  }).sort((a, b) => (b.toMinor - (b.fromMinor ?? 0)) - (a.toMinor - (a.fromMinor ?? 0)));
  return { at: current.at, totalMinor: current.totalMinor, previousTotalMinor: previous.totalMinor,
    overMinor: current.totalMinor - plan.budgetMinor, increases };
}

/** Owner-only, single-file price checks driven by the existing Personal clock. */
export class QuoteWatch {
  private readonly ready = new Map<string, { version: string; token: string }>();
  private readonly starting = new Set<string>();
  private readonly ownerEpochs = new Map<string, number>();
  private readonly rounds = new Map<string, Round>();
  private readonly reading = new Set<string>();
  private readonly selecting = new Set<string>();
  private closed = false;

  constructor(private readonly host: QuoteWatchHost) {
    host.db.exec(`
      CREATE TABLE IF NOT EXISTS quote_watch(
        owner TEXT NOT NULL, request TEXT NOT NULL, plan TEXT NOT NULL,
        PRIMARY KEY(owner, request)
      );
      CREATE TABLE IF NOT EXISTS quote_watch_clock(owner TEXT PRIMARY KEY, at INTEGER NOT NULL);
    `);
  }

  private key(owner: string, request: string) { return JSON.stringify([owner, request]); }
  private now() { return this.host.now?.() ?? Date.now(); }

  private current(owner: string) { return !this.closed && this.host.current(owner); }

  private read(owner: string, request: string): Plan | undefined {
    const row = this.host.db.prepare('SELECT plan FROM quote_watch WHERE owner=? AND request=?')
      .get(owner, request);
    if (row) return JSON.parse(String(row.plan)) as Plan;
  }

  private plans(owner: string) {
    return this.host.db.prepare('SELECT request,plan FROM quote_watch WHERE owner=?')
      .all(owner).map(row => ({ request: String(row.request), plan: JSON.parse(String(row.plan)) as Plan }));
  }

  private save(owner: string, request: string, plan: Plan, changed = true) {
    this.host.db.prepare(`
      INSERT INTO quote_watch(owner,request,plan) VALUES (?,?,?)
      ON CONFLICT(owner,request) DO UPDATE SET plan=excluded.plan
    `).run(owner, request, JSON.stringify(plan));
    if (changed) this.host.changed(owner);
  }

  private update(owner: string, request: string, plan: Plan, next: Partial<Plan>) {
    this.rounds.delete(this.key(owner, request));
    this.save(owner, request, { ...plan, ...next, token: randomUUID() });
  }

  card(owner: string, request: string): QuoteWatchCard | undefined {
    if (!this.current(owner)) return;
    const plan = this.read(owner, request);
    if (plan) {
      const checked = plan.checked && { at: plan.checked.at, totalMinor: plan.checked.totalMinor };
      return {
        stage: plan.stage, token: plan.token, checked, budgetMinor: plan.budgetMinor,
        source: plan.sourceName, sourceSelected: !!plan.source,
        canSkip: this.rounds.has(this.key(owner, request)), deadline: plan.deadline,
        offline: plan.offline, nextAt: plan.nextAt, trigger: plan.trigger,
        unavailable: plan.unavailable, stoppedAt: plan.stoppedAt,
      };
    }
    const version = this.host.deliveryVersion(owner, request);
    if (!version) return;
    const key = this.key(owner, request);
    const challenge = this.ready.get(key);
    if (challenge?.version === version) return { stage: 'ready', token: challenge.token, budgetMinor: 0 };
    const token = randomUUID();
    this.ready.set(key, { token, version });
    return { stage: 'ready', token, budgetMinor: 0 };
  }

  async act(owner: string, request: string, action: QuoteWatchAction): Promise<void> {
    if (!this.current(owner) || !action || typeof action.token !== 'string')
      throw Error('盯价操作已失效');
    const key = this.key(owner, request);
    const plan = this.read(owner, request);
    if (!plan && action.op === 'start') {
      await this.start(owner, request, action.token);
      return;
    }
    if (!plan || plan.token !== action.token) throw Error('盯价状态已变更');
    const now = this.now();
    if (plan.deadline !== undefined && now >= plan.deadline && unsettled(plan)) {
      this.rounds.delete(key);
      this.save(owner, request, stop(plan, 'expired', plan.deadline));
      return;
    }
    if (plan.stage === 'setup') {
      if (action.op === 'pick') { await this.pick(owner, request, plan); return; }
      if (action.op === 'confirm') {
        await this.confirm(owner, request, plan, action.budgetMinor, action.deadline);
        return;
      }
      if (action.op === 'dismiss') {
        if (plan.deadline !== undefined) this.save(owner, request, revoked(plan));
        else {
          this.host.db.prepare('DELETE FROM quote_watch WHERE owner=? AND request=?').run(owner, request);
          this.host.changed(owner);
        }
        return;
      }
    }
    if (action.op === 'skip' && this.rounds.has(key) && (plan.stage === 'checking' || plan.stage === 'unstable')) {
      this.update(owner, request, plan, { stage: 'scheduled', nextAt: now + interval, unavailable: undefined });
      return;
    }
    if (action.op === 'pause' && running(plan.stage)) {
      this.update(owner, request, plan, { stage: 'paused', stoppedAt: now, nextAt: undefined, unavailable: undefined });
      return;
    }
    if (action.op === 'resume' && plan.stage === 'paused') {
      const source = plan.source && await chooseQuoteSource(plan.source.path);
      if (!this.current(owner) || this.read(owner, request)?.token !== plan.token) return;
      if (this.now() >= plan.deadline!) {
        this.save(owner, request, stop(plan, 'expired', plan.deadline!));
      } else if (!source || source.identity !== plan.source?.identity) {
        this.save(owner, request, revoked(plan));
      } else {
        this.update(owner, request, plan, {
          stage: 'scheduled', stoppedAt: undefined, startedAt: this.now(), nextAt: this.now(),
        });
      }
      return;
    }
    if (action.op === 'budget' && (running(plan.stage) || plan.stage === 'paused') &&
        validQuoteAmount(action.budgetMinor) && action.budgetMinor > 0) {
      const next = plan.stage === 'paused' ? {} : { stage: 'scheduled' as const, nextAt: now, unavailable: undefined };
      this.update(owner, request, plan, { ...next, budgetMinor: action.budgetMinor });
      return;
    }
    if (action.op === 'end' && unsettled(plan) && plan.deadline !== undefined) {
      this.rounds.delete(key);
      this.save(owner, request, stop(plan, 'ended', now));
      return;
    }
    if (action.op === 'revoke' && (running(plan.stage) || plan.stage === 'paused')) {
      this.rounds.delete(key);
      this.save(owner, request, revoked(plan));
      return;
    }
    if (action.op === 'reauthorize' && plan.stage === 'revoked') {
      this.update(owner, request, plan, { stage: 'setup', source: undefined });
      return;
    }
    throw Error('盯价操作已失效');
  }

  private async start(owner: string, request: string, token: string) {
    const key = this.key(owner, request);
    const ready = this.ready.get(key);
    if (!ready || ready.token !== token || this.host.deliveryVersion(owner, request) !== ready.version)
      throw Error('报价明细已变更');
    if (this.starting.has(key)) return;
    this.starting.add(key);
    const epoch = this.ownerEpochs.get(owner);
    try {
      const delivery = await this.host.delivery(owner, request);
      if (!this.current(owner) || !delivery || delivery.version !== ready.version ||
          this.host.deliveryVersion(owner, request) !== ready.version || this.read(owner, request) ||
          this.ownerEpochs.get(owner) !== epoch || this.ready.get(key) !== ready)
        throw Error('报价明细无法核对');
      const totalMinor = quoteLineTotal(delivery.lines);
      if (delivery.currency !== 'CNY' || totalMinor === undefined || !validQuoteAmount(delivery.budgetMinor))
        throw Error('报价金额无法核对');
      this.ready.delete(key);
      this.save(owner, request, {
        stage: 'setup', token: randomUUID(), version: delivery.version, budgetMinor: delivery.budgetMinor,
        baseline: { lines: delivery.lines, totalMinor },
      });
    } finally { this.starting.delete(key); }
  }

  private async pick(owner: string, request: string, plan: Plan) {
    const key = this.key(owner, request);
    if (this.selecting.has(key)) return;
    this.selecting.add(key);
    try {
      const choice = await this.host.selectSource(owner);
      if (!choice || !this.current(owner) || this.read(owner, request)?.token !== plan.token) return;
      const source = await chooseQuoteSource(choice);
      if (!this.current(owner) || this.read(owner, request)?.token !== plan.token) return;
      if (!source || (plan.previousSourcePath !== undefined && plan.previousSourcePath !== source.path))
        throw Error(plan.sourceName ? '请选择原报价表' : '请选择报价 CSV 或 TSV');
      this.update(owner, request, plan, { source, sourceName: source.name });
    } finally {
      this.selecting.delete(key);
    }
  }

  private async confirm(owner: string, request: string, plan: Plan, budgetMinor: number, deadline: number) {
    const source = plan.source;
    if (!source || !validQuoteAmount(budgetMinor) || budgetMinor <= 0 ||
        !validScheduleSpec({ kind: 'once', at: deadline }) || deadline <= this.now() ||
        (plan.deadline !== undefined && (deadline !== plan.deadline || budgetMinor !== plan.budgetMinor)))
      throw Error('请核对报价表、预算和截止时间');
    if (plan.deadline === undefined) {
      const delivery = await this.host.delivery(owner, request);
      if (delivery?.version !== plan.version || this.host.deliveryVersion(owner, request) !== plan.version)
        throw Error('报价明细已变更');
    }
    const selected = await chooseQuoteSource(source.path);
    if (!this.current(owner) || this.read(owner, request)?.token !== plan.token) return;
    if (this.now() >= deadline) throw Error('截止时间已过');
    if (!selected || source.identity !== selected.identity) throw Error('报价表已变更，请重新选择');
    if (plan.deadline === undefined && this.host.deliveryVersion(owner, request) !== plan.version)
      throw Error('报价明细已变更');
    this.update(owner, request, plan, {
      stage: 'scheduled', nextAt: this.now(), deadline, budgetMinor, stoppedAt: undefined,
      startedAt: this.now(),
      previousSourcePath: undefined,
    });
  }

  tick(owner: string, recovery?: 'startup' | 'resume'): Promise<void> | undefined {
    if (!this.current(owner)) return;
    const rows = this.plans(owner).filter(({ plan }) => plan.deadline !== undefined && unsettled(plan));
    if (!rows.length) return;
    const now = this.now();
    const last = Number(this.host.db.prepare('SELECT at FROM quote_watch_clock WHERE owner=?').get(owner)?.at);
    if (!Number.isFinite(last) || now - last >= 15_000 || recovery) this.host.db.prepare(`
      INSERT INTO quote_watch_clock(owner,at) VALUES (?,?)
      ON CONFLICT(owner) DO UPDATE SET at=excluded.at
    `).run(owner, now);
    const work: Promise<void>[] = [];
    for (const { request, plan } of rows) {
      const key = this.key(owner, request);
      const deadline = plan.deadline!;
      const offlineFrom = Math.max(Number.isFinite(last) ? last : 0, plan.startedAt ?? 0);
      const offline = recovery && running(plan.stage) && offlineFrom > 0 && offlineFrom < deadline &&
        now - offlineFrom >= 10_000;
      const current = !offline ? plan : { ...plan, offline: { from: offlineFrom, to: Math.min(now, deadline) } };
      if (now >= deadline) {
        this.rounds.delete(key);
        this.save(owner, request, stop(current, 'expired', deadline));
      } else if (running(current.stage)) {
        if (offline) {
          this.update(owner, request, current, { stage: 'scheduled', nextAt: now, unavailable: undefined });
        } else if (!this.reading.has(key) && current.nextAt !== undefined && current.nextAt <= now) {
          work.push(this.advance(owner, request, current, key).catch(() => {}));
        }
      }
    }
    if (work.length) return Promise.all(work).then(() => {});
  }

  private async advance(owner: string, request: string, plan: Plan, key: string) {
    const now = this.now();
    const previousRound = this.rounds.get(key);
    const round = previousRound ?? { opened: now };
    this.rounds.set(key, round);
    this.reading.add(key);
    try {
      if (!plan.source) {
        this.rounds.delete(key);
        this.save(owner, request, revoked(plan));
        return;
      }
      const current = () => this.current(owner) && this.now() < plan.deadline! &&
        this.read(owner, request)?.token === plan.token;
      const read = await readQuoteSource(plan.source, current);
      if (!current()) return;
      const at = this.now();
      if (read.kind === 'revoked') {
        this.rounds.delete(key);
        this.save(owner, request, revoked(plan));
        return;
      }
      if (read.kind === 'ok' && round.digest === read.digest && at - round.checkedAt! >= stableAfter) {
        this.rounds.delete(key);
        const checked = { at, lines: read.lines, totalMinor: read.totalMinor };
        if (read.totalMinor > plan.budgetMinor) {
          const outcome = trigger(plan, checked);
          this.save(owner, request, { ...stop(plan, 'triggered', at), checked, trigger: outcome });
        } else {
          this.save(owner, request, {
            ...plan, stage: 'scheduled', checked, nextAt: at + interval, unavailable: undefined,
          });
        }
        return;
      }
      const unavailable = read.kind === 'ok' ?
        (round.digest && round.digest !== read.digest ? 'changing' : plan.unavailable) : read.kind;
      if (read.kind === 'ok') {
        if (round.digest !== read.digest) {
          round.digest = read.digest;
          round.checkedAt = at;
        }
      } else {
        round.digest = undefined;
        round.checkedAt = undefined;
      }
      if (at - round.opened >= retryFor) {
        this.rounds.delete(key);
        this.save(owner, request, { ...plan, stage: 'unstable', nextAt: at + interval, unavailable: unavailable ?? 'changing' });
      } else {
        const stage = unavailable ? 'unstable' : 'checking';
        if (!previousRound || stage !== plan.stage || unavailable !== plan.unavailable)
          this.save(owner, request, { ...plan, stage, unavailable });
      }
    } finally {
      this.reading.delete(key);
    }
  }

  invalidate(owner: string, revokedFolder?: string): void {
    let folder: string | undefined;
    if (revokedFolder !== undefined) {
      if (!isAbsolute(revokedFolder)) return;
      // Use the stored grant path. Its directory may now be missing or replaced by a symlink.
      folder = resolve(revokedFolder);
      if (folder === parse(folder).root) return;
    } else {
      this.ownerEpochs.set(owner, (this.ownerEpochs.get(owner) ?? 0) + 1);
      for (const key of this.ready.keys()) if (JSON.parse(key)[0] === owner) this.ready.delete(key);
    }
    let changed = false;
    for (const { request, plan } of this.plans(owner)) {
      if (!unsettled(plan) || (folder && !sourceIsIn(folder, plan))) continue;
      this.rounds.delete(this.key(owner, request));
      if (plan.deadline !== undefined) {
        this.save(owner, request, this.now() < plan.deadline ? revoked(plan) : stop(plan, 'expired', plan.deadline), false);
      } else {
        this.host.db.prepare('DELETE FROM quote_watch WHERE owner=? AND request=?').run(owner, request);
      }
      changed = true;
    }
    if (changed || !folder) this.host.changed(owner);
  }

  clear(owner: string): void {
    this.ownerEpochs.set(owner, (this.ownerEpochs.get(owner) ?? 0) + 1);
    for (const { request } of this.plans(owner)) this.rounds.delete(this.key(owner, request));
    for (const key of this.ready.keys()) if (JSON.parse(key)[0] === owner) this.ready.delete(key);
    this.host.db.prepare('DELETE FROM quote_watch WHERE owner=?').run(owner);
    this.host.db.prepare('DELETE FROM quote_watch_clock WHERE owner=?').run(owner);
  }

  close(): void {
    this.closed = true;
    this.ready.clear();
    this.rounds.clear();
  }
}
