import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { personalMatterPauseIntent, samePersonalMatterTarget, type PersonalMatterPauseCommand,
  type PersonalMatterPauseTarget, type PersonalMatterPauseView, type PersonalMatterStepState } from './personal-matter-pause-contract';

export type PersonalMatterParticipant = {
  id: string;
  label: string;
  state: PersonalMatterStepState;
  version: string | number;
  hidden?: boolean;
  held?: boolean;
  pause?: () => boolean | void | Promise<boolean | void>;
  resume?: () => void | Promise<void>;
};

export type PersonalMatterPauseScope = {
  target: PersonalMatterPauseTarget;
  related: PersonalMatterPauseTarget[];
  title: string;
  steps: PersonalMatterParticipant[];
};

type Options = {
  scope: (owner: string, target: PersonalMatterPauseTarget) => PersonalMatterPauseScope | undefined;
  automaticResume?: (owner: string) => boolean;
  changed: () => void;
  now?: () => number;
};

type Receipt = {
  target: PersonalMatterPauseTarget;
  held: boolean;
  resume: string[];
  continued: string[];
  cancelled: string[];
  failed: string[];
  at: number;
};

type Review = { ticket: string; expires: number; signature: string };
const stale = () => Error('事项已变化，请重新核对。');
const busy = () => Error('事项正在更新。');
const noSteps = '当前没有可暂停的步骤。';
class NoMatterPauseSteps extends Error {}
const terminal = new Set<PersonalMatterStepState>(['expired', 'completed', 'cancelled', 'submitted', 'released']);
const requiresReview = new Set<PersonalMatterStepState>(['stopping', 'authorization', 'offline', 'blocked', 'unknown']);

function validTarget(value: unknown): value is PersonalMatterPauseTarget {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const { id, kind } = value as PersonalMatterPauseTarget;
  return ['matter', 'watch', 'invitation'].includes(kind) &&
    typeof id === 'string' && id.length <= 200 && /^[\w:-]+$/u.test(id);
}

function address(owner: string, target: PersonalMatterPauseTarget) {
  return JSON.stringify([owner, target.kind, target.id]);
}

function signature(row: Receipt, scope: PersonalMatterPauseScope) {
  return JSON.stringify([row.resume, row.failed, scope.related, scope.steps.map(step =>
    [step.id, step.label, step.state, step.version, !!step.held, !!step.resume])]);
}

export class PersonalMatterPause {
  private readonly reviews = new Map<string, Review>();
  private readonly pending = new Set<string>();
  private readonly pausing = new Set<string>();
  private readonly invalidated = new Set<string>();
  private readonly now: () => number;

  constructor(private readonly db: DatabaseSync, private readonly options: Options) {
    this.now = options.now ?? Date.now;
    db.exec(`
      CREATE TABLE IF NOT EXISTS pi_personal_matter_pause(
        owner TEXT NOT NULL, kind TEXT NOT NULL, id TEXT NOT NULL, data TEXT NOT NULL,
        PRIMARY KEY(owner,kind,id)
      ) STRICT;
    `);
    const sessions = db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='sessions'").get();
    if (sessions) db.exec(`
      CREATE TRIGGER IF NOT EXISTS pi_personal_matter_pause_owner_removed AFTER DELETE ON sessions BEGIN
        DELETE FROM pi_personal_matter_pause WHERE owner=OLD.id;
      END;
    `);
  }

  private get(owner: string, target: PersonalMatterPauseTarget): Receipt | undefined {
    const row = this.db.prepare('SELECT data FROM pi_personal_matter_pause WHERE owner=? AND kind=? AND id=?')
      .get(owner, target.kind, target.id);
    if (row) return JSON.parse(String(row.data)) as Receipt;
  }

  private save(owner: string, row: Receipt) {
    if (this.invalidated.has(address(owner, row.target))) throw stale();
    this.db.prepare('INSERT OR REPLACE INTO pi_personal_matter_pause VALUES(?,?,?,?)')
      .run(owner, row.target.kind, row.target.id, JSON.stringify(row));
  }

