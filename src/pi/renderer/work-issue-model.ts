import { safeReadTargetPath, type Message, type View } from '../shared';
import type { WorkCheckResult } from '../work-check-contract';
import { ordinaryWorkDisplay, workProject } from './work-preview-model';

export type IssueLocation = { path: string; line?: number; test: boolean };
type Measurement = { value: number; unit: string; operator: string };
type Comparison = { expected: Measurement; actual: Measurement };
type Region = { width: number; height: number; x: number; y: number; w: number; h: number };
type RecordData = Record<string, unknown>;
const record = (v: unknown): v is RecordData => typeof v === 'object' && v !== null && !Array.isArray(v);
const positive = (n: unknown): n is number => typeof n === 'number' && n > 0 && n <= 100_000;
const logLimit = 48_000;

// A viewport and rectangle must be from the same diagnostic. Never combine coordinates
// from different lines, infer a device size, or fetch a screenshot referenced by a log.
function regionOf(row: RecordData): Region | undefined {
  const viewport = row.viewport, rect = row.boundingBox ?? row.rect;
  if (!record(viewport) || !record(rect)) return;
  const { width, height } = viewport;
  const { x, y, width: w, height: h } = rect;
  if (!positive(width) || !positive(height) || !positive(w) || !positive(h) ||
      typeof x !== 'number' || typeof y !== 'number' || !(x >= 0 && y >= 0 && x + w <= width && y + h <= height)) return;
  return { width, height, x, y, w, h };
}

function measure(raw: unknown): Measurement | undefined {
  if (typeof raw !== 'string' && typeof raw !== 'number') return;
  const match = /^(<=|>=|<|>|=|≤|≥)?\s*(-?\d{1,9}(?:\.\d{1,5})?)\s*(px|ms|s|%|rem|em)?$/.exec(String(raw).trim());
  if (match) return { value: Number(match[2]), unit: match[3] ?? '', operator: match[1] ?? '' };
}
function compare(left: unknown, right: unknown): Comparison | undefined {
  const expected = measure(left), actual = measure(right);
  if (expected && actual && !actual.operator && expected.unit === actual.unit) return { expected, actual };
}

// Only recognize a pair on the same or consecutive lines. Text supplied by a command is
// untrusted and must never become an instruction, a link to an arbitrary file or raw HTML.
function comparisonOf(lines: string[]) {
  for (let i = 0; i < lines.length; i++) {
    const pair = /^(?:expected|期望|预期)\s*[:：]\s*(.+)$/i.exec(lines[i]);
    const next = /^(?:received|actual|实际|实测)\s*[:：]\s*(.+)$/i.exec(lines[i + 1] ?? '');
    if (pair && next) {
      const values = compare(pair[1], next[1]);
      if (values) return values;
    }
    const inline = /^expected(?: [a-z_]+){0,6}\s*:?\s*([^,]{1,30}),\s*(?:received|actual)\s*:?\s*(.{1,30})$/i.exec(lines[i]);
    if (inline) {
      const values = compare(inline[1], inline[2]);
      if (values) return values;
    }
  }
}

