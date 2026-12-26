import { createHash } from 'node:crypto';
import type { SQLOutputValue } from 'node:sqlite';
import type { ToolCall } from '@earendil-works/pi-ai';
import type { StoredSession } from './catalog';
import { ChildReceipts } from './child-receipts';
import { displayMessage, readTranscript } from './engine-history';
import type { PiHost } from './host';
import { fullToolMode } from './mode-types';
import { readCoverage } from './read-evidence';
import { safeReadTargetPath } from './shared';
import {
  afterDisconnect, originalInput, plainText, readSteps, reportEvent, toolCalls, waitSeal,
  type Branch, type Transcript,
} from './wait-branch';

export type WaitHistoryInput = {
  owner: string;
  turn: string;
  callId: string;
  policy: 'single' | 'any' | 'all';
  targets: readonly { child: string; request: string }[];
  collect: boolean;
  timeoutMs: number;
  anchor?: string;
  userEntry?: string;
  seal?: string;
  delivery?: string;
};
type Row = Record<string, SQLOutputValue>;
type Result = { entry: string; userEntry: string; seal: string; state: 'open' | 'received' };

function transcript(host: PiHost, s: StoredSession) {
  if (!s.file || !s.piSessionId || s.archived || s.kind !== 'chat' || s.taskId) return;
  return readTranscript(s.file, host.catalog.dir(s.id), s.transcriptCwd ?? s.workspace, s.piSessionId);
}

function handoff(host: PiHost, s: StoredSession, id: string, internal = false) {
  const { catalog } = host;
  const rows = catalog.db.prepare(`
    SELECT h.*, a.request_id AS internal, a.entry_id AS event
    FROM pi_input_handoffs h JOIN commands c ON c.sid=h.sid AND c.id=h.request_id
    LEFT JOIN assistant_events a ON a.sid=c.sid AND a.request_id=c.id
    WHERE c.sid=? AND c.id=? AND c.state='consumed' AND c.payload IS NULL`).all(s.id, id);
  const row = rows[0];
  if (rows.length !== 1 || row.action !== 'send' || row.revision !== 1 || row.phase !== 'received' ||
    row.cancelled_at !== null || !row.entry_id || !catalog.inputBranchMatches(s, id) ||
    (internal ? row.internal !== id || row.event !== row.entry_id : row.internal !== null)) return;
  return row;
}

function user(host: PiHost, s: StoredSession, t: Transcript, request: string) {
  const h = handoff(host, s, request);
  if (typeof h?.entry_id !== 'string' || s.priorEntryIds?.includes(h.entry_id)) return;
  const u = originalInput(t, s.id, h.entry_id);
  if (u?.stamp.requestId !== request || u.stamp.operationId !== h.operation_id) return;
  return { ...u, entry: h.entry_id };
}

function matchesCall(call: ToolCall, x: WaitHistoryInput) {
  const args = call.arguments;
  if (!Number.isSafeInteger(x.timeoutMs) || x.timeoutMs < 1 || x.timeoutMs > 120000 ||
    !x.targets.length || x.targets.length > 64 || call.id !== x.callId ||
    (args.timeoutMs !== undefined && typeof args.timeoutMs !== 'number')) return false;
  if (x.policy === 'single') {
    const [target] = x.targets;
    return call.name === 'wait_agent' && x.collect === true && x.targets.length === 1 &&
      Object.keys(args).every(key => ['id', 'requestId', 'timeoutMs', 'readOnly'].includes(key)) &&
      (args.readOnly === undefined || args.readOnly === false) &&
      (args.timeoutMs ?? 30000) === x.timeoutMs && args.id === target.child &&
      (args.requestId === undefined || args.requestId === target.request);
  }
  const field = x.policy === 'any' ? 'waitForAny' : 'waitForAll';
  const children = args[field];
  return (x.policy === 'any' || x.policy === 'all') && call.name === 'list_agents' &&
    Object.keys(args).every(key => [field, 'collectReady', 'timeoutMs'].includes(key)) &&
    (args.collectReady === undefined || typeof args.collectReady === 'boolean') &&
    (args.collectReady === true) === x.collect &&
    (args.timeoutMs ?? (x.policy === 'any' ? 30000 : 120000)) === x.timeoutMs &&
    Array.isArray(children) && children.length === x.targets.length &&
    new Set(children).size === children.length && children.every((id, i) => id === x.targets[i].child);
}

