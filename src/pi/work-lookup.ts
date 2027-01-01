import { createHash, randomUUID } from 'node:crypto';
import { basename, dirname } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { ordinaryWorkLookupAllowed } from './assistant-work-access';
import { projectCertificate, type ProjectCertificate } from './project-target';
import type { Message, Session, Snapshot } from './shared';
import type { WorkCheckResult } from './work-check-contract';
import { trustedWorkTest } from './work-check-evidence';
import { inspectWorkChecks } from './work-check-service';
import { voiceLookup } from './work-desk-voice';
import type { WorkDeskInput, WorkDeskRow } from './work-desk-contract';
import { workLookupResultText, type WorkLookupAction, type WorkLookupCard, type WorkLookupTarget } from './work-lookup-contract';

export type WorkLookupHost = {
  db: DatabaseSync;
  changed(owner: string): void;
  current(owner: string): boolean;
  snapshot(): Pick<Snapshot, 'assistantId' | 'sessions' | 'tasks' | 'workProjects'>;
  scope(owner: string): { projects: readonly string[]; excluded: readonly string[] };
  projectAllowed(workspace: string): boolean;
  visible(id: string): boolean;
  scanCurrent(owner: string, session: string, workspace: string): boolean;
  messages(id: string): readonly Message[];
};

type Candidate = {
  session: string;
  dir: ProjectCertificate;
  target: WorkLookupTarget;
  observed: boolean;
};
type Choice = Candidate & { choice: string };
type Evidence = { at: number; identity: string; manifest: string; version: string; check: string; fingerprint: string };
type TestBinding = { id: string; path: string; evidence: Evidence; viewport?: [number, number] };
type Authority = {
  sessions: Map<string, Session | undefined>;
  snapshot: ReturnType<WorkLookupHost['snapshot']>;
  scope: ReturnType<WorkLookupHost['scope']>;
};
type Query =
  | { state: 'choose'; token: string; expires: number; choices: Choice[] }
  | { state: 'permit' | 'reading'; token: string; expires: number; test: TestBinding; candidate: Candidate }
  | { state: 'result'; candidate: Candidate; check: WorkCheckResult | null; evidence?: Evidence }
  | { state: 'expired'; token: string; reselect: boolean }
  | { state: 'missing' | 'cancelled' }
  | { state: 'watchPermit'; token: string; expires: number; candidate: Candidate; until: number; evidence: Evidence }
  | { state: 'watchResult'; candidate: Candidate; passedAt?: number; until: number };
type Lookup = Omit<WorkDeskRow<never>, 'card' | 'summary'> & { state: Query; subject?: string; retired?: string[] };
type Operation = { owner: string; controller: AbortController };

const consentLifetime = 2 * 60_000;
const recentQuestionLifetime = 15 * 60_000;
const maxChoices = 40;
const stopped = () => ({ state: 'cancelled' as const });
const noMatch = () => ({ state: 'missing' as const });
const expired = (reselect: boolean): Query => ({ state: 'expired', token: randomUUID(), reselect });

function meaningful(value: string) {
  return value.normalize('NFKC').trim().toLowerCase().replace(/\s+/gu, ' ');
}

function display(value: string, fallback: string) {
  return value.normalize('NFKC').replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ').trim().slice(0, 72) || fallback;
}

const questionForm = /^(?:现在|目前)?(?:这版|当前版(?:本)?)(?:测过(?:了)?吗|测试过(?:了)?吗|测试通过(?:了)?吗)[?？。]?$/u;
function querySubject(text: string): string | undefined {
  const question = text.normalize('NFKC').trim();
  if (questionForm.test(question)) return '';
  const parts = question.match(/^([^，,。；;!?？\n]{1,100})[，, ]+([^，,。；;!\n]+)$/u);
  if (parts && questionForm.test(parts[2].trim())) return parts[1].trim();
}