  private reconcile(owner: string, row: Receipt, scope: PersonalMatterPauseScope) {
    const retained = new Set(scope.steps.filter(step => !terminal.has(step.state)).map(step => step.id));
    const resume = row.resume.filter(id => retained.has(id));
    const failed = row.failed.filter(id => retained.has(id));
    const held = resume.length > 0;
    if (held === row.held && resume.length === row.resume.length && failed.length === row.failed.length) return;
    row.resume = resume;
    row.failed = failed;
    row.held = held;
    this.reviews.delete(address(owner, row.target));
    this.save(owner, row);
  }

  clear(owner: string, range: { since?: number; until?: number } = {}) {
    const rows = this.db.prepare(`SELECT data FROM pi_personal_matter_pause WHERE owner=?
      AND json_extract(data,'$.at') BETWEEN ? AND ?`)
      .all(owner, range.since ?? 0, range.until ?? Number.MAX_SAFE_INTEGER);
    const remove = this.db.prepare('DELETE FROM pi_personal_matter_pause WHERE owner=? AND kind=? AND id=?');
    for (const entry of rows) {
      const { target } = JSON.parse(String(entry.data)) as Receipt;
      const key = address(owner, target);
      if (this.pending.has(key)) this.invalidated.add(key);
      this.reviews.delete(key);
      remove.run(owner, target.kind, target.id);
    }
  }

  private project(owner: string, row: Receipt, scope: PersonalMatterPauseScope): PersonalMatterPauseView {
    const key = address(owner, row.target);
    const ticket = this.reviews.get(key);
    const review = row.held && ticket && ticket.expires > this.now() && ticket.signature === signature(row, scope)
      ? { ticket: ticket.ticket, expires: ticket.expires } : undefined;
    const visible = scope.steps.filter(item => !item.hidden);
    const live = new Set(visible.map(item => item.id));
    const steps = visible.map(({ id, label, state, resume }) => {
      if (row.continued.includes(id) && state === 'running') state = 'continued';
      if (review && row.resume.includes(id) && state === 'paused' && resume) state = 'ready';
      return { id, label, state };
    });
    // A removed preview is represented only by its scoped, nonsensitive label.
    for (const id of row.cancelled) {
      if (!live.has(id)) steps.push({ id, label: '发送核对', state: 'cancelled' });
    }
    const stopping = row.held && steps.some(step => step.state === 'stopping');
    const partial = row.failed.length > 0 || (row.held && steps.some(step =>
      step.state === 'continued' || step.state === 'running'));
    return { target: scope.target, related: scope.related, title: scope.title,
      phase: this.pausing.has(key) || stopping ? 'pausing' : partial ? 'partial' :
        row.held ? 'paused' : row.continued.length ? 'resumed' : 'closed',
      steps, ...(review && { review }) };
  }

  view(owner: string): PersonalMatterPauseView[] {
    const rows = this.db.prepare('SELECT data FROM pi_personal_matter_pause WHERE owner=? ORDER BY rowid DESC')
      .all(owner).map(row => JSON.parse(String(row.data)) as Receipt);
    return rows.flatMap(row => {
      const scope = this.options.scope(owner, row.target);
      if (!scope || !samePersonalMatterTarget(row.target, scope.target)) return [];
      if (!this.pending.has(address(owner, row.target))) this.reconcile(owner, row, scope);
      return this.project(owner, row, scope);
    });
  }

  held(owner: string, target: PersonalMatterPauseTarget) {
    if (!validTarget(target)) return false;
    const id = target.kind + ':' + target.id;
    return this.db.prepare('SELECT data FROM pi_personal_matter_pause WHERE owner=?').all(owner)
      .some(row => {
        const record = JSON.parse(String(row.data)) as Receipt;
        if (!record.held || !record.resume.includes(id)) return false;
        if (!this.pending.has(address(owner, record.target))) {
          const scope = this.options.scope(owner, record.target);
          if (scope && samePersonalMatterTarget(record.target, scope.target)) this.reconcile(owner, record, scope);
        }
        return record.held && record.resume.includes(id);
      });
  }

