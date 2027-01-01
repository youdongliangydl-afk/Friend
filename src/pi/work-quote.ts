import {randomUUID} from 'node:crypto';
import {structuredQuoteInput, type StructuredQuoteInput} from './desktop-dialogue-work';
import {analyzeQuote, reviseQuoteBudget, type QuoteBookIssue, type QuoteCalculation} from './quote-book';
import {recoverQuoteWorkbook, writeQuoteWorkbook, type QuoteWorkbookResult} from './quote-book-file';
import {voiceQuote} from './work-desk-voice';
import type {WorkDeskInput, WorkDeskRow} from './work-desk-contract';
import type {WorkQuoteAction, WorkQuoteCard} from './work-quote-contract';
import type {QuoteSource, QuoteWindow, QuoteWindowPage, WorkQuoteHost} from './work-quote-host';

export type {QuoteSource, QuoteSourceRead, QuoteWindow, WorkQuoteHost} from './work-quote-host';

type QuoteStart = Extract<StructuredQuoteInput, {kind: 'start'}>;
type Unversioned<T> = T extends unknown ? Omit<T, 'version'> : never;
type Card = Unversioned<WorkQuoteCard>;
type Phase = Card['state'] | 'writing';

type Job = WorkDeskInput & {
  root: string;
  phase: Phase;
  start: QuoteStart;
  card: WorkQuoteCard;
  summary: string;
  fileId?: string;
  calculation?: QuoteCalculation;
  sha256?: string;
  previous?: string;
  external?: 'file' | 'window';
};

type WindowReceipt = {
  target?: string; checked: readonly string[]; page?: QuoteWindowPage; pending?: string;
};
type WindowCheck = {verification: string; timeout: ReturnType<typeof setTimeout>};
const windowCheckTimeout = 120_000;

type ReadBinding =
  | {kind: 'file'; source: QuoteSource; text?: string}
  | {kind: 'window'; version: string; text: string};

const unavailable = () => Error('这份报价已变化，请重新核对。');
const missingRows = (): Card => ({state: 'needed', issue: {message: '还差报价条目'}, canReplace: true});
const missingBudget = (): Card => ({state: 'needed', issue: {message: '还差带币种的预算'}, canReplace: true});
const inProgress = new Set<Phase>(['working', 'choose', 'needed', 'route', 'paused', 'writing']);
const summaries: Record<Card['state'], string> = {
  working: '正在核对报价',
  choose: '用哪份报价？',
  needed: '还差报价信息',
  route: '制表已暂停',
  paused: '已停止读取报价',
  unknown: '写入结果未知',
  mismatch: '表格金额未核实',
  ready: '报价明细已核对',
  cancelled: '已取消制表',
  unavailable: '报价已失效',
};
const typeKeys: Record<WorkQuoteAction['op'], string[]> = {
  cancel: [], check: [], continue: [], confirmRoute: [], select: ['id'], supply: ['text'], open: ['fileVersion'],
};

function parseAction(raw: unknown): WorkQuoteAction | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return;
  const action = raw as Record<string, unknown>;
  if (typeof action.op !== 'string' || !Object.hasOwn(typeKeys, action.op)) return;
  const keys = typeKeys[action.op as WorkQuoteAction['op']];
  if (Object.keys(action).length !== keys.length + 2 || typeof action.version !== 'string' ||
      !keys.every(key => typeof action[key] === 'string')) return;
  return raw as WorkQuoteAction;
}

const amountText = (cents: number, currency: string) =>
  new Intl.NumberFormat('zh-CN', {style: 'currency', currency, maximumFractionDigits: 2}).format(cents / 100);
const fileName = (job: Job) => job.previous ? '报价明细（修订）.xlsx' : '报价明细.xlsx';

function quoteIssue(issue: QuoteBookIssue): Card {
  const rows = issue.items.slice(0, 3).map(label => ({label: label.slice(0, 72), value: '待核对'}));
  if (issue.currency && rows.length < 4) {
    const currency = issue.currency;
    rows.push(...issue.verifiedItems.slice(0, 4 - rows.length).map(item =>
      ({label: item.name, value: amountText(item.amountCents, currency)})));
  }
  return {state: 'needed', issue: {message: issue.message, ...(rows.length && {rows})}, canReplace: true};
}

