import { safeReadTargetPath, type Message, type View } from '../shared';
import { isAssistantOwnedSession } from './product-workspace-mode';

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
        if (!region && !comparison && (pair || area)) {
          if (area) regionLocation = entry;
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
  if (!region) comparison ??= comparisonOf(lines);
  return { locations, code, comparison, region, regionLocation };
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

export function workChecks(view: View) {
  const { session, messages } = view;
  if (session.kind !== 'chat' || isAssistantOwnedSession(session) || session.taskId || session.takeover ||
      session.projectDiagnosis || session.isChild || session.parentId || session.archived || session.detachedAssignment) return [];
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
  const detail = diagnostics(problem ? output : '', view.session.workspace, message);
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
    ...detail, problem, status, changed, newerRequest, user: user?.text.trim().slice(0, 300),
    truncated: message.truncated || payload?.truncated === true || output.length > logLimit || output.split('\n', 601).length > 600,
    exit: typeof message.exitCode === 'number' ? message.exitCode :
      typeof payload?.exitCode === 'number' ? payload.exitCode : undefined,
  };
}