function watchRequest(text: string, now: number): { until: number; subject: string } | undefined {
  const match = text.normalize('NFKC').trim().match(
    /^(?:(?:今天)?(上午|下午|晚上)?)?(\d{1,2}|[一二两三四五六七八九十]{1,3})(?:点|:)(半|[0-5]?\d分?)?前[，, ]?([^，,。；;!?？\n]{0,72}?)(?:测试)?(?:通过了|通过|测过了)[，, ]?(?:就)?(?:提醒我|告诉我)[?？。]?$/u,
  );
  if (!match) return;
  const digits = ['零', '一', '二', '三', '四', '五', '六', '七', '八', '九'];
  const number = (text: string) => text === '两' ? 2 : digits.indexOf(text);
  const parsed = match[2].split('十');
  let hour = /^\d+$/u.test(match[2]) ? Number(match[2]) :
    parsed.length === 1 ? number(parsed[0]) :
      parsed.length === 2 ? (parsed[0] ? number(parsed[0]) : 1) * 10 + (parsed[1] ? number(parsed[1]) : 0) : -1;
  if (match[1] && (hour < 1 || hour > 12)) hour = -1;
  if (match[1] === '上午' && hour === 12) hour = 0;
  if ((match[1] === '下午' || match[1] === '晚上') && hour > 0 && hour < 12) hour += 12;
  const minute = match[3] === '半' ? 30 : Number(match[3]?.replace(/分$/u, '') ?? 0);
  const date = new Date(now);
  const until = hour >= 0 && hour < 24 && minute < 60 ? date.setHours(hour, minute, 0, 0) : now;
  return { until, subject: match[4].trim() };
}

function keyboardLookup(text: string, now: number) {
  const watch = watchRequest(text, now);
  if (watch) return watch;
  const subject = querySubject(text);
  if (subject !== undefined) return {subject, until: undefined};
}

function matchesSubject(target: WorkLookupTarget, subject: string) {
  const name = meaningful(subject);
  const project = meaningful(target.project);
  const topic = meaningful(target.subject);
  return !name || [project, topic, project + '的' + topic, project + ' ' + topic, project + '/' + topic].includes(name);
}

function latestTest(messages: readonly Message[], cutoff: number) {
  return messages.findLast(message =>
    message.role === 'tool' && message.tool === 'run_tests' && !message.priorWorkspace &&
    Number.isFinite(message.at) && message.at > 0 && message.at <= cutoff);
}

function storedEvidence(message: Message, receipt = trustedWorkTest(message)): Evidence | undefined {
  if (!receipt) return;
  const target = receipt.target;
  const measurement = target?.measurement;
  const check = JSON.stringify([target?.path, measurement?.width, measurement?.height, measurement?.expected]);
  const fingerprint = createHash('sha256').update(JSON.stringify(receipt)).digest('hex');
  return { at: message.at, version: receipt.version, identity: receipt.identity, manifest: receipt.manifestHash, check,
    fingerprint };
}

function sameEvidence(left: Evidence | undefined, right: Evidence | undefined) {
  return left?.at === right?.at && left?.identity === right?.identity &&
    left?.manifest === right?.manifest && left?.version === right?.version && left?.check === right?.check && left?.fingerprint === right?.fingerprint;
}

function parseAction(raw: WorkLookupAction): WorkLookupAction {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || typeof raw.token !== 'string')
    throw Error('请在当前核对中操作。');
  const keys = Object.keys(raw);
  switch (raw.op) {
    case 'choose': if (keys.length === 3 && typeof raw.choice === 'string') return raw; break;
    case 'permit': case 'cancel': case 'reselect': case 'simulate': if (keys.length === 2) return raw;
  }
  throw Error('请在当前核对中操作。');
}

export class WorkLookup {
  private readonly active = new Map<string, Operation>();
  private closed = false;

  constructor(private readonly host: WorkLookupHost, private readonly now = Date.now) {
    host.db.exec(`CREATE TABLE IF NOT EXISTS pi_work_lookup(
      owner TEXT NOT NULL, request TEXT NOT NULL, at INTEGER NOT NULL, data TEXT NOT NULL,
      PRIMARY KEY(owner,request)
    ) STRICT`);
    // A restart retires invitations and in-flight reads. History never grants another read.
    const pending = host.db.prepare(`SELECT data FROM pi_work_lookup WHERE
      json_extract(data,'$.state.state') IN ('choose','permit','reading','watchPermit')`).all();
    for (const row of pending) {
      const lookup = JSON.parse(String(row.data)) as Lookup;
      this.save({ ...lookup, state: expired(lookup.state.state !== 'watchPermit') }, false);
    }
  }