// A frozen reply qualifies only if the same restricted child really received
// its prompt and read every declared file before that exact final answer.
function finished(host: PiHost, child: StoredSession, r: Row, prompt: string, receipts: ChildReceipts) {
  const t = transcript(host, child);
  if (!t || !child.readFiles || child.status !== 'idle' || child.error || !r.source || !r.result_hash) return;
  const u = user(host, child, t, String(r.request));
  const last = t.branch.at(-1);
  if (!u || u.text !== prompt || last?.id !== r.entry || last?.type !== 'message' ||
    last.message.role !== 'assistant' || last.message.stopReason !== 'stop' ||
    last.message.content.some(p => p.type !== 'text' && p.type !== 'thinking') ||
    'forestChildReport' in last.message || child.priorEntryIds?.includes(last.id)) return;
  const steps = t.branch.slice(u.i + 1, -1);
  if (!readSteps(steps, undefined, child.readFiles)) return;
  const messages = t.branch.slice(u.i).flatMap(e => e.type === 'message' ? displayMessage(e) ?? [] : []);
  const coverage = readCoverage(messages, last.id, child.readFiles);
  const answer = messages.at(-1);
  return !!coverage && !coverage.unconfirmed.length && answer?.role === 'assistant' &&
    answer.entryId === last.id && !!answer.finalAnswer && !!answer.text.trim() &&
    receipts.matches(String(r.request), 'idle', last.id, answer.text);
}

// On startup, a still-running sibling is marked interrupted by the host.
// It has no result and may never be delivered. Only the exact ANY wait with
// a *different*, already accepted child may pass this branch check.
function disconnectedPeer(host: PiHost, x: WaitHistoryInput, s: StoredSession, r: Row, prompt: string) {
  if (x.policy !== 'any' || !x.delivery || !x.anchor || s.status !== 'interrupted' ||
      r.delegated !== 'interrupted' || r.status !== null || r.phase !== 'running' ||
      r.entry !== null || r.source !== null || r.result_hash !== null || r.delivery !== null ||
      host.pending(s.id).length || host.catalog.queue(s.id).length || host.catalog.unresolved(s.id).length)
    return false;
  const current = host.catalog.db.prepare(`SELECT 1 FROM pi_waits w
    JOIN pi_wait_targets p ON p.wait_id=w.id AND p.child=? AND p.request=?
    JOIN pi_wait_signals f ON f.wait_id=w.id AND f.status='idle' AND f.child<>p.child
    JOIN pi_wait_targets win ON win.wait_id=w.id AND win.child=f.child AND win.request=f.request
    JOIN pi_child_receipts result ON result.owner=w.owner AND result.turn=w.turn AND result.child=f.child
      AND result.request=f.request AND result.status='idle' AND result.invalidated=0
    WHERE w.owner=? AND w.turn=? AND w.call_id=? AND w.delivery=? AND w.policy='any'
      AND w.state='ready' AND w.authorized=1 AND w.collect=1 AND w.target_count=?
      AND w.admission IN ('offered','claimed','sent','received')`)
    .get(s.id, r.request, x.owner, x.turn, x.callId, x.delivery, x.targets.length);
  if (!current) return false;
  const t = transcript(host, s);
  return !!t && user(host, s, t, String(r.request))?.text === prompt;
}