/** Add a single amount only when the owner labels the exact incomplete row.
 * All other supplements must explicitly replace the input with checked lines. */
function replaceMissingLine(original: string, correction: string) {
  if (/[\r\n\t]/u.test(correction)) return;
  const match = /^(.{1,48}?)(?:\s*[:：]\s*|\s+)([\d,]+(?:\.\d{1,2})?\s*(?:元|美元|欧元|港元|CNY|USD|EUR|HKD))$/iu.exec(correction);
  if (!match) return;
  const rows = original.split(/\r?\n|;|,(?!\d)/u);
  const incomplete = rows.flatMap((line, index) => {
    const missing = /^(.{1,48}?)\s*[:：]?\s*(?:另计|未提供|待定|未注明|缺失)[。.]?$/u.exec(line.trim());
    return missing?.[1].trim() === match[1].trim() ? [index] : [];
  });
  if (incomplete.length !== 1) return;
  rows[incomplete[0]] = correction;
  return rows.join('\n');
}

/** This service does not run user instructions from a source. It handles
 * a bounded input as structured amounts, then verifies a private file. */
export class WorkQuote {
  private offers = new Map<string, Map<string, QuoteSource>>();
  private bindings = new Map<string, ReadBinding>();
  private windowReceipts = new Map<string, WindowReceipt>();
  private windowChecks = new Map<string, WindowCheck>();
  private operations = new Set<string>();
  private writes = new Set<string>();
  private stopped = false;

  constructor(private host: WorkQuoteHost) {
    const {db} = host;
    db.exec(`CREATE TABLE IF NOT EXISTS pi_work_quote(
      owner TEXT NOT NULL, request TEXT NOT NULL, root TEXT NOT NULL, at INTEGER NOT NULL,
      phase TEXT NOT NULL, version TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY(owner,request)
    ) STRICT`);
    // A request interrupted before its write was registered had no durable
    // receipt or transferable source grant. Existing file writes are recovered read-only.
    for (const entry of db.prepare(
      "SELECT data FROM pi_work_quote WHERE phase IN ('working','choose','route','paused','needed')").all()) {
      const job = this.decode(entry);
      if (job && (job.external || job.phase !== 'needed')) this.set(job, {state: 'unavailable'});
    }
  }

  private decode(row: {data?: unknown} | undefined): Job | undefined {
    return row && typeof row.data === 'string' ? JSON.parse(row.data) as Job : undefined;
  }

  private get(owner: string, request: string) {
    return this.decode(this.host.db.prepare('SELECT data FROM pi_work_quote WHERE owner=? AND request=?').get(owner, request));
  }

  private latest(owner: string, root?: string, ready = false) {
    const clause = root === undefined ? '' : ' AND root=?';
    const where = ready ? " AND phase='ready'" : '';
    return this.decode(this.host.db.prepare(
      `SELECT data FROM pi_work_quote WHERE owner=?${clause}${where} ORDER BY at DESC,rowid DESC LIMIT 1`
    ).get(...(root === undefined ? [owner] : [owner, root])));
  }

  private active(owner: string) {
    return !this.stopped && this.host.current(owner);
  }

  private current(job: Job) {
    return this.active(job.owner) && this.get(job.owner, job.request)?.card.version === job.card.version;
  }

  private key(job: Job) {
    return JSON.stringify([job.owner, job.request]);
  }

  private set(job: Job, card: Card, patch: Partial<Job> = {}, phase: Phase = card.state, summary = summaries[card.state]) {
    const next: Job = {...job, ...patch, phase, summary, card: {...card, version: randomUUID()}};
    const result = this.host.db.prepare(
      'UPDATE pi_work_quote SET phase=?,version=?,data=? WHERE owner=? AND request=? AND version=?'
    ).run(next.phase, next.card.version, JSON.stringify(next), job.owner, job.request, job.card.version);
    if (!result.changes) return;
    if (!inProgress.has(phase)) this.release(job);
    if (this.active(job.owner)) this.host.changed(job.owner);
    return next;
  }

