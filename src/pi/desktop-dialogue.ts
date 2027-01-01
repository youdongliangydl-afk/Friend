import { createHash, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { voiceDesktopPlan, type VoiceDesktopPlan } from './freefall-voice';
import type { VoiceDispatch } from './voice-intent';
import { voiceTurnId } from './personal-voice-contract';
import { desktopFields } from './freefall-fields';
import { desktopCalculation, type DesktopCalculation } from './freefall-plan';
import { outgoingDraftTurn } from './companion-outgoing-dialogue';
import { resolveNote, type DialogueNote, type NoteProgress, readNoteProgress } from './desktop-dialogue-note';
import { quoteAssignment, quoteItems } from './desktop-dialogue-work';
import type { QuoteWindow, QuoteWindowPage } from './work-quote-host';

type Window = { bundleId: string; pid: number; window: string; title?: string };
type Reading = Window & { value: number; subtotal?: number };
type Datum = {
  value: number; label: string; unit: string; request: string; at: number; taskId: string;
  expression?: string; divisor?: number;
};
type State = { total?: Datum; portion?: Datum; target?: Window; note?: NoteProgress };
type Snapshot = {
  owner: string; request: string; route: string; version: string | null; state: State;
  input: string; calculation?: DesktopCalculation; observedQuote: boolean; voicePlan?: VoiceDesktopPlan;
};
export type DesktopTurn = {
  voicePlan?: VoiceDesktopPlan;
  text: string;
  taskId: string;
  context?: Record<string, unknown>;
  followup: boolean;
  draftOnly: boolean;
  work: boolean;
  workItems?: string[];
  expectedTarget?: Window & { display: string };
  note?: DialogueNote;
};

const expression = (calc: DesktopCalculation) => calc.left + calc.operator + calc.right;
const stale = '正在核对的任务已变化，已停止。请先检查原目标和结果，不要重试写入。';
const numberFormat = new Intl.NumberFormat('zh-CN', { maximumSignificantDigits: 21 });
const group = /(?:小组|组|队|份|个人|人|家|桌|部门|户|班|方|批)/gu;
const summary = (d: Datum) => ({ label: d.label, value: d.value, unit: d.unit, source: '计算器显示区已核对',
  ...(d.expression && { expression: d.expression }), at: d.at });
// The continuation word may precede or follow the app name. Naming the
// calculator without a continuation starts a fresh task, even in the same window.
function nextDigit(input: string, target?: Window, previous?: Datum) {
  if (target?.bundleId !== 'com.apple.calculator' || !previous || previous.expression) return;
  const match = /^(?:请|帮我|麻烦)?(再|接着|继续|然后)?(?:在(?:这个|同一个|刚才的)?计算器(?:里|中)?,?)?(再|接着|继续|然后)?(?:点击|按下|点按|点一下|点|按)(?:数字|按钮|按键)?([0-9零〇一二两三四五六七八九])(?:键|按钮)?[。!.]?$/u.exec(input.replace(/\s+/gu, ''));
  if (!match) return;
  const [, before, after, digit] = match;
  if (!!before !== !!after) return digit;
}

const numberOnly = /^[零〇一二两三四五六七八九十百千\d]+(?:小组|组|队|份|个人|人|桌|部门|户|班|方|批)[。!?.]?$/u;

// Resolve only an unambiguous continuation. A quote, a hypothetical, a
// cancellation or a second action must never be shortened into a command.
function continuation(input: string, total: Datum) {
  if (/不(?!对[,。!…])|如果|假如|比如|示例|引用|转述|没说|没让|别|停止|取消|撤销|动手|照着|发给|发送|写入|追加|删除|打开|切换|点击|授权|[“”「」『』"'`\r\n]/u.test(input)) return;
  const compact = input.replace(/\s+/gu, '');
  const candidate = numberOnly.test(compact) ? '那' + compact : compact;
  const calc = desktopCalculation(candidate, total.value);
  if (calc?.split) return calc;
  // An omitted app is only meaningful for a new, bounded quantity × price
  // request in the same calculator. Do not route unrelated math to the Mac.
  if (calc?.operator === '×' && !calc.groups && /每|单价/u.test(compact) && /核个数|算总|算一下|算算|算一算|多少钱/u.test(compact) &&
      !/窗口|应用|计算器|使用|电脑|用|在|表格|软件|[a-z]/iu.test(compact)) return calc;
}

function unitOf(input: string) {
  const units = new Set((input.match(/美元|欧元|日元|港元|英镑|人民币|元|块钱|¥/gu) ?? [])
    .map(s => /人民币|块钱|¥/u.test(s) ? '元' : s));
  return units.size === 1 ? [...units][0] : '';
}

function datum(snapshot: Snapshot, value: number, now: number, taskId: string): Datum {
  const { request, input, calculation, state } = snapshot;
  const unit = calculation?.split ? state.total!.unit : snapshot.voicePlan ? snapshot.voicePlan.unit ?? '' : unitOf(input);
  const kind = snapshot.voicePlan ? snapshot.voicePlan.share ?? '份' : input.match(group)?.at(-1)?.replace(/^个人$/u, '人') ?? '份';
  const label = !calculation ? '显示值' : calculation.split ? '每' + kind + '分摊' : unit ? '总额' : '总数';
  return { request, at: now, value, label, unit, taskId,
    ...(calculation && { expression: expression(calculation) }),
    ...(calculation?.split && { divisor: calculation.right }) };
}

// A form may reference a verified share. Never invent a field, recipient,
// currency or memo. Preserve the owner's exact memo and no-submit clause.
function formInstruction(raw: string, portion?: Datum) {
  const form = desktopFields(raw);
  if (!form || !/(?:先|暂时)?(?:别|不|不要)提交[。!！]?$/u.test(raw)) return;
  const refs = form.fields.filter(field => /^(?:刚才的)?(?:每组|每队|每人|每份|本组)(?:的)?(?:分摊|分摊金额|金额|分摊额)$/u.test(field.text));
  if (refs.length !== 1 || !portion || portion.unit !== '元' ||
      !/^\d+(?:\.\d{1,2})?$/u.test(String(portion.value))) return;
  const ref = refs[0];
  const kind = ref.text.match(/每组|每队|每人|每份|本组/u)![0].replace('本组','每组');
  if (!portion.label.startsWith(kind) || !/(?:金额|预算|费用)\(元\)$/u.test(ref.label.normalize('NFKC')) ||
      raw.split(ref.text).length !== 2) return;
  const resolved = raw.replace(ref.text, String(portion.value));
  const check = desktopFields(resolved);
  if (!check || check.fields.find(field => field.label === ref.label)?.text !== String(portion.value)) return;
  return resolved;
}

type QuoteElement = {role?: unknown; label?: unknown; value?: unknown};
const quotePageCounter = /^(?:第\s*(\d{1,6})\s*页\s*[/,、，]\s*共\s*(\d{1,6})\s*页|Page\s+(\d{1,6})\s+of\s+(\d{1,6}))$/iu;
const quotePageNavigation = /^(?:上一页|下一页|前一页|后一页|上页|下页|previous page|next page)$/iu;
const quotePageControl = /^(?:AXButton|AXLink|button|link)$/iu;
const quotePageText = /^(?:AXStaticText|AXTextField|staticText|text|textField)$/iu;
const pageLabel = (value: unknown) => typeof value === 'string' ? value.normalize('NFKC').trim() : '';

function quotePagination(elements: readonly QuoteElement[]) {
  let navigation = false;
  const counters: (QuoteWindowPage | undefined)[] = [];
  for (const element of elements) {
    if (!element || typeof element.role !== 'string') continue;
    const labels = [pageLabel(element.label), pageLabel(element.value)];
    if (quotePageControl.test(element.role) && labels.some(text => quotePageNavigation.test(text))) navigation = true;
    if (!quotePageText.test(element.role)) continue;
    const matches = new Set(labels.flatMap(text => {
      const match = quotePageCounter.exec(text);
      return match ? [Number(match[1] ?? match[3]) + '/' + Number(match[2] ?? match[4])] : [];
    }));
    if (!matches.size) continue;
    const [current, total] = [...matches][0].split('/').map(Number);
    counters.push(matches.size === 1 && current >= 1 && current <= total ? {current, total} : undefined);
  }
  const page = counters.length === 1 ? counters[0] : undefined;
  // Conflicting counters block completion without suggesting any specific page.
  return {page, paginated: navigation || counters.length > 0 && page?.total !== 1};
}

function pendingQuotePages(page: QuoteWindowPage, unpriced: boolean) {
  const {current, total} = page;
  const range = (first: number, last: number) => first === last ? String(first) : first + '–' + last;
  const missing = [current > 1 ? range(1, current - 1) : '', current < total ? range(current + 1, total) : '']
    .filter(Boolean);
  if (!missing.length) return '完整报价待核对';
  return '第 ' + missing.join('、') + ' 页' + (unpriced ? ' · 本页金额待补' : '');
}

/** Personal only. A row is a record of independently checked results, never
 * consent. No microphone, image, AX tree, grant, message or profile is stored.
 * Resolution is read-only; a late result cannot overwrite a later turn. */
export class DesktopDialogue {
  private turns = new WeakMap<DesktopTurn, Snapshot>();
  private awaitingDispatch = new Map<string, symbol>();
  private quotes = new Map<string, {
    route: string; request: string; version: string; target?: string;
    at: number; items: string[]; complete: boolean; page?: QuoteWindowPage; unpriced: boolean;
  }>();

  constructor(private db: DatabaseSync, private now: () => number = Date.now) {
    db.exec(`CREATE TABLE IF NOT EXISTS pi_desktop_dialogue(
      owner TEXT PRIMARY KEY, route TEXT NOT NULL, version TEXT NOT NULL, data TEXT NOT NULL
    ) STRICT`);
  }

  private snapshot(owner: string, request: string, input: string, stamp?: string, voice = false): Snapshot {
    const route = stamp && owner && request ? createHash('sha256').update(stamp).digest('hex') : '';
    const row = route ? this.db.prepare('SELECT route, version, data FROM pi_desktop_dialogue WHERE owner=?').get(owner) : undefined;
    const state: State = row?.route === route ? JSON.parse(String(row.data)) : {};
    return { owner, request, input, route, state, version: row ? String(row.version) : null,
      observedQuote: !voice && /报价|价目|单价|费用明细/u.test(input) };
  }

  private save(snapshot: Snapshot, state: State) {
    const { route, owner, version } = snapshot;
    if (!route) return;
    const next = randomUUID();
    const data = JSON.stringify(state);
    const result = version === null
      ? this.db.prepare('INSERT OR IGNORE INTO pi_desktop_dialogue(owner, route, version, data) VALUES(?,?,?,?)')
        .run(owner, route, next, data)
      : this.db.prepare('UPDATE pi_desktop_dialogue SET route=?,version=?,data=? WHERE owner=? AND version=?')
        .run(route, next, data, owner, version);
    if (result.changes !== 1) throw Error(stale);
    snapshot.state = state;
    snapshot.version = next;
  }

  resolve(owner: string, request: string, authored: string, modelStamp?: string, intent?: VoiceDispatch): DesktopTurn {
    const turn: DesktopTurn = { text: authored, taskId: request, followup: false, draftOnly: false, work: false };
    if (!owner || !request || !modelStamp || !authored || authored.length > 8000) return turn;
    const voice = !!intent || voiceTurnId(request);
    if (voice && (!intent || intent.kind === 'query' || intent.route !== 'desktop')) return turn;
    const original = authored.replace(/^【语音转写】/u, '').trim();
    const input = voice ? original : original.normalize('NFKC');
    const snapshot = this.snapshot(owner, request, input, modelStamp, voice);
    this.turns.set(turn, snapshot);
    const { state: { total, portion, note, target } } = snapshot;
    const work = intent && intent.args?.operation === 'quoteWork' && Object.keys(intent.args).length === 1;
    if (intent && !work) {
      const previous = portion ?? total;
      const line = (d: Datum) => d.label + ' ' + numberFormat.format(d.value) + (d.unit ? ' ' + d.unit : '');
      const plan = voiceDesktopPlan(input, intent, {previous:previous?.value, total:total?.value, bundle:target?.bundleId,
        content:total && portion ? [line(total),line(portion)].join('\n') : undefined, note, portion});
      if (!plan) return turn;
      turn.voicePlan = snapshot.voicePlan = plan;
      snapshot.observedQuote = !!plan.quote;
      snapshot.calculation = plan.calculation;
      const context: Record<string, unknown> = {};
      if (plan.note) {
        turn.note = plan.note;
        turn.draftOnly = true;
        context.note = {...plan.note, how:plan.note.action === 'check' ? '只查找或核对原文。' : '在指定笔记末尾追加一次并核对。'};
      } else if (plan.reading) {
        context.perception = {app:plan.app, title:plan.title, region:plan.region ?? 'window', followup:plan.followup};
      } else {
        if (plan.followup && previous && target) {
          turn.followup = true;
          if (plan.calculation?.split || !plan.calculation) turn.taskId = previous.taskId;
          turn.expectedTarget = {...target, display:String(previous.value)};
          context.verified = [total,portion].filter((d): d is Datum => !!d).map(summary);
        }
        if (plan.calculation)
          context.calculator = {app:plan.app, goal:expression(plan.calculation), groups:plan.calculation.groups,
            expectedDisplay:plan.followup ? previous?.value : undefined};
        else context.operations = {app:plan.app, title:plan.title, steps:plan.steps, expectedDisplay:plan.followup ? previous?.value : undefined};
      }
      turn.context = context;
      return turn;
    }
    const draft = !voice && outgoingDraftTurn(input);
    turn.draftOnly = !!draft || !voice && /(?:先|暂时|这次)?(?:别|不|不要|无需)发(?:送|出|了)?|只(?:拟|写)(?:一条|个)?(?:稿|消息)/u.test(input);
    const context: Record<string, unknown> = {};
    if (turn.draftOnly) context.sending = '只拟稿或改原稿，消息未发送。勿通过电脑、后台任务或外发工具代发。';
    turn.work = voice ? !!work : quoteAssignment(input);
    if (turn.work) {
      const quote = this.quotes.get(owner);
      const start = voice ? -1 : input.search(/[\r\n;:]/u);
      if (start >= 0) {
        const items = quoteItems(input.slice(start + 1).split(/[\r\n;]+/u));
        if (items.length) turn.workItems = items;
      } else if (quote && quote.route === snapshot.route) {
        // The request can sit in the Personal queue. Recheck the original,
        // still-authorized observation at dispatch, not just at submission.
        Object.defineProperty(turn, 'workItems', { get: () => {
          const age = this.now() - quote.at;
          if (this.quotes.get(owner) === quote && age >= 0 && age < 600_000) return [...quote.items];
        } });
      }
      context.background = turn.workItems?.length
        ? '只将已核对的报价条目交付后台整理。不得附带截图、对话、窗口信息、操作权限或外发请求。完成后回到此处。'
        : '尚无可交付后台的报价条目。请本人提供需要整理的条目。';
    } else if (!/[\r\n]/u.test(input)) {
      const previous = portion ?? total;
      const form = formInstruction(authored.replace(/^【语音转写】/u, '').trim(), portion);
      if (form) {
        turn.text = form;
        context.form = { goal: form, check: '只填本人指定的字段并逐项核对，不提交。' };
      } else if (/(?:填(?:为|成|入)|填写(?:为|成)?|输入|设为)[\s:「“『"]*(?:刚才的)?(?:每组|每队|每人|每份|本组)(?:的)?(?:分摊|金额)|分摊金额和备注/u.test(input)) {
        turn.text = '';
        context.form = '请先核对目标应用、金额的单位和原始分摊结果、字段名与备注原文，缺少的内容请本人补充。本轮没有填写或提交。';
      }
      const click = nextDigit(input, target, previous);
      const calc = total && continuation(input, total);
      if (target && previous && (click || calc)) {
        const app = target.bundleId === 'com.apple.calculator' ? '计算器' : target.bundleId;
        turn.followup = true;
        if (click || calc?.split) turn.taskId = previous.taskId;
        turn.text = '在' + app + (click ? '点击数字' + click : '计算 ' + expression(calc!));
        turn.expectedTarget = { ...target, display: String(previous.value) };
        snapshot.calculation = calc;
        context.calculator = { goal: turn.text, expectedDisplay: previous.value,
          check: '须核对原窗口和当前显示数值。分摊时用原总额。结果按同窗回读，变化则停下核对。' };
      } else {
        snapshot.calculation = desktopCalculation(input);
      }
      const line = (d: Datum) => d.label + ' ' + numberFormat.format(d.value) + (d.unit ? ' ' + d.unit : '');
      const content = total && portion ? [line(total), line(portion)].join('\n') : undefined;
      const action = resolveNote(input, content, note, portion?.divisor);
      if (action) {
        turn.note = action;
        const title = action.title ? '《' + action.title + '》' : '当前文稿';
        turn.text = '在' + (action.app ?? '备忘录') + '中' +
          (action.action === 'append' ? '向' + title + '追加已核准结果' : '核对' + title + '已追加内容');
        const lookup = (!action.app || /^(?:备忘录|Notes)$/iu.test(action.app)) && (!action.folder || !action.account);
        context.note = { ...action, how: !action.title ? '标题传空字符串。只在唯一前台文稿明确绑定后展示标题，等本人核准。' :
          lookup ? '仅查找同名候选。请本人确认位置，尚未追加。' :
          action.action === 'check' ? '上次可能已写入，本轮只核对原笔记末尾，不重写。' :
            '只追加到已选笔记末尾。拒绝时留下可复制的文本。' };
      }
      if (previous && (turn.followup || action || form || /两个数|两项金额|总额|总数|每(?:组|队|人|份)|均分|平摊|分摊|刚才.{0,5}(?:金额|结果)/u.test(input))) {
        context.verified = [total, portion].filter((d): d is Datum => !!d).map(summary);
      }
    }
    if (Object.keys(context).length) turn.context = context;
    return turn;
  }

  /** Called by the Host after the requested action and same-window readback.
   * Model arguments, control labels and predicted arithmetic are not evidence. */
  verified(turn: DesktopTurn, reading: Reading) {
    const snapshot = this.turns.get(turn);
    if (!snapshot || turn.note || turn.work) return;
    const { value, subtotal, bundleId, pid, window, title } = reading;
    const { calculation, state } = snapshot;
    // One explicit key sequence can produce several verified displays in
    // the same turn. Pin the first readback and advance only by one digit.
    const prior = !calculation && state.total?.request === snapshot.request ? state.total.value : undefined;
    const previous = prior !== undefined ? state.target : turn.expectedTarget;
    if (!Number.isFinite(value) || !Number.isSafeInteger(pid) || pid < 1 || !bundleId || !window ||
        (calculation && (calculation.expected !== value || calculation.subtotal !== subtotal)) ||
        (previous && (previous.pid !== pid || previous.window !== window || previous.title !== title ||
          previous.bundleId !== bundleId))) throw Error('无法核实同一窗口的结果，请先核对显示值。');
    if (prior !== undefined) {
      if (prior === value) return;
      if (!Number.isSafeInteger(value) || value < 0 || Math.trunc(value / 10) !== prior)
        throw Error('同一窗口的连续按键读数与上一项不符，请核实。');
    }
    const next = datum(snapshot, subtotal ?? value, this.now(), turn.taskId);
    const portion = calculation?.groups && subtotal !== undefined
      ? { ...next, value, label: '每份分摊', expression: subtotal + '÷' + calculation.groups, divisor: calculation.groups }
      : calculation?.split ? next : undefined;
    this.save(snapshot, { target: { bundleId, pid, window, title },
      total: calculation?.split ? state.total : next, portion,
      ...(state.note?.state === 'unknown' && { note: state.note }) });
    if (calculation) this.turns.delete(turn);
  }

  beginNote(turn: DesktopTurn) {
    const snapshot = this.turns.get(turn);
    if (!snapshot || !turn.note) return;
    if (snapshot.state.note?.request === snapshot.request) throw Error(stale);
    this.save(snapshot, { ...snapshot.state, note: { request: snapshot.request, state: 'unknown', target: turn.note } });
  }

  noteResult(turn: DesktopTurn, result: unknown) {
    const snapshot = this.turns.get(turn);
    if (!snapshot || !turn.note) return;
    const note = readNoteProgress(snapshot.request, turn.note, result);
    this.save(snapshot, { ...snapshot.state, note });
    this.turns.delete(turn);
  }

  observe(turn: DesktopTurn, result: unknown) {
    this.stageObservation(turn, result)?.();
  }

  /** A visual receipt is not yet authorized for reuse. Manager calls the
   * publication closure only once its delivery ticket passes the final check. */
  stageObservation(turn: DesktopTurn, result: unknown): (() => void) | undefined {
    const snapshot = this.turns.get(turn);
    if (!snapshot) return;
    const { owner, route, request } = snapshot;
    this.forgetObservation(owner);
    if (!snapshot.observedQuote || !result || typeof result !== 'object' ||
        !('elements' in result) || !Array.isArray(result.elements)) return;
    const lines: unknown[] = [];
    for (const element of result.elements) {
      if (!element || !/^(?:AXStaticText|staticText|text)$/iu.test(element.role) ||
          element.canPress || element.canSet) continue;
      const { label, value } = element;
      const pair = typeof label === 'string' && /^[\p{L}\d _-]{1,36}$/u.test(label) &&
        typeof value === 'string' && /^(?:¥|￥|USD|CNY|RMB)?\s*\d[\d,.]*\s*(?:元|美元|欧元|港元|USD|CNY|RMB)?$/iu.test(value);
      lines.push(pair ? label + ' ' + value : value || label);
    }
    const items = quoteItems(lines);
    if (!items.length) return;
    const ticket = Symbol();
    const at = this.now();
    const hasTotal = items.some(item => /^(?:报价合计|合计|总计|总金额|总价|应付金额)\s*[:：]?\s*(?:[¥\d]|CNY|RMB|USD)/iu.test(item));
    const pagination = quotePagination(result.elements);
    const unpriced = lines.some(line => typeof line === 'string' &&
      /^(?:[\p{L}\p{N} _()-]{1,40}[:：]?\s*)?(?:另计|待定|未提供|未报价|未注明|待确认)[。.]?$/u.test(line.trim()));
    const info = result as {pid?: unknown; window?: unknown};
    const target = typeof info.pid === 'number' && Number.isSafeInteger(info.pid) && info.pid > 0 &&
      typeof info.window === 'string' && info.window
      ? createHash('sha256').update(JSON.stringify([info.pid, info.window])).digest('hex') : undefined;
    // AX reads only represent the current window. Do not turn visible rows
    // into a complete bill without a displayed total and no paging control.
    const complete = !!target && hasTotal && !pagination.paginated && !unpriced;
    const page = target ? pagination.page : undefined;
    this.awaitingDispatch.set(owner, ticket);
    return () => {
      if (this.awaitingDispatch.get(owner) !== ticket) return;
      this.awaitingDispatch.delete(owner);
      this.quotes.set(owner, { route, request, version: randomUUID(), target, at, items, complete, page, unpriced });
    };
  }

  /** The same scoped receipt used by 029. A changed route, expired
   * observation or withdrawn display permission makes it unavailable. */
  quoteWindow(owner: string, modelStamp: string): QuoteWindow | undefined {
    const quote = this.quotes.get(owner);
    if (!quote || !modelStamp || quote.route !== createHash('sha256').update(modelStamp).digest('hex')) return;
    const age = this.now() - quote.at;
    if (age >= 0 && age < 600_000) {
      const {request, target, page} = quote;
      const verifiedRows = quote.items.filter(item => /\d/u.test(item) &&
        !/^(?:报价合计|合计|总计|总金额|总价|应付金额)/u.test(item));
      return quote.complete
        ? { state: 'read', request, target, verifiedRows, page, version: quote.version, text: quote.items.join('\n') }
        : { state: 'paused', request, target, verifiedRows, page,
          pending: page ? pendingQuotePages(page, quote.unpriced) : '完整报价待核对' };
    }
  }

  forgetObservation(owner: string) {
    this.awaitingDispatch.delete(owner);
    this.quotes.delete(owner);
  }

  clear(owner: string) {
    this.forgetObservation(owner);
    this.turns = new WeakMap();
    this.db.prepare('DELETE FROM pi_desktop_dialogue WHERE owner=?').run(owner);
  }
}