  input({voiceArgs, ...input}: WorkDeskInput): boolean {
    const intent = input.voice ? voiceLookup(voiceArgs, this.now()) : keyboardLookup(input.text, this.now());
    if (!intent) return false;
    const authority = this.authority(input.owner);
    if (!authority) return false;
    if (this.get(input.owner, input.request)) return true;
    const {subject, until} = intent;
    if (until !== undefined) return this.offerWatch(input, {subject, until}, authority);
    this.save({ owner: input.owner, request: input.request, at: input.at, text: input.text,
      subject, state: this.options(authority, subject) });
    return true;
  }

  rows(owner: string): WorkDeskRow<WorkLookupCard>[] {
    const authority = this.authority(owner);
    if (!authority) return [];
    return this.refresh(owner, authority).rows.map(row => {
      const card = this.card(row.state);
      return { owner: row.owner, request: row.request, at: row.at, text: row.text, card, summary: this.summary(card) };
    });
  }

  async act(owner: string, request: string, raw: WorkLookupAction): Promise<void> {
    const action = parseAction(raw);
    const authority = this.authority(owner);
    if (!authority) throw Error('请回到已解锁的个人助理。');
    const row = this.get(owner, request);
    const state = row?.state;
    if (!row || !state || !('token' in state) || state.token !== action.token)
      throw Error('这次核对已变化。');
    const snapshot = this.revalidate(row, authority);
    if (snapshot !== row) {
      this.save(snapshot);
      return;
    }
    if (action.op === 'cancel') {
      this.abort(owner, request);
      this.save({ ...row, state: stopped() });
    } else if (state.state === 'choose' && action.op === 'choose') {
      const selection = state.choices.find(choice => choice.choice === action.choice);
      if (!selection) throw Error('请选择列表中的项目。');
      this.save({ ...row, state: this.permit(selection) });
    } else if (state.state === 'expired' && state.reselect && action.op === 'reselect') {
      this.save({ ...row, state: this.options(authority, row.subject ?? '', row.retired) });
    } else if (state.state === 'permit' && action.op === 'permit') {
      await this.read(row, state);
    } else if (state.state === 'watchPermit' && action.op === 'simulate') {
      this.simulate(row, state);
    } else {
      throw Error('这次核对已变化。');
    }
  }

  invalidate(owner: string) {
    const authority = this.authority(owner);
    if (!authority) {
      for (const [key, operation] of this.active) {
        if (operation.owner === owner) {
          operation.controller.abort();
          this.active.delete(key);
        }
      }
      for (const row of this.records(owner)) {
        if ('expires' in row.state)
          this.save({ ...row, state: expired(row.state.state !== 'watchPermit') }, false);
      }
      return;
    }
    if (this.refresh(owner, authority).changed) this.host.changed(owner);
  }

  private refresh(owner: string, authority: Authority) {
    let changed = false;
    const rows = this.records(owner).map(row => {
      const current = this.revalidate(row, authority);
      if (current !== row) {
        this.save(current, false);
        changed = true;
      }
      return current;
    });
    return { rows, changed };
  }

  clear(owner: string) {
    for (const row of this.records(owner)) this.abort(owner, row.request);
    this.host.db.prepare('DELETE FROM pi_work_lookup WHERE owner=?').run(owner);
    if (!this.closed) this.host.changed(owner);
  }

  close() {
    if (this.closed) return;
    for (const operation of this.active.values()) operation.controller.abort();
    this.active.clear();
    this.closed = true;
  }

  private authority(owner: string): Authority | undefined {
    if (this.closed) return;
    try {
      if (!this.host.current(owner)) return;
      const snapshot = this.host.snapshot();
      if (snapshot.assistantId !== owner) return;
      const sessions = new Map<string, Session | undefined>();
      const roots: Session[] = [];
      for (const session of snapshot.sessions) {
        sessions.set(session.id, sessions.has(session.id) ? undefined : session);
        if (session.kind === 'assistant' && !session.archived && !session.parentId && !session.isChild)
          roots.push(session);
      }
      if (roots.length !== 1 || roots[0].id !== owner || sessions.get(owner) !== roots[0]) return;
      return { sessions, snapshot, scope: this.host.scope(owner) };
    } catch {
      return;
    }
  }