  private release(job: Job) {
    this.offers.delete(this.key(job));
    this.bindings.delete(this.key(job));
    this.windowReceipts.delete(this.key(job));
    this.stopWindowCheck(this.key(job));
  }

  private stopWindowCheck(key: string) {
    const check = this.windowChecks.get(key);
    if (!check) return;
    clearTimeout(check.timeout);
    this.windowChecks.delete(key);
  }

  private sourceCurrent(job: Job) {
    if (!job.external) return true;
    const binding = this.bindings.get(this.key(job));
    if (binding?.kind === 'file') {
      return this.host.sourceCurrent?.(job.owner, binding.source, job.request) === true;
    }
    if (binding?.kind === 'window') {
      const view = this.host.quoteWindow?.(job.owner);
      return view?.state === 'read' && view.version === binding.version;
    }
    return false;
  }

  private async run(job: Job, action: () => Promise<void>) {
    const key = job.card.version;
    if (this.operations.has(key)) return;
    this.operations.add(key);
    try {
      await action();
    } catch {
      if (!this.active(job.owner)) return;
      const current = this.get(job.owner, job.request);
      if (!current) return;
      if (current.phase === 'writing') this.set(current, {state: 'unknown', name: fileName(current)});
      else if (current.phase === 'working') this.set(current, {state: 'unavailable'});
    } finally {
      this.operations.delete(key);
    }
  }

  input({voiceArgs, ...input}: WorkDeskInput) {
    if (!this.active(input.owner)) return false;
    if (this.get(input.owner, input.request)) return true;
    const parsed = input.voice ? voiceQuote(voiceArgs) : structuredQuoteInput(input.text);
    if (!parsed) return false;
    const previous = parsed.kind === 'revise' ? this.latest(input.owner) : undefined;
    if (parsed.kind === 'revise' && (!previous || previous.phase !== 'ready' ||
        input.at < previous.at || input.at - previous.at > 600_000)) return false;
    const start: QuoteStart = parsed.kind === 'start'
      ? parsed : {kind: 'start', budget: parsed.budget, text: '', window: false};
    const job: Job = {
      ...input, root: previous?.root ?? input.request, start, previous: previous?.request,
      phase: 'working', card: {state: 'working', version: randomUUID()}, summary: summaries.working,
    };
    const inserted = this.host.db.prepare('INSERT OR IGNORE INTO pi_work_quote VALUES (?,?,?,?,?,?,?)')
      .run(job.owner, job.request, job.root, job.at, job.phase, job.card.version, JSON.stringify(job));
    if (inserted.changes) {
      this.host.changed(job.owner);
      void this.run(job, async () => {
        if (previous) await this.revise(job, previous);
        else await this.start(job);
      });
    }
    return true;
  }

  private async start(job: Job) {
    if (!this.current(job)) return;
    if (!job.start.budget) {
      this.set(job, missingBudget());
      return;
    }
    if (job.start.text && !job.start.explicitWindow) {
      await this.calculate(job, job.start.text);
      return;
    }
    const window = job.start.window && !job.start.title ? this.host.quoteWindow?.(job.owner) : undefined;
    if (job.start.explicitWindow && job.start.text) {
      const pending = '报价来源';
      this.windowReceipts.set(this.key(job), {target: window?.target, checked: [], pending});
      this.set(job, this.pausedCard({pending}), {external: 'window'});
      return;
    }
    if (window && (job.start.explicitWindow || window.state !== 'route')) {
      await this.readWindow(job, window);
      return;
    }
    if (job.start.explicitWindow) {
      this.set(job, this.pausedCard({pending: '当前报价窗口'}), {external: 'window'});
      return;
    }
    const sources = this.host.sources?.(job.owner, job.start.title, job.request) ?? [];
    if (this.host.sourceCurrent && this.host.read && sources.length) {
      const unique = sources.filter((source, index) => sources.findIndex(other => source.id === other.id) === index);
      const offered = new Map(unique.slice(0, 20).map(source => [randomUUID(), source]));
      this.offers.set(this.key(job), offered);
      this.set(job, {state: 'choose', sources: [...offered].map(([id, source]) => ({
        id, title: source.title, detail: source.detail,
      }))}, {external: 'file'});
      return;
    }
    if (window) {
      await this.readWindow(job, window);
      return;
    }
    this.set(job, missingRows());
  }