  command(owner: string, command: PersonalMatterPauseCommand, currentOwner = () => true): Promise<PersonalMatterPauseView> {
    if (command?.op !== 'matterPause' || !validTarget(command.target) ||
      !currentOwner() || !['pause', 'preview', 'continue', 'keep', 'resume'].includes(command.action)) throw stale();
    const scope = this.options.scope(owner, command.target);
    if (!scope) throw stale();
    const key = address(owner, scope.target);
    if (this.pending.has(key)) throw busy();
    this.pending.add(key);
    return this.apply(owner, key, scope, command, currentOwner).finally(() => {
      this.invalidated.delete(key);
      this.pending.delete(key);
      this.options.changed();
    });
  }

  private async apply(owner: string, key: string, scope: PersonalMatterPauseScope, command: PersonalMatterPauseCommand,
    currentOwner: () => boolean) {
    const prior = this.get(owner, scope.target);
    const row: Receipt = prior ?? {
      target: scope.target, held: false, resume: [], continued: [], cancelled: [], failed: [], at: this.now(),
    };
    if (prior) this.reconcile(owner, row, scope);
    const current = () => {
      if (this.invalidated.has(key) || !currentOwner()) throw stale();
      const next = this.options.scope(owner, scope.target);
      if (!next || !samePersonalMatterTarget(next.target, scope.target)) throw stale();
      return next;
    };
    if (command.action === 'pause') {
      const actions = scope.steps.filter(step => step.pause);
      const live = actions.filter(item => !item.id.startsWith('preview:'));
      const previews = actions.filter(item => item.id.startsWith('preview:'));
      const cancelled = new Set(row.cancelled);
      const pause = (initial: PersonalMatterParticipant) => {
        const item = current().steps.find(step => step.id === initial.id && step.version === initial.version);
        if (!item?.pause) throw stale();
        return item.pause();
      };
      const cancelPreviews = () => Promise.all(previews.map(async initial => {
        try {
          if (!await pause(initial)) return false;
          cancelled.add(initial.id);
          return true;
        } catch {
          return false;
        }
      }));
      if (!live.length) {
        const closed = (await cancelPreviews()).some(Boolean);
        if (!closed && !row.held) throw new NoMatterPauseSteps(noSteps);
        this.reviews.delete(key);
        if (closed) row.cancelled = [...cancelled];
        // Only a durable business hold belongs in the stored pause history.
        // Cancelling a preview without one leaves the underlying matter untouched.
        if (closed && prior) this.save(owner, row);
        return this.project(owner, row, current());
      }

      // Capture the real business steps before the first async boundary.
      const resume = new Set([...row.resume, ...live.map(item => item.id)]);
      row.held = true;
      row.continued = [];
      row.failed = [];
      row.resume = [...resume];
      this.reviews.delete(key);
      this.save(owner, row);
      this.pausing.add(key);
      this.options.changed();
      // A pending identity lookup must be cancelled before the related
      // watch moves away from the version used to open the preview.
      try {
        await cancelPreviews();
        await Promise.all(live.map(async initial => {
          try {
            await pause(initial);
          } catch {
            row.failed.push(initial.id);
            resume.delete(initial.id);
          }
        }));
      } finally {
        this.pausing.delete(key);
      }
      row.resume = [...resume];
      row.held = row.resume.length > 0;
      row.cancelled = [...cancelled];
      this.save(owner, row);
      const settled = current();
      this.reconcile(owner, row, settled);
      return this.project(owner, row, settled);
    }
    if (command.action === 'preview' || command.action === 'continue') {
      // A pause created before linked controls existed can only restore the
      // exact control being reviewed. Other independently paused steps stay held.
      if (!row.held) {
        const id = command.target.kind + ':' + command.target.id;
        const paused = scope.steps.find(step => step.id === id && !terminal.has(step.state) &&
          (step.held || step.state === 'paused'));
        if (!paused) throw stale();
        row.held = true;
        row.resume = [id];
        this.save(owner, row);
      }
      if (command.action === 'continue' && this.options.automaticResume?.(owner)) {
        const selected = scope.steps.filter(step => row.resume.includes(step.id) && step.resume && step.state === 'paused');
        if (selected.length && selected.length === row.resume.length && !row.failed.length &&
            !scope.steps.some(step => requiresReview.has(step.state)))
          return this.resume(owner, key, row, selected, current, live =>
            this.options.automaticResume?.(owner) === true && !live.steps.some(step => requiresReview.has(step.state)));
      }
      this.reviews.set(key, { ticket: randomUUID(), expires: this.now() + 120_000, signature: signature(row, scope) });
      return this.project(owner, row, scope);
    }
    if (command.action === 'keep') {
      if (!row.held) throw stale();
      this.reviews.delete(key);
      return this.project(owner, row, scope);
    }
    if (command.action !== 'resume') throw stale();
    const review = this.reviews.get(key);
    const { steps, ticket } = command;
    if (!row.held || !review || ticket !== review.ticket || review.expires <= this.now() ||
      review.signature !== signature(row, scope) || !Array.isArray(steps) || !steps.length ||
      new Set(steps).size !== steps.length) throw stale();
    const selected = scope.steps.filter(step => steps.includes(step.id) &&
      row.resume.includes(step.id) && step.resume && step.state === 'paused');
    if (selected.length !== steps.length) throw stale();
    return this.resume(owner, key, row, selected, current);
  }