  private projectName(projects: Snapshot['workProjects'], session: Session) {
    return display(projects?.find(project => project.path === session.workspace)?.name ?? basename(session.workspace), '项目');
  }

  private candidates({ sessions, snapshot, scope }: Authority, subject: string): Candidate[] {
    try {
      const candidates: Candidate[] = [];
      for (const session of sessions.values()) {
        if (!session || !ordinaryWorkLookupAllowed(session, snapshot.tasks) || scope.excluded.includes(session.id)) continue;
        const project = this.projectName(snapshot.workProjects, session);
        const worktree = display(session.branch || basename(dirname(session.workspace)) + '/' + basename(session.workspace), '工作树');
        const target = { project, worktree, subject: display(session.title, '项目会话') };
        if (!matchesSubject(target, subject) || !this.host.visible(session.id)) continue;
        if (!this.host.projectAllowed(session.workspace)) continue;
        const dir = projectCertificate(session.workspace);
        if (dir) candidates.push({ session: session.id, dir, target, observed: scope.projects.includes(dir.path) });
        if (candidates.length > maxChoices) return [];
      }
      return candidates;
    } catch {
      return [];
    }
  }

  private stillAllowed(authority: Authority | undefined, candidate: Candidate) {
    if (!authority) return false;
    try {
      const { sessions, snapshot, scope } = authority;
      const session = sessions.get(candidate.session);
      if (!session || !ordinaryWorkLookupAllowed(session, snapshot.tasks) || session.workspace !== candidate.dir.path ||
          this.projectName(snapshot.workProjects, session) !== candidate.target.project ||
          display(session.title, '项目会话') !== candidate.target.subject ||
          display(session.branch || basename(dirname(session.workspace)) + '/' + basename(session.workspace), '工作树') !== candidate.target.worktree ||
          scope.excluded.includes(session.id) || (candidate.observed && !scope.projects.includes(candidate.dir.path)) ||
          !this.host.visible(session.id) || !this.host.projectAllowed(candidate.dir.path)) return false;
      const current = projectCertificate(candidate.dir.path);
      return current?.device === candidate.dir.device && current.inode === candidate.dir.inode;
    } catch {
      return false;
    }
  }

  private revalidate(row: Lookup, authority: Authority) {
    const state = row.state;
    const reselect = !['watchPermit', 'watchResult'].includes(state.state);
    const revoked = 'candidate' in state && !this.stillAllowed(authority, state.candidate) ? state.candidate.session : undefined;
    if (revoked || ('expires' in state && this.now() >= state.expires)) {
      this.abort(row.owner, row.request);
      const retired = revoked ? [...new Set([...(row.retired ?? []), revoked])] : row.retired;
      return { ...row, retired, state: expired(reselect) };
    }
    if (state.state === 'choose') {
      const choices = state.choices.filter(choice => this.stillAllowed(authority, choice));
      if (!choices.length) return { ...row, state: expired(true) };
      if (choices.length !== state.choices.length)
        return { ...row, state: { ...state, choices, token: randomUUID() } };
    }
    return row;
  }

  private options(authority: Authority, subject: string, retired: string[] = []): Query {
    const candidates = this.candidates(authority, subject).filter(candidate => !retired.includes(candidate.session));
    if (!candidates.length) return noMatch();
    if (candidates.length === 1) return this.permit(candidates[0]);
    return { state: 'choose', choices: candidates.map(candidate => ({ ...candidate, choice: randomUUID() })),
      token: randomUUID(), expires: this.now() + consentLifetime };
  }