  private async readWindow(job: Job, window: QuoteWindow) {
    if (!this.current(job)) return;
    const key = this.key(job);
    if (window.state === 'route') {
      this.set(job, this.routeCard(window), {external: 'window'});
      return;
    }
    const existing = this.windowReceipts.get(key);
    const currentRows = window.verifiedRows ?? [];
    if (existing?.target && existing.target !== window.target) {
      this.set(job, this.pausedCard({checked: this.checkedText(existing), pending: '核对原报价窗口'}),
        {external: 'window'});
      return;
    }
    if (window.state === 'paused') {
      const current = {target: window.target, checked: currentRows, page: window.page, pending: window.pending};
      const preservesChecked = existing?.checked.every(item => currentRows.includes(item));
      const receipt = existing && (existing.page || !preservesChecked) ? existing : current;
      this.windowReceipts.set(key, receipt);
      this.set(job, this.pausedCard({
        checked: this.checkedText(receipt) ?? window.checked,
        pending: existing?.page && window.page && existing.page.total !== window.page.total
          ? '报价页码已变化' : receipt.pending ?? (receipt === current ? window.pending : '完整报价待核对'),
      }), {external: 'window'});
      return;
    }
    if (existing?.page && existing.page.total > 1 && window.page?.total !== 1) {
      this.set(job, this.pausedCard({checked: this.checkedText(existing), pending: existing.pending ?? '完整报价待核对'}),
        {external: 'window'});
      return;
    }
    if (existing?.checked.some(item => !currentRows.includes(item))) {
      this.set(job, this.pausedCard({checked: this.checkedText(existing), pending: '报价条目已变化'}),
        {external: 'window'});
      return;
    }
    this.windowReceipts.set(key, {target: window.target, checked: currentRows, page: window.page});
    this.bindings.set(key, {kind: 'window', text: window.text, version: window.version});
    const bound = this.set(job, {state: 'working'}, {external: 'window'});
    if (bound) await this.calculate(bound, window.text);
  }

  private checkedText(receipt: WindowReceipt | undefined) {
    if (!receipt) return;
    const {checked, page} = receipt;
    const amounts = checked.length ? checked.slice(0, 2).join('、') + (checked.length > 2 ? ' 等 ' + checked.length + ' 项' : '') : undefined;
    return page && checked.length ? '第 ' + page.current + ' 页 · ' + amounts : amounts;
  }

  private routeCard(state: Extract<QuoteWindow, {state: 'route'}>): Card {
    const {account, scope, cost} = state;
    return {state: 'route', account, scope, cost, canConfirm: !!this.host.reviewRoute};
  }

  private pausedCard(state: {checked?: string; pending?: string}): Card {
    return {state: 'paused', title: '已停止读取报价', checked: state.checked, pending: state.pending, resume: !!this.host.checkWindow};
  }

  private async select(job: Job, choice: string) {
    const source = this.offers.get(this.key(job))?.get(choice);
    if (!source) throw unavailable();
    if (!this.host.read || !this.host.sourceCurrent?.(job.owner, source, job.request)) {
      this.set(job, {state: 'unavailable'});
      return;
    }
    const next = this.set(job, {state: 'working'});
    if (!next) return;
    this.offers.delete(this.key(job));
    const result = await this.host.read(job.owner, source, job.request);
    if (!this.current(next)) return;
    if (result.state === 'route') {
      this.set(next, this.routeCard(result));
      return;
    }
    if (result.state === 'paused') {
      this.set(next, this.pausedCard(result));
      return;
    }
    if (result.state !== 'read' || !this.host.sourceCurrent?.(job.owner, source, job.request)) {
      this.set(next, {state: 'unavailable'});
      return;
    }
    this.bindings.set(this.key(next), {kind: 'file', source, text: result.text});
    await this.calculate(next, result.text);
  }