function children(host: PiHost, s: StoredSession, x: WaitHistoryInput, steps: Branch) {
  const spawned = new Map<string, { prompt: string; files: string[] }>();
  const ids = readSteps(steps, (call, body) => {
    const { id } = JSON.parse(body);
    const { prompt, readFiles } = call.arguments;
    if (typeof id !== 'string' || !id || spawned.has(id) || typeof prompt !== 'string' ||
      !prompt.trim() || !Array.isArray(readFiles) || !readFiles.length || readFiles.length > 12 ||
      !readFiles.every(path => safeReadTargetPath(path))) return false;
    spawned.set(id, { prompt: prompt.trim(), files: [...new Set<string>(readFiles)] });
    return true;
  });
  if (!ids || ids.has(x.callId) || spawned.size !== x.targets.length) return;
  const receipts = new ChildReceipts(host);
  const rows: Row[] = [];
  for (const target of x.targets) {
    const spec = spawned.get(target.child);
    const child = host.catalog.sessions.get(target.child);
    if (!spec || !child || child.parentId !== s.id || child.workspace !== s.workspace ||
      JSON.stringify(child.readFiles) !== JSON.stringify(spec.files)) return;
    const row = host.catalog.db.prepare(`
      SELECT r.*,d.status AS delegated FROM pi_child_receipts r
      JOIN pi_agent_checkpoints p ON p.owner=r.owner AND p.child=r.child AND p.request=r.request
      JOIN pi_delegations d ON d.owner=r.owner AND d.child=r.child
      JOIN commands c ON c.sid=r.child AND c.id=r.request
      WHERE r.owner=? AND r.turn=? AND r.child=? AND r.request=? AND r.invalidated=0
        AND d.entry IS r.entry`).get(s.id, x.turn, child.id, target.request);
    if (!row?.origin || !receipts.readable(s, child, target.request)) return;
    if (host.catalog.db.prepare('SELECT 1 FROM commands WHERE sid=? AND id<>? LIMIT 1')
      .get(child.id, target.request) || host.catalog.internal(target.request, child.id)) return;
    if (row.status !== row.delegated && !disconnectedPeer(host, x, child, row, spec.prompt)) return;
    if (row.status !== null && (row.status !== 'idle' || !finished(host, child, row, spec.prompt, receipts))) return;
    rows.push(row);
  }
  return rows;
}

function nativeReceipt(entry: Branch[number], call: ToolCall, rows: Row[]) {
  if (entry.type !== 'message' || entry.message.role !== 'toolResult') return false;
  const m = entry.message;
  if (m.toolName !== call.name || m.toolCallId !== call.id || m.isError !== false) return false;
  const value = JSON.parse(plainText(m.content) ?? '');
  const single = call.name === 'wait_agent';
  const items = single ? [value] : value.receipts;
  if (!Array.isArray(items) || items.length !== rows.length) return false;
  return rows.every(row => {
    const matches = items.filter(item => item.id === row.child && item.requestId === row.request &&
      item.active === false && !item.pending && !item.readOnly && item.deliveryId === row.delivery &&
      item.status === row.status && item.entryId === row.entry &&
      (single || (Array.isArray(value.readyIds) && value.readyIds.includes(item.id))));
    if (matches.length !== 1 || row.channel !== call.name || row.call_id !== call.id) return false;
    const [v] = matches;
    return row.delivery_hash === createHash('sha256').update(JSON.stringify([
      v.id, v.status, v.entryId, v.summary, v.error, !!v.truncated,
    ])).digest('hex');
  });
}