  private permit(candidate: Candidate): Query {
    try {
      const now = this.now();
      const messages = this.host.messages(candidate.session);
      const message = latestTest(messages, now);
      if (!message) return { state: 'result', candidate, check: null };
      const receipt = trustedWorkTest(message);
      const path = receipt?.target?.path;
      const evidence = receipt && storedEvidence(message, receipt);
      if (path && evidence && receipt?.metadata?.targetHash && messages.filter(item => item.id === message.id).length === 1) {
        const measurement = receipt?.target?.measurement;
        const viewport: [number, number] | undefined = measurement && [measurement.width, measurement.height];
        return { state: 'permit', candidate, token: randomUUID(), expires: now + consentLifetime,
          test: { id: message.id, path, evidence, viewport } };
      }
    } catch { /* unavailable test history */ }
    return { state: 'result', candidate, check: { status: 'unconfirmed' } };
  }

  private boundMessage(candidate: Candidate, test: TestBinding) {
    const messages = this.host.messages(candidate.session);
    const latest = latestTest(messages, this.now());
    if (latest?.id !== test.id || !sameEvidence(test.evidence, storedEvidence(latest)) ||
        messages.filter(message => message.id === test.id).length !== 1) return;
    return latest;
  }

  private async read(row: Lookup, permit: Extract<Query, { test: TestBinding }>) {
    const { candidate, test } = permit;
    const key = JSON.stringify([row.owner, row.request]);
    if (this.active.has(key)) throw Error('这次核对正在进行。');
    const controller = new AbortController();
    const reading = { ...permit, state: 'reading' as const, token: randomUUID() };
    const operation = { owner: row.owner, controller };
    this.active.set(key, operation);
    this.save({ ...row, state: reading });
    const current = () => {
      if (this.closed || controller.signal.aborted || this.active.get(key) !== operation || this.now() >= reading.expires)
        return false;
      try { return this.host.scanCurrent(row.owner, candidate.session, candidate.dir.path); }
      catch { return false; }
    };

    let check: WorkCheckResult = { status: 'unconfirmed' };
    try {
      if (!current() || !this.stillAllowed(this.authority(row.owner), candidate)) return;
      const message = this.boundMessage(candidate, test);
      if (message) {
        const results = await inspectWorkChecks(candidate.dir.path, [message], {
          messageIds: [test.id], frozen: true, targetPath: test.path, current, signal: controller.signal,
          authorize: path => path === test.path && current(),
        });
        check = results[test.id] ?? check;
      }
    } catch { /* retain the unconfirmed result */ }
    finally {
      const live = this.closed ? undefined : this.get(row.owner, row.request)?.state;
      if (live?.state === 'reading' && live.token === reading.token) {
        const allowed = this.stillAllowed(this.authority(row.owner), candidate);
        if (allowed && current()) {
          try {
            if (!this.boundMessage(candidate, test)) check = { status: 'unconfirmed' };
          } catch { check = { status: 'unconfirmed' }; }
          const evidence = check.status === 'unconfirmed' ? undefined : test.evidence;
          this.save({ ...row, state: { state: 'result', candidate, check, evidence } });
        } else {
          const retired = allowed ? row.retired :
            [...new Set([...(row.retired ?? []), candidate.session])];
          this.save({ ...row, retired, state: expired(true) });
        }
      }
      if (this.active.get(key) === operation) this.active.delete(key);
    }
  }

  private offerWatch(input: WorkDeskInput, watch: { until: number; subject: string }, authority: Authority) {
    const prior = this.records(input.owner).find(row => row.at < input.at && row.subject !== undefined);
    const subject = meaningful(watch.subject);
    const explicitlyTesting = input.voice || ['手机布局', '这项测试', '当前测试', '本次测试'].includes(subject) ||
      /(?:检查|测试)$/u.test(subject);
    if (!prior || this.now() - prior.at > recentQuestionLifetime) {
      if (!explicitlyTesting) return false;
      this.save({ ...input, state: noMatch() });
      return true;
    }
    const state = prior.state;
    if (state.state !== 'result' || !state.evidence || !this.stillAllowed(authority, state.candidate)) {
      if (subject && !explicitlyTesting) return false;
      this.save({ ...input, state: noMatch() });
      return true;
    }
    const { candidate, evidence, check } = state;
    const thisCheck = !input.voice && (['这项', '这项测试', '这版', '新版'].includes(subject) ||
      (subject === '手机布局' && !!check?.measurement));
    if (!thisCheck && !matchesSubject(candidate.target, subject)) {
      if (!explicitlyTesting) return false;
      this.save({ ...input, state: noMatch() });
      return true;
    }
    this.save({ ...input, state: watch.until <= this.now() ? expired(false) : {
      state: 'watchPermit', candidate, evidence, until: watch.until, token: randomUUID(),
      expires: Math.min(watch.until, this.now() + consentLifetime),
    } });
    return true;
  }