  private async calculate(job: Job, text: string) {
    if (!this.current(job)) return;
    if (!this.sourceCurrent(job)) {
      this.set(job, {state: 'unavailable'}, {start: {...job.start, text: ''}});
      return;
    }
    const computed = analyzeQuote({text, budget: job.start.budget ?? ''});
    if (!computed.ok) {
      const start = job.external ? job.start : {...job.start, text};
      this.set(job, quoteIssue(computed.issue), {start});
      return;
    }
    await this.write(job, computed.calculation);
  }

  private async revise(job: Job, previous: Job) {
    const source = await this.verifiedFile(previous);
    if (!this.current(job)) return;
    if (!source || !previous.calculation || this.latest(job.owner, job.root, true)?.request !== previous.request) {
      this.set(job, {state: 'unavailable'});
      return;
    }
    const revised = reviseQuoteBudget(previous.calculation, job.start.budget ?? '');
    if (!revised.ok) {
      this.set(job, quoteIssue(revised.issue), {start: {...job.start, budget: undefined}});
      return;
    }
    await this.write(job, revised.calculation);
  }

  private async supply(job: Job, raw: string) {
    const text = raw.normalize('NFKC').trim();
    if (!text || text.length > 8000 || text.includes('\0')) throw unavailable();
    if (job.previous) {
      const prior = this.get(job.owner, job.previous);
      if (!prior) throw unavailable();
      const budget = structuredQuoteInput('这次预算改成 ' + text);
      if (budget?.kind !== 'revise') return;
      const working = this.set(job, {state: 'working'}, {start: {...job.start, budget: budget.budget}});
      if (working) await this.revise(working, prior);
      return;
    }
    if (!job.start.budget) {
      const budget = structuredQuoteInput('这次预算改成 ' + text);
      if (budget?.kind !== 'revise') return;
      const working = this.set(job, {state: 'working'}, {start: {...job.start, budget: budget.budget}});
      if (working) await this.start(working);
      return;
    }
    const binding = this.bindings.get(this.key(job));
    if (job.external && !this.sourceCurrent(job)) {
      this.set(job, {state: 'unavailable'});
      return;
    }
    const original = binding?.text ?? job.start.text;
    const replacement = replaceMissingLine(original, text);
    const corrected = replacement ?? text;
    if (original) {
      const prior = analyzeQuote({text: original, budget: job.start.budget});
      const update = analyzeQuote({text: corrected, budget: job.start.budget});
      const itemKey = (name: string) => name.normalize('NFKC').replace(/\s+/gu, '').toLowerCase();
      if (!prior.ok && prior.issue.kind === 'budget') {
        const budget = structuredQuoteInput('这次预算改成 ' + text);
        if (budget?.kind !== 'revise') return;
        const working = this.set(job, {state: 'working'}, {start: {...job.start, budget: budget.budget}});
        if (working) await this.calculate(working, original);
        return;
      }
      const kept = prior.ok ? prior.calculation.items : prior.issue.verifiedItems;
      const supplied = update.ok ? update.calculation.items : update.issue.verifiedItems;
      const suppliedNames = new Set(supplied.map(item => itemKey(item.name)));
      // A full replacement has to represent every unresolved original row.
      // An invalid replacement never becomes the baseline for a later edit.
      const unresolved = !prior.ok && ['duplicate', 'currency', 'missing'].includes(prior.issue.kind)
        ? prior.issue.items.map(name => name.replace(/[:：]?\s*(?:另计|未提供|待定|未注明|缺失)[。.]?$/u, '').trim())
        : [];
      const missingTotal = !prior.ok && prior.issue.kind === 'total' &&
        !/(?:^|[\r\n;,])\s*(?:合计|总计|总金额|总价|总报价|报价合计|应付金额|total|grand total)\s*(?=[\d:,=|\t ]|[¥$])/imu.test(corrected);
      if (!replacement && (!update.ok || missingTotal || kept.some(item => !suppliedNames.has(itemKey(item.name))) ||
          unresolved.some(name => !suppliedNames.has(itemKey(name))))) {
        const issue = prior.ok ? undefined : prior.issue;
        this.set(job, issue ? quoteIssue(issue) : {state: 'needed', issue: {message: '请补充完整明细'}, canReplace: true});
        return;
      }
      if (replacement && !update.ok &&
          (!supplied.length || supplied.every(item => kept.some(old => itemKey(old.name) === itemKey(item.name))))) {
        // For a narrow supplement, advance only once its added item has been checked.
        // Otherwise keep the unresolved original line available for another answer.
        this.set(job, quoteIssue(update.issue));
        return;
      }
    }
    if (binding) binding.text = corrected;
    await this.calculate(job, corrected);
  }