function localPath(raw: string, workspace: string, message: Message) {
  if (raw.startsWith('file://') && !raw.startsWith('file:///')) return;
  const absolute = raw.replace(/^file:\/\//, '');
  const root = workspace.replace(/\/+$/, '');
  let value: string;
  if (absolute.startsWith('/')) {
    if (!root || !absolute.startsWith(root + '/')) return;
    value = absolute.slice(root.length + 1);
  } else {
    if (message.tool === 'run_shell' && /\b(?:cd|pushd|popd)\b/.test(message.command ?? '')) return;
    const cwd = message.tool === 'run_shell' ? message.cwd : undefined;
    value = (cwd && cwd !== '.' ? cwd.replace(/^\.\//, '').replace(/\/$/, '') + '/' : '') + raw.replace(/^\.\//, '');
  }
  if (value.length > 300 || !safeReadTargetPath(value) || !/^[\p{L}\p{N}_@-][\p{L}\p{N}_.@-]*(?:\/[\p{L}\p{N}_@-][\p{L}\p{N}_.@-]*)*$/u.test(value) ||
      /(?:^|\/)(?:node_modules|credentials?|secrets?|private)(?:\/|\.|$)/i.test(value) ||
      !/\.(?:[cm]?[jt]sx?|vue|svelte|astro|html?|css|s[ac]ss|less|py|rb|rs|go|c|cc|cpp|h|hpp|kt|java|swift|php|json)$/i.test(value)) return;
  return value;
}

function diagnostics(output: string, workspace: string, message: Message) {
  const locations: IssueLocation[] = [];
  let regionLocation: IssueLocation | undefined;
  let measurementViewport: string | undefined;
  let ambiguous = false;
  let assertion: string | undefined;
  let region: Region | undefined, comparison: Comparison | undefined, code: string | undefined;
  function add(raw: unknown, number?: unknown) {
    if (typeof raw !== 'string' || locations.length >= 6) return;
    const path = localPath(raw, workspace, message);
    if (!path) return;
    const line = typeof number === 'string' && /^\d{1,6}$/.test(number) ? Number(number) : number;
    if (line !== undefined && (typeof line !== 'number' || !Number.isInteger(line) || line < 1 || line > 999999)) return;
    const match = locations.find(entry => entry.path === path && entry.line === line);
    if (match) return match;
    const test = /(?:^|\/)(?:__tests__|tests?|specs?)\/|(?:^|[.\/_-])(?:spec|test)[.\-_]/i.test(path);
    const entry = { path, line, test };
    locations.push(entry);
    return entry;
  }

  const lines = output.slice(0, logLimit).split(/\r?\n/, 600).map(line =>
    line.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '').trim(),
  );
  for (const line of lines) {
    if (line.length > 2048) continue;
    if (line.startsWith('{')) {
      const object = parseRecord(line);
      if (object) {
        const area = regionOf(object);
        const pair = compare(object.expected, object.actual ?? object.received);
        const entry = add(object.file, object.line);
        if (pair && (comparison || !entry)) ambiguous = true;
        if (pair) {
          const metric = [object.assertion, object.metric, object.selector, object.test];
          if (metric.some(v => v !== undefined)) assertion = JSON.stringify(metric);
        }
        if (!region && !comparison && (pair || area)) {
          if (area) regionLocation = entry;
          const viewport = object.viewport;
          if (pair && entry && record(viewport) && positive(viewport.width) && positive(viewport.height))
            measurementViewport = viewport.width + 'x' + viewport.height;
          region = area;
          comparison = pair;
        }
      }
      continue;
    }
    const match = /^(?:(?:FAIL|file:|at|-->|❯|×|✖|❌|Error:)\s+)?(?:[\w.$<>]+ \()?([^\s"'()]+?)[:(](\d{1,6})(?:[:,]\d{1,6})?(?=[\s):,]|$)/.exec(line);
    const python = /^File "([^"]+)", line (\d{1,6})\b/.exec(line);
    if (match || python) {
      add((match ?? python)?.[1], (match ?? python)?.[2]);
      code ??= /\b(?:TS\d{4,5}|E\d{4})\b/.exec(line)?.[0];
    }
  }
  if (message.file && !locations.length && output) add(message.file);
  const printed = comparisonOf(lines);
  if (!region) comparison ??= printed;
  const pairs = lines.filter(s => /^(?:expected\b|期望|预期)/i.test(s));
  if (pairs.length > 1) ambiguous = true;
  const metric = /^expected ([a-z_ ]+?)\s*:?\s*[<>=]?\d/i.exec(pairs[0] ?? '');
  if (metric) assertion = JSON.stringify([assertion, metric[1]]);
  if (comparison && printed && JSON.stringify(comparison) !== JSON.stringify(printed)) ambiguous = true;
  return { locations, code, comparison, region, regionLocation, ambiguous, assertion, measurementViewport };
}
function parseRecord(text: string): RecordData | undefined {
  try {
    const parsed: unknown = JSON.parse(text);
    if (record(parsed)) return parsed;
  } catch { /* Plain tool output is also supported. */ }
}

type Status = 'pending' | 'running' | 'failed' | 'timeout' | 'cancelled' | 'unknown' | 'passed' | 'exited' | 'notStarted';
function statusOf(message: Message, payload: RecordData | undefined, waiting: boolean): Status {
  if (message.running) return waiting ? 'pending' : 'running';
  const result = payload?.testStatus ?? payload?.status;
  const outcome = message.outcome;
  const termination = message.termination ?? payload?.termination;
  if (outcome === 'conflict') return 'unknown';
  if (outcome === 'rejected' || result === 'not_started' || result === 'rejected') return 'notStarted';
  if (outcome === 'cancelled' || outcome === 'superseded' || result === 'cancelled' || termination === 'abort') return 'cancelled';
  if (termination === 'timeout' || result === 'timed_out') return 'timeout';
  if (result === 'unknown' || termination || (outcome && !['ok', 'error', 'failed'].includes(outcome))) return 'unknown';
  const exit = message.exitCode !== undefined ? message.exitCode : payload?.exitCode;
  if (message.error || outcome === 'error' || outcome === 'failed' || result === 'failed' ||
      (typeof exit === 'number' && exit > 0)) return 'failed';
  if (outcome !== 'ok' || exit !== 0 || payload?.signal || message.error !== false) return 'unknown';
  if (message.tool === 'run_tests') return result === 'passed' && payload?.exitCode === 0 ? 'passed' : 'unknown';
  return message.exitCode === 0 && (payload?.exitCode === undefined || payload.exitCode === 0) ? 'exited' : 'unknown';
}

export function workChecks(view: View, includeFork = false) {
  const { session, messages } = view;
  if (!(includeFork ? ordinaryWorkDisplay(session) : workProject(session))) return [];
  const recent: Message[] = [];
  for (let i = messages.length - 1; i >= 0 && recent.length < 20; i--) {
    const msg = messages[i];
    if (msg.priorWorkspace || msg.role !== 'tool' || !['run_shell','run_tests'].includes(msg.tool ?? '')) continue;
    recent.push(msg);
  }
  return recent;
}

export function checkEvidence(view: View, message: Message) {
  const text = message.text.trim();
  const envelope = text.startsWith('{') && text.length <= 200_000 ? parseRecord(text) : undefined;
  // Keep stdout separate from the envelope. Embedded command text is never a diagnostic.
  const payload = envelope && ('output' in envelope || 'stderr' in envelope || 'stdout' in envelope) ? envelope : undefined;
  const stdout = [payload?.output, payload?.stderr, payload?.stdout].filter((part): part is string => typeof part === 'string');
  const output = payload ? stdout.join('\n') : text;
  const status = statusOf(message, payload ?? envelope, !!message.callId && view.pending.some(p => p.callId === message.callId));
  const problem = status === 'failed' || status === 'timeout';
  const detail = diagnostics(problem || status === 'passed' ? output : '', view.session.workspace, message);
  const index = view.messages.indexOf(message);
  let user: Message | undefined;
  for (let i = index - 1; i >= 0; i--) {
    const prev = view.messages[i];
    if (prev.priorWorkspace || prev.backgroundStart !== undefined) break;
    if (prev.role !== 'user') continue;
    if (!prev.taskOrigin && !prev.personalTurn) user = prev;
    break;
  }
  let changed = false, newerRequest = false;
  for (let i = index + 1; i < view.messages.length; i++) {
    const next = view.messages[i];
    if (next.priorWorkspace) continue;
    if (next.role === 'user') newerRequest = true;
    if (next.role === 'tool' && (next.applied || next.tool === 'run_shell' || next.tool === 'run_tests')) changed = true;
  }
  return {
    ...detail, output, problem, status, changed, newerRequest, user: user?.text.trim().slice(0, 300),
    truncated: message.truncated || payload?.truncated === true || output.length > logLimit || output.split('\n', 601).length > 600,
    exit: typeof message.exitCode === 'number' ? message.exitCode :
      typeof payload?.exitCode === 'number' ? payload.exitCode : undefined,
  };
}

export type CheckResult = ReturnType<typeof checkEvidence>;

export function workCheckCaption(status: Status, version: WorkCheckResult | undefined, historical = false) {
  if (status === 'running' || status === 'pending') return { text: status === 'running' ? '测试中' : '等待审批', state: status };
  const past = status === 'passed' ? '当时通过' : status === 'failed' ? '当时未通过' : '';
  if (historical || !version) {
    const recorded = status === 'passed' ? '当时项目测试通过' :
      status === 'failed' ? '当时项目测试未通过' : status === 'timeout' ? '当时测试超时' : '检查记录';
    return { text: recorded, state: 'historic' };
  }
  if (version?.status === 'current') return { text: '本版通过', state: 'passed' };
  if (version?.status === 'failed') return { text: '本版未通过', state: 'failed' };
  const current = version.status === 'stale' ? '文件已变更' : '本版无法确认';
  return {
    text: [past, current].filter(Boolean).join(' · ') || '检查记录',
    state: version.status,
  };
}

export function workCheckScope(result: WorkCheckResult | undefined) {
  if (result?.status !== 'current' && result?.status !== 'failed') return;
  const reading = result.measurement;
  if (!reading) return '项目测试';
  const { width, height, actual, expected } = reading;
  const operator = { '>=': '≥', '<=': '≤', '<': '<', '>': '>', '=': '' }[expected.operator];
  return `${width} × ${height} px · 实测 ${actual.value} ${actual.unit} / 目标 ${operator}${expected.value} ${expected.unit}`;
}

/** Match a specific test in the pending-effects ledger, never the nearest timestamp. */
export function pendingCheck(view: View, operation: NonNullable<View['unresolved']>[number]) {
  if (operation.target !== 'run_tests' || !operation.id) return;
  const matches = workChecks(view, true).filter(m => m.tool === 'run_tests' && m.testOperationId === operation.id);
  if (matches.length === 1 && checkEvidence(view, matches[0]).status === 'failed') return matches[0];
}

// A compact PASS line may provide one actual measurement without repeating the target.
// Accept only a single, unit-bearing value tied to a validated file and line.
function passReport(output: string, workspace: string, message: Message) {
  const matches = output.split(/\r?\n/, 601).map(s => s.trim()).filter(s => /^PASS\s/.test(s));
  if (matches.length !== 1 || matches[0].length > 1024) return;
  const match = /^PASS\s+([^\s:]+):(\d{1,6})\s+(?:[\p{L}_ -]+\s+)?(-?\d+(?:\.\d+)?\s*(?:px|ms|s|%|rem|em))$/u.exec(matches[0]);
  if (!match) return;
  const path = localPath(match[1], workspace, message);
  const line = Number(match[2]);
  const actual = measure(match[3]);
  if (path && line && actual) return { path, line, actual };
}

/** Match only one unambiguous target and test definition. Never import the old
 * target into a new receipt, or infer an actual value from a successful exit. */
function reading(view: View, row: Message) {
  if (row.tool !== 'run_tests' || row.priorWorkspace || !row.testManifestHash) return;
  const evidence = checkEvidence(view, row);
  if (evidence.truncated || !['passed', 'failed'].includes(evidence.status)) return;
  const { output, comparison, locations, assertion, measurementViewport: viewport } = evidence;
  const single = locations.length === 1 ? locations[0] : undefined;
  const reports = output.split(/\r?\n/).filter(s => /^(?:PASS|FAIL)\s/.test(s.trim()));
  if (reports.length > 1 || (reports.length && reports[0].trim().startsWith('PASS') !== (evidence.status === 'passed'))) return;
  if (comparison && single?.line) {
    if (!comparison.actual.unit || evidence.ambiguous) return;
    return { path: single.path, line: single.line, ...comparison, status: evidence.status, assertion, viewport, row };
  }
  if (evidence.status !== 'passed' || comparison || locations.length || evidence.ambiguous) return;
  const report = passReport(output, view.session.workspace, row);
  if (report) return { ...report, expected: undefined, status: evidence.status, assertion, viewport, row };
}

export function retest(view: View, previous: Message, current: Message) {
  if (!previous.testManifestHash || previous.testManifestHash !== current.testManifestHash) return;
  const index = view.messages.indexOf(previous), next = view.messages.indexOf(current);
  if (index < 0 || next <= index || previous.at > current.at) return;
  const between = view.messages.slice(index + 1, next);
  if (between.some(m => m.priorWorkspace || ['run_shell', 'run_tests', 'start_job'].includes(m.tool ?? ''))) return;
  const before = reading(view, previous), after = reading(view, current);
  if (!before || !after || before.path !== after.path || before.line !== after.line ||
      before.actual.unit !== after.actual.unit || !before.expected) return;
  if (before.assertion !== after.assertion ||
      (before.viewport && after.viewport && before.viewport !== after.viewport) ||
      between.some(m => m.applied && m.file !== before.path)) return;
  if (after.expected) {
    if (before.expected.operator !== after.expected.operator || before.expected.value !== after.expected.value) return;
  } else {
    // A short passing line does not repeat the assertion. Require the same
    // measured value transition in the associated, complete edit receipt.
    if (after.actual.value !== before.expected.value || !['', '=', '>=', '<=', '≥', '≤'].includes(before.expected.operator)) return;
    const edits = between.filter(m => m.role === 'tool' && m.applied);
    const edit = edits[0];
    if (edits.length !== 1 || !edit || edit.tool !== 'edit' || edit.truncated || edit.error || edit.running ||
        (edit.outcome && edit.outcome !== 'ok') || !edit.beforeHash || !edit.afterHash || edit.afterHash !== edit.hash) return;
    const number = (text: string | undefined, value: Measurement) => {
      const line = text?.split(/\r?\n/, before.line)[before.line - 1];
      const values = line?.match(/-?\d+(?:\.\d+)?\s*(?:px|ms|s|%|rem|em)(?![a-z])/gi);
      const reading = values?.length === 1 && measure(values[0]);
      return !!reading && reading.value === value.value && reading.unit === value.unit;
    };
    if (!number(edit.before, before.actual) || !number(edit.after, after.actual)) return;
  }
  return { before, after, expected: before.expected };
}

/** Locate the recorded version, never silently substitute today's file. */
export function checkedSnapshot(view: View, row: Message) {
  const evidence = checkEvidence(view, row);
  if (!workChecks(view, true).includes(row) || evidence.truncated || evidence.ambiguous ||
      !['passed', 'failed'].includes(evidence.status)) return;
  const point = evidence.locations.length === 1 ? evidence.locations[0] :
    evidence.locations.length === 0 && evidence.status === 'passed'
      ? passReport(evidence.output, view.session.workspace, row) : undefined;
  if (!point?.line) return;
  for (let i = view.messages.indexOf(row) - 1; i >= 0; i--) {
    const m = view.messages[i];
    if (m.priorWorkspace || m.tool === 'run_shell' || m.tool === 'run_tests' || m.tool === 'start_job') return;
    if (m.role !== 'tool' || m.file !== point.path || !m.applied) continue;
    if (!['edit', 'write'].includes(m.tool ?? '') || m.running || m.error || (m.outcome && m.outcome !== 'ok') ||
        !m.afterHash || m.afterHash !== m.hash || m.truncated || typeof m.after !== 'string' ||
        m.after.length >= 180_000 || !m.after) return;
    const lines = m.after.split('\n', 2001);
    if (lines.length > 2000 || point.line > lines.length || (point.line === lines.length && !lines.at(-1))) return;
    return { path: point.path, line: point.line, messageId: m.id };
  }
}

// Only report a test that followed the last edit in that turn and preceded
// the next request. The UI labels older receipts as historical.
export function checkAfterEdit(view: View, last: Message) {
  if (!ordinaryWorkDisplay(view.session)) return;
  const index = view.messages.indexOf(last);
  if (index < 0) return;
  let run: Message | undefined;
  for (let i = index + 1; i < view.messages.length; i++) {
    const m = view.messages[i];
    if (m.priorWorkspace || m.role === 'user' || m.backgroundStart !== undefined) break;
    if (m.role !== 'tool') continue;
    if (m.tool === 'run_tests') run = m;
    else if (m.tool === 'run_shell' || m.applied) run = undefined;
  }
  return run;
}

/** Missing viewport data can support a numeric retest but cannot prove a
 * same-width fix. Require both reported viewports and one intervening edit. */
export function measuredRepair(view: View, before: Message, after: Message) {
  const pair = retest(view, before, after);
  if (!pair || pair.before.status !== 'failed' || !pair.before.viewport ||
      pair.before.viewport !== pair.after.viewport) return;
  const edits = view.messages.slice(view.messages.indexOf(before) + 1, view.messages.indexOf(after));
  if (!edits.some(m => m.role === 'tool' && m.applied && m.file === pair.before.path &&
      !m.error && !m.running && !m.priorWorkspace && m.outcome === 'ok' &&
      m.afterHash && m.hash === m.afterHash)) return;
  return { ...pair, viewport: pair.before.viewport };
}

export function repairAdvice(evidence: CheckResult) {
  if (evidence.status !== 'failed' || evidence.truncated || evidence.ambiguous) return;
  const { comparison, region } = evidence;
  if (comparison && region && comparison.actual.unit === 'px' &&
      ['=', '', '>', '>=', '≥'].includes(comparison.expected.operator) &&
      comparison.actual.value < comparison.expected.value &&
      Math.abs(region.height - region.y - region.h - comparison.actual.value) < 0.001) {
    return '若检查的是底部留白，建议先增加标记区域下方的间距，再按原窗宽复验。';
  }
  if (region) return '建议先检查标记区域与相邻内容的布局，再按原窗宽复验。';
  if (evidence.locations.length === 1) return '建议先检查标记位置附近的实现与测试条件，再运行相同测试。';
}