  private simulate(row: Lookup, state: Extract<Query, { state: 'watchPermit' }>) {
    let passedAt: number | undefined;
    try {
      // W32 rehearses a single notification from already recorded evidence.
      // It has no workspace reader, scheduler, model, tool, or notification transport.
      const messages = this.host.messages(state.candidate.session);
      const latest = latestTest(messages, Math.min(this.now(), state.until));
      const receipt = latest && trustedWorkTest(latest);
      const evidence = latest && receipt && storedEvidence(latest, receipt);
      if (latest && receipt?.metadata?.targetHash && receipt.status === 'passed' && evidence &&
          messages.filter(message => message.id === latest.id).length === 1 &&
          evidence.at > state.evidence.at && evidence.version !== state.evidence.version &&
          evidence.identity === state.evidence.identity && evidence.manifest === state.evidence.manifest &&
          evidence.check === state.evidence.check)
        passedAt = evidence.at;
    } catch {
      this.save({ ...row, state: expired(false) });
      return;
    }
    this.save({ ...row, state: this.stillAllowed(this.authority(row.owner), state.candidate) && this.now() < state.expires ?
      { state: 'watchResult', candidate: state.candidate, until: state.until, passedAt } : expired(false) });
  }

  private abort(owner: string, request: string) {
    const key = JSON.stringify([owner, request]);
    this.active.get(key)?.controller.abort();
    this.active.delete(key);
  }

  private get(owner: string, request: string) {
    const result = this.host.db.prepare('SELECT data FROM pi_work_lookup WHERE owner=? AND request=?').get(owner, request);
    return result && JSON.parse(String(result.data)) as Lookup;
  }

  private records(owner: string): Lookup[] {
    return this.host.db.prepare('SELECT data FROM pi_work_lookup WHERE owner=? ORDER BY at DESC,rowid DESC').all(owner)
      .map(result => JSON.parse(String(result.data)) as Lookup);
  }

  private save(row: Lookup, notify = true) {
    this.host.db.prepare(`INSERT INTO pi_work_lookup VALUES(?,?,?,?)
      ON CONFLICT(owner,request) DO UPDATE SET data=excluded.data`)
      .run(row.owner, row.request, row.at, JSON.stringify(row));
    if (notify) this.host.changed(row.owner);
  }

  private card(state: Query): WorkLookupCard {
    switch (state.state) {
      case 'choose': return { state: 'choose', token: state.token, choices: state.choices.map(({ target, choice }) => ({ ...target, choice })) };
      case 'permit': return { state: 'permit', token: state.token, target: state.candidate.target,
        file: state.test.path, viewport: state.test.viewport };
      case 'reading': return { state: 'reading', token: state.token, target: state.candidate.target };
      case 'result': return { state: 'result', target: state.candidate.target, check: state.check };
      case 'watchPermit': return { state: 'watchPermit', token: state.token, target: state.candidate.target, until: state.until };
      case 'watchResult': return { state: 'watchResult', target: state.candidate.target, until: state.until, passedAt: state.passedAt };
      case 'expired': case 'missing': case 'cancelled': return state;
    }
  }

  private summary(card: WorkLookupCard) {
    switch (card.state) {
      case 'choose': return '选择项目会话';
      case 'permit': return '授权核对测试';
      case 'reading': return '';
      case 'result': return workLookupResultText(card.check);
      case 'expired': return '核对已失效';
      case 'missing': return '未找到检查';
      case 'cancelled': return '';
      case 'watchPermit': return '测试提醒模拟';
      case 'watchResult': return card.passedAt ? '模拟 · 新版已通过' : '模拟 · 无新版通过记录';
    }
  }
}