  private async write(job: Job, calculation: QuoteCalculation) {
    const key = this.key(job);
    if (this.writes.has(key)) return;
    this.writes.add(key);
    try {
      const writing = this.set(job, {state: 'working'}, {calculation, fileId: randomUUID()}, 'writing');
      if (!writing?.fileId || !this.current(writing)) return;
      if (!this.sourceCurrent(writing)) {
        this.set(writing, {state: 'unavailable'}, {calculation: undefined});
        return;
      }
      const options = {directory: this.host.directory, fileId: writing.fileId, calculation};
      const written = await writeQuoteWorkbook(options);
      if (!this.current(writing)) return;
      if (!this.sourceCurrent(writing)) {
        this.set(writing, {state: 'unavailable'}, {calculation: undefined});
        return;
      }
      // Always re-open the persisted artifact. A writer receipt alone is
      // insufficient, and a mismatch can never authorize a second write.
      const checked = written.status === 'verified' || written.status === 'mismatch'
        ? await recoverQuoteWorkbook(options) : written;
      if (!this.current(writing)) return;
      if (!this.sourceCurrent(writing)) {
        this.set(writing, {state: 'unavailable'}, {calculation: undefined});
        return;
      }
      const result = checked.status === 'missing' && written.status === 'mismatch' ? written :
        checked.status === 'verified' && written.status === 'verified' && written.sha256 !== checked.sha256
          ? {status: 'unknown' as const, verifiedItems: []} : checked;
      this.finish(writing, result, false);
    } finally {
      this.writes.delete(key);
    }
  }

  private async recover(job: Job) {
    if (!this.current(job) || !job.fileId || !job.calculation) return;
    const result = await recoverQuoteWorkbook({directory: this.host.directory, fileId: job.fileId, calculation: job.calculation});
    if (this.current(job)) this.finish(job, result, true);
  }

  private finish(job: Job, result: QuoteWorkbookResult, recovered: boolean) {
    if (!job.fileId || !job.calculation) return;
    const {currency, totalCents, budgetCents, remainingCents, items} = job.calculation;
    if (result.status === 'verified') {
      const prior = job.previous ? this.get(job.owner, job.previous) : undefined;
      const previous = prior?.phase === 'ready' && prior.fileId && prior.calculation
        ? {version: prior.fileId, budgetCents: prior.calculation.budgetCents, remainingCents: prior.calculation.remainingCents}
        : undefined;
      const balance = (remainingCents < 0 ? '超预算 ' : '预算还剩 ') + amountText(Math.abs(remainingCents), currency);
      this.set(job, {
        state: 'ready', file: {name: fileName(job), version: job.fileId},
        currency, totalCents, budgetCents, remainingCents, count: items.length, items: items.slice(0, 2),
        ...(recovered && {recovered: true}), ...(previous && {previous}),
      }, {sha256: result.sha256}, 'ready', '合计 ' + amountText(totalCents, currency) + '，' + balance + '。');
      return;
    }
    if (result.status === 'mismatch') {
      this.set(job, {state: 'mismatch', currency, expectedCents: totalCents,
        observedCents: result.observedTotalCents, items: result.verifiedItems.slice(0, 8)});
      return;
    }
    this.set(job, {state: 'unknown', name: fileName(job)});
  }

  private async verifiedFile(job: Job) {
    if (!this.current(job) || job.phase !== 'ready' || !job.calculation || !job.fileId || !job.sha256) return;
    const result = await recoverQuoteWorkbook({directory: this.host.directory, fileId: job.fileId, calculation: job.calculation});
    if (!this.current(job)) return;
    if (result.status === 'verified' && result.sha256 === job.sha256) return result;
    if (result.status === 'mismatch') this.finish(job, result, false);
    else this.set(job, {state: 'unavailable'});

  }