  private async resume(owner: string, key: string, row: Receipt, selected: PersonalMatterParticipant[],
    current: () => PersonalMatterPauseScope, canContinue: (scope: PersonalMatterPauseScope) => boolean = () => true) {
    this.reviews.delete(key);
    for (const step of selected) {
      try {
        const currentScope = current();
        const item = currentScope.steps.find(next => next.id === step.id && next.version === step.version && next.state === 'paused');
        if (!canContinue(currentScope) || !item?.resume) throw stale();
        await item.resume();
        row.resume = row.resume.filter(id => id !== item.id);
        row.failed = row.failed.filter(id => id !== item.id);
        row.continued.push(item.id);
        this.save(owner, row);
      } catch {
        if (!row.failed.includes(step.id)) row.failed.push(step.id);
      }
    }
    const settled = current();
    row.held = row.resume.length > 0;
    this.save(owner, row);
    this.reconcile(owner, row, settled);
    return this.project(owner, row, settled);
  }

  controlTurn(owner: string, text: string, target?: PersonalMatterPauseTarget, current?: () => boolean) {
    const action = personalMatterPauseIntent(text);
    if (!action) return;
    return this.controlAction(owner, action, target, current);
  }

  controlAction(owner: string, action: 'pause'|'preview', target?: PersonalMatterPauseTarget, current?: () => boolean) {
    if (!target) return 'select' as const;
    return this.command(owner, { op: 'matterPause', target, action: action === 'preview' ? 'continue' : action }, current).catch(error => {
      if (error instanceof NoMatterPauseSteps) return 'empty' as const;
      throw error;
    });
  }
}

export function personalMatterPauseSpeech(view: PersonalMatterPauseView | 'select' | 'empty') {
  if (view === 'select') return '请先选中要处理的事项。';
  if (view === 'empty') return noSteps;
  if (view.review) return '有步骤待核对。';
  if (view.phase === 'closed') return view.steps.some(step => step.id.startsWith('preview:') && step.state === 'cancelled')
    ? '已取消发送核对。' : '事项已结束。';
  if (view.phase === 'pausing') return view.title + '正在暂停。';
  if (view.phase === 'partial') return view.title + '有步骤待核对。';
  const priorSend = view.steps.some(step => step.state === 'unknown') ? ' 发送结果待核实。' : '';
  return view.title + (view.phase === 'paused' ? '已暂停。' : '已继续。') + priorSend;
}