function receiptState(host: PiHost, s: StoredSession, x: WaitHistoryInput, t: Transcript, index: number,
  call: ToolCall, rows: Row[]): Result['state'] | undefined {
  const tail = t.branch.slice(index + 1);
  const rest = afterDisconnect(tail, call, t.branch[index]);
  const deliveries = rows.filter(r => r.delivery);
  const delivery = x.delivery ?? deliveries[0]?.delivery;
  const anchor = t.branch[index].id;
  const afterAbort = rest.length < tail.length ? tail[1].id : undefined;
  if (deliveries.some(r => r.delivery !== delivery || r.parent_pi !== s.piSessionId ||
    r.destination !== r.origin || !r.anchor ||
    (r.channel === 'report' ? r.anchor !== anchor && r.anchor !== afterAbort :
      r.anchor !== anchor || r.channel !== call.name || r.call_id !== call.id))) return;
  const confirmed = rows.filter(r => r.parent_entry);
  if (!confirmed.length) {
    if (rest.length || (delivery && t.entries.some(e => e.type === 'custom_message' &&
      e.customType === 'forest_child_report' && e.details === delivery))) return;
    return 'open';
  }
  if (typeof delivery !== 'string' || confirmed.length !== deliveries.length ||
    (x.policy !== 'any' && confirmed.length !== rows.length)) return;
  let after: Branch;
  let parent: string;
  if (confirmed[0].channel === 'report') {
    const event = reportEvent(t, rest, delivery);
    if (!event || handoff(host, s, delivery, true)?.entry_id !== event.id ||
      confirmed.some(r => r.channel !== 'report')) return;
    parent = event.id;
    after = event.after;
  } else {
    if (!tail.length || !nativeReceipt(tail[0], call, confirmed)) return;
    parent = tail[0].id;
    after = tail.slice(1);
  }
  if (confirmed.some(r => r.parent_entry !== parent)) return;
  const last = after[0];
  if (last && (last.type !== 'message' || last.message.role !== 'assistant' ||
    !['stop', 'aborted', 'error', 'length'].includes(last.message.stopReason) ||
    last.message.content.some(c => c.type === 'toolCall'))) return;
  // Pi's ordinary delivery review meters its own request after a final
  // assistant reply. This suffix can prove no additional delivery or grant.
  if (after.length > 1) {
    if (confirmed[0].channel === 'report' || last.type !== 'message' || last.message.role !== 'assistant' ||
      last.message.stopReason !== 'stop') return;
    const reply = last.message;
    if (after.slice(1).some(e => e.type !== 'usage' || e.kind !== 'delivery-review' ||
      e.model !== reply.model || e.provider !== reply.provider ||
      !Number.isSafeInteger(e.usage?.totalTokens) || e.usage.totalTokens < 0)) return;
  }
  return 'received';
}

// Pure evidence lookup. Permission, expiry, ownership of queued follow-ups and
// exclusive delivery are separate host checks, never inferred from this result.
export function waitHistory(host: PiHost, x: WaitHistoryInput): Result | undefined {
  try {
    if (x.delivery !== undefined && (typeof x.delivery !== 'string' || !x.delivery.trim())) return;
    const s = host.catalog.sessions.get(x.owner);
    if (!s?.file || s.parentId || s.managed || s.takeover || s.delegationRoot || s.goal ||
      s.readFiles || !fullToolMode(s.agentMode) || (s.workMode && s.workMode !== 'normal')) return;
    const t = transcript(host, s);
    if (!t) return;
    const u = user(host, s, t, x.turn);
    if (!u) return;
    const matching = t.branch.slice(u.i + 1).filter(e => toolCalls(e)?.some(c => c.id === x.callId));
    if (matching.length !== 1) return;
    const [entry] = matching;
    const calls = toolCalls(entry)!;
    if (calls.length !== 1 || !matchesCall(calls[0], x)) return;
    const index = t.branch.indexOf(entry);
    const seal = waitSeal(t, s.file, s.workspace, u.entry, index);
    const registering = [x.anchor, x.userEntry, x.seal, x.delivery].every(v => v === undefined);
    if (!registering && (x.anchor !== entry.id || x.userEntry !== u.entry || x.seal !== seal)) return;
    const rows = children(host, s, x, t.branch.slice(u.i + 1, index));
    if (!rows) return;
    const state = receiptState(host, s, x, t, index, calls[0], rows);
    if (!state || (registering && index !== t.branch.length - 1)) return;
    return { entry: entry.id, userEntry: u.entry, seal, state };
  } catch {
    return;
  }
}