  async act(owner: string, request: string, raw: WorkQuoteAction) {
    if (!this.active(owner)) throw unavailable();
    const action = parseAction(raw);
    const job = this.get(owner, request);
    if (!action || !job || action.version !== job.card.version) throw unavailable();
    if (action.op === 'cancel' && (inProgress.has(job.phase) || job.phase === 'unknown' || job.phase === 'mismatch')) {
      this.set(job, {state: 'cancelled'}, {start: {...job.start, text: ''}, calculation: undefined});
      return;
    }
    if (action.op === 'select' && job.phase === 'choose') {
      await this.run(job, () => this.select(job, action.id));
      return;
    }
    if (action.op === 'supply' && job.phase === 'needed') {
      if (!action.text.trim() || action.text.length > 8000 || action.text.includes('\0')) throw unavailable();
      await this.run(job, () => this.supply(job, action.text));
      return;
    }
    if (action.op === 'continue' && job.phase === 'paused' && job.card.state === 'paused' && job.card.resume && this.host.checkWindow) {
      const {title, checked, pending} = job.card;
      const waiting = this.set(job, {state: 'paused', title, checked, pending});
      if (!waiting) return;
      const key = this.key(job);
      const verification = randomUUID();
      const timeout = setTimeout(() => {
        if (this.windowChecks.get(key)?.verification !== verification) return;
        this.stopWindowCheck(key);
        const receipt = this.windowReceipts.get(key);
        this.set(waiting, this.pausedCard({checked, pending: receipt?.page ? receipt.pending ?? '窗口未核对' : '窗口未核对'}));
      }, windowCheckTimeout);
      timeout.unref();
      this.windowChecks.set(key, {verification, timeout});
      try {
        await this.host.checkWindow(owner, verification);
      } catch (error) {
        if (this.windowChecks.get(key)?.verification === verification) this.stopWindowCheck(key);
        if (this.current(waiting)) this.set(waiting, this.pausedCard({checked, pending}));
        throw error;
      }
      return;
    }
    if (action.op === 'confirmRoute' && job.phase === 'route' && job.card.state === 'route' && job.card.canConfirm && this.host.reviewRoute) {
      const {account, scope, cost} = job.card;
      const waiting = this.set(job, {state: 'route', account, scope, cost, canConfirm: false});
      if (!waiting) return;
      try {
        await this.host.reviewRoute(owner);
      } catch (error) {
        if (this.current(waiting)) this.set(waiting, this.routeCard({state: 'route', account, scope, cost}));
        throw error;
      }
      return;
    }
    if (action.op === 'check' && job.phase === 'unknown') {
      await this.run(job, () => this.recover(job));
      return;
    }
    if (action.op === 'open' && job.phase === 'ready') {
      const target = action.fileVersion === job.fileId ? job : job.previous ? this.get(owner, job.previous) : undefined;
      if (!target || target.root !== job.root || target.fileId !== action.fileVersion) throw unavailable();
      const result = await this.verifiedFile(target);
      if (!result || !this.current(job)) throw Error('这版明细无法打开。');
      await this.host.open(result.path);
      return;
    }
    throw unavailable();
  }

  private jobs(owner: string, phase?: Phase) {
    return this.host.db.prepare('SELECT data FROM pi_work_quote WHERE owner=?' + (phase ? ' AND phase=?' : '') +
      ' ORDER BY at,rowid').all(...(phase ? [owner, phase] : [owner])).map(row => this.decode(row)!);
  }

  rows(owner: string): WorkDeskRow<WorkQuoteCard>[] {
    if (!this.active(owner)) return [];
    return this.jobs(owner).map(job => {
      const {owner, request, at, text} = job;
      let {card, summary} = job;
      if (card.state === 'choose') {
        const candidates = this.offers.get(this.key(job));
        const sources = card.sources.filter(({id}) => {
          const source = candidates?.get(id);
          return !!source && !!this.host.sourceCurrent?.(owner, source, request);
        });
        card = sources.length ? {...card, sources} : {state: 'unavailable', version: card.version};
      }
      if (card.state === 'needed' && job.external && !this.sourceCurrent(job)) {
        card = {state: 'unavailable', version: card.version};
      }
      if (card.state === 'unavailable') summary = summaries.unavailable;
      return {owner, request, at, text, summary, card};
    });
  }

  tick(owner: string) {
    if (!this.active(owner)) return;
    for (const job of this.jobs(owner, 'writing')) {
      if (!this.writes.has(this.key(job))) void this.run(job, () => this.recover(job));
    }
  }

  /** The existing desktop gate calls this only after a genuine takeover. */
  pauseWindow(owner: string, checked?: string, pending?: string) {
    if (!this.active(owner)) return;
    const job = this.latest(owner);
    if (!job?.start.window || job.start.text && !job.start.explicitWindow || job.start.title || job.external === 'file' ||
        !['working', 'needed', 'route', 'paused'].includes(job.phase)) return;
    const key = this.key(job);
    const visible = this.host.quoteWindow?.(owner);
    const receipt = this.windowReceipts.get(key) ?? {
      target: visible?.target, checked: visible?.verifiedRows ?? [], page: visible?.page,
      pending: visible?.state === 'paused' ? visible.pending : undefined,
    };
    this.windowReceipts.set(key, receipt);
    this.bindings.delete(key);
    this.stopWindowCheck(key);
    this.set(job, this.pausedCard({
      checked: checked ?? this.checkedText(receipt), pending: pending ?? receipt.pending ?? '原报价待核对',
    }), {external: 'window'});
  }

  /** A fresh receipt can continue only the original window check. */
  refreshWindow(owner: string, verification?: string) {
    if (!this.active(owner) || !verification) return;
    const job = this.latest(owner);
    if (!job?.start.budget || job.phase !== 'paused' || job.external !== 'window' ||
        this.windowChecks.get(this.key(job))?.verification !== verification) return;
    const observed = this.host.quoteWindow?.(owner);
    if (!observed || observed.request !== verification) return;
    this.stopWindowCheck(this.key(job));
    void this.run(job, () => this.readWindow(job, observed));
  }

  invalidate(owner: string, reason?: 'files' | 'model') {
    if (this.stopped) return;
    for (const job of this.jobs(owner)) {
      if (!job.external || !inProgress.has(job.phase)) continue;
      if (reason === 'files' && job.external !== 'file' || reason === 'model' && job.external !== 'window') continue;
      if (reason === 'model' && (job.phase === 'route' || job.phase === 'paused')) {
        const key = this.key(job);
        this.stopWindowCheck(key);
        const existing = this.windowReceipts.get(key);
        this.set(job, this.pausedCard({checked: this.checkedText(existing), pending: '核对原报价窗口'}));
        continue;
      }
      this.release(job);
      this.set(job, {state: 'unavailable'}, {calculation: undefined});
    }
  }

  clear(owner: string) {
    if (this.stopped) return;
    for (const job of this.jobs(owner)) this.release(job);
    this.host.db.prepare('DELETE FROM pi_work_quote WHERE owner=?').run(owner);
    if (this.active(owner)) this.host.changed(owner);
  }

  close() {
    this.stopped = true;
    this.offers.clear();
    this.bindings.clear();
    this.windowReceipts.clear();
    for (const key of this.windowChecks.keys()) this.stopWindowCheck(key);
  }

  watchVersion(owner: string, request: string): string | undefined {
    if (!this.active(owner)) return;
    const job = this.get(owner, request);
    if (job?.phase === 'ready' && job.calculation?.currency === 'CNY' && this.latest(owner, job.root, true)?.request === request) {
      return job.fileId;
    }
  }

  async watchDelivery(owner: string, request: string) {
    const version = this.watchVersion(owner, request);
    const job = version ? this.get(owner, request) : undefined;
    if (!job?.calculation || !await this.verifiedFile(job) || this.watchVersion(owner, request) !== version) return;
    const {budgetCents, items} = job.calculation;
    return {version: version!, title: job.start.title ?? '报价明细', budgetMinor: budgetCents, currency: 'CNY' as const,
      lines: items.map(item => ({label: item.name, amountMinor: item.amountCents}))};
  }
}
