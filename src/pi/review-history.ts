import type { AgentMessage } from '@earendil-works/pi-agent-core';
import type { SessionEntry } from '@earendil-works/pi-coding-agent';
import { reviewScope } from './review-checkpoints';
import { readTranscript } from './engine-history';
import type { PiHost } from './host';
import type { InputStamp } from './input-handoff';
import { interruptionMessages, recoveryReviewTools, wasReviewTransportFailure } from './review-interruption';

type Decision = 'safe' | 'unsent' | 'unknown' | 'invalid';
type Target = { taskId: string; runId: string; delegationId: string };
type Inspection = { taskId: string; version?: string; pdfPage?: number; sums?: number[][] };

const prefix = '[Friend 任务事件] ';

// Preserve the SDK system instructions, but carry no earlier conversation, summary,
// model fragment or prior inspection into the newly authorized read-only attempt.
// Input identity is the actual Pi object, never matching prompt text.
export function reviewContext(
  messages: AgentMessage[],
  input?: AgentMessage,
  system?: Extract<AgentMessage, { role: 'system' }>,
) {
  const start = input?.role === 'user' ? messages.lastIndexOf(input) : -1;
  if (start < 0) throw Error('本次核验输入已变化，已停止请求。');
  const tail = messages.slice(start);
  if (tail.slice(1).some((m) => m.role !== 'assistant' && m.role !== 'toolResult' && m.role !== 'system'))
    throw Error('核验期间会话已变化，已停止请求。');
  // Pi persists tool changes as deltas. Use the SDK's resolved declarations,
  // not the last patch, and project only tools the host permits for recovery.
  const turn = tail.filter((m) => m.role !== 'system');
  return system
    ? [{ ...system, toolsAdded: system.toolsAdded?.filter((t) => recoveryReviewTools.has(t.name)) }, ...turn]
    : turn;
}

function text(content: unknown) {
  if (typeof content === 'string') return content;
  if (
    Array.isArray(content) &&
    content.length === 1 &&
    content[0]?.type === 'text' &&
    typeof content[0].text === 'string'
  )
    return content[0].text as string;
}

// Inspect only a host-authenticated coordination. A user may type the exact same
// string. The body further restricts the target and cannot establish permission.
function targetOf(content: unknown, taskId: string, runId: string): Target | undefined {
  const body = text(content);
  if (!body?.startsWith(prefix)) return;
  const items = JSON.parse(body.slice(prefix.length));
  if (!Array.isArray(items) || items.length !== 1) return;
  const item = items[0];
  if (
    item?.taskId !== taskId ||
    item.runId !== runId ||
    item.status !== 'review' ||
    item.eventKind !== 'review' ||
    item.batchReadyForReview !== true ||
    !item.delegationId ||
    typeof item.delegationId !== 'string' ||
    item.takeover ||
    item.needsVerification ||
    item.schedule ||
    item.pendingMiss
  )
    return;
  return { taskId, runId, delegationId: item.delegationId };
}

function inspection(args: unknown, target: Target): args is Inspection {
  if (
    !args ||
    typeof args !== 'object' ||
    Array.isArray(args) ||
    Object.keys(args).some((k) => !['taskId', 'version', 'pdfPage', 'sums'].includes(k))
  )
    return false;
  const a = args as Inspection;
  if (a.taskId !== target.taskId) return false;
  if (a.version !== undefined && (typeof a.version !== 'string' || !a.version || a.version.length > 100))
    return false;
  if (a.pdfPage !== undefined && (!a.version || !Number.isSafeInteger(a.pdfPage) || a.pdfPage < 1))
    return false;
  return (
    a.sums === undefined ||
    (Array.isArray(a.sums) &&
      a.sums.length > 0 &&
      a.sums.length <= 12 &&
      a.sums.every(
        (row) => Array.isArray(row) && row.length > 0 && row.length <= 64 && row.every(Number.isFinite),
      ))
  );
}

function checked(content: unknown, target: Target, args: Inspection) {
  const body = text(content);
  if (!body) return false;
  const data = JSON.parse(body);
  if (
    data?.taskId !== target.taskId ||
    data.runId !== target.runId ||
    data.delegationId !== target.delegationId ||
    data.status !== 'review' ||
    data.takeover ||
    data.needsVerification ||
    !Array.isArray(data.pending) ||
    data.pending.length
  )
    return false;
  return (
    args.version === undefined ||
    (Array.isArray(data.deliveryFiles) &&
      data.deliveryFiles.some((file: { version?: string }) => file?.version === args.version))
  );
}

// Raw SDK entries include calls that have no visible text, including a call
// interrupted before its result. A presentation-only transcript would miss them.
function tailDecision(
  entries: SessionEntry[],
  target: Target,
  transport: boolean,
  partial?: { owner: string; request: string; callKey: string },
): Decision {
  const seen = new Set<string>();
  const pending = new Map<string, Inspection>();
  let failed = false;
  let retryTarget: string | undefined;
  for (const entry of entries) {
    // Native Pi hides each transient error before its own HTTP retry. Only
    // removal of that exact preceding error is an allowed context edit.
    if (
      entry.type === 'context_edit' &&
      retryTarget &&
      entry.targetId === retryTarget &&
      entry.parentId === retryTarget &&
      entry.replacement === null
    ) {
      retryTarget = undefined;
      failed = false;
      continue;
    }
    if (entry.type !== 'message' || retryTarget) return 'invalid';
    const message = entry.message;
    if (message.role === 'toolResult') {
      const args = pending.get(message.toolCallId);
      if (!args || message.toolName !== 'task_inspect') return 'invalid';
      const details = message.details as { status?: string } | undefined;
      // After the host dies Pi may append a cancellation and an empty abort.
      // This means only that an independently authenticated read was cut.
      // Never accept the cancelled reply as a receipt, nor extend this to a verdict.
      if (
        partial &&
        !transport &&
        message.isError === true &&
        message.nestedCalls === undefined &&
        seen.size === 1 &&
        pending.size === 1 &&
        entry === entries.at(-2) &&
        (!details ||
          (typeof details === 'object' && !Array.isArray(details) && !Object.keys(details).length)) &&
        text(message.content) === '操作已取消' &&
        reviewScope(partial.owner, target.taskId, target.runId, partial.request, message.toolCallId) ===
          partial.callKey
      ) {
        const end = entries.at(-1);
        if (
          end?.type === 'message' &&
          end.message.role === 'assistant' &&
          end.message.stopReason === 'aborted' &&
          Array.isArray(end.message.content) &&
          end.message.content.every((block) => block.type === 'text' && !block.text)
        )
          return 'safe';
      }
      if (
        message.isError !== false ||
        message.nestedCalls !== undefined ||
        (details !== undefined &&
          (!details ||
            typeof details !== 'object' ||
            Array.isArray(details) ||
            Object.keys(details).some((key) => key !== 'status') ||
            (details.status !== undefined && details.status !== 'ok')))
      )
        return 'unknown';
      if (!checked(message.content, target, args)) return 'invalid';
      pending.delete(message.toolCallId);
      continue;
    }
    if (message.role !== 'assistant' || pending.size || !Array.isArray(message.content)) return 'invalid';
    for (const block of message.content) {
      if (block.type === 'text' || block.type === 'thinking') continue;
      if (
        block.type !== 'toolCall' ||
        !block.id ||
        typeof block.id !== 'string' ||
        block.argumentsError !== undefined ||
        block.namespace !== undefined ||
        seen.has(block.id)
      )
        return 'invalid';
      // Even a read-only review can publish a decision. The Manager must
      // reconcile its actual verdict first. Never reissue from model intent.
      if (block.name === 'task_review') return 'unknown';
      if (block.name !== 'task_inspect' || !inspection(block.arguments, target)) return 'invalid';
      seen.add(block.id);
      pending.set(block.id, block.arguments);
    }
    failed = message.stopReason === 'error' && wasReviewTransportFailure(message.errorMessage);
    if (failed) retryTarget = entry.id;
    if (pending.size) {
      if (message.stopReason !== 'toolUse') return 'unknown';
    } else if (!failed && !(message.stopReason === 'aborted' && !transport && entry === entries.at(-1))) {
      return 'invalid';
    }
  }
  // A genuine, unmatched task_inspect may be checked again. It grants no
  // verdict and cannot authorize reuse of an old result. No write is permitted.
  return transport && !failed ? 'unknown' : 'safe';
}

// Positive evidence of a safe *history* only. Manager separately checks the
// current task, user authorization, file version, budget and cancellation.
export function reviewHistory(
  host: PiHost,
  id: string,
  requestId: string,
  taskId: string,
  runId: string,
  partialCallKey?: string,
): Decision {
  const { catalog } = host;
  const s = catalog.sessions.get(id);
  if (
    !requestId ||
    !taskId ||
    !runId ||
    !s ||
    s.kind !== 'assistant' ||
    s.archived ||
    s.takeover ||
    host.stopping(id) ||
    host.currentRequestId(id)
  )
    return 'invalid';
  if (s.quota || s.quotaScope || host.pending(id).length || host.jobs?.active(id)) return 'unknown';
  if (
    s.status === 'interrupted' &&
    s.error &&
    ![
      '上次执行已中断。请先核对实际结果，再决定是否继续。',
      '上次工作未完成，请先核对工具结果再继续。',
      'Pi 会话启动超时',
      ...interruptionMessages,
      '请求传输中断，结果待核实',
      '工具回执传输失败',
      '会话连接已关闭',
      '会话事件处理失败。会话连接已关闭',
    ].includes(s.error)
  )
    return 'invalid';
  const transport = s.status === 'failed' && wasReviewTransportFailure(s.error);
  if (!transport && s.status !== 'interrupted') return 'unknown';
  try {
    // No need to parse a pending draft. Even malformed or legacy queue content
    // blocks background recovery instead of hiding a later user intervention.
    if (
      catalog.unresolved(id).length ||
      catalog.db.prepare('SELECT 1 FROM commands WHERE sid=? AND payload IS NOT NULL LIMIT 1').get(id)
    )
      return 'unknown';
    const rows = catalog.db
      .prepare(
        `
      SELECT c.state,c.payload,c.created,h.*,a.entry_id AS acknowledged,
        EXISTS(SELECT 1 FROM commands n WHERE n.sid=c.sid AND n.rowid>c.rowid) AS superseded
      FROM commands c JOIN assistant_events a ON a.sid=c.sid AND a.request_id=c.id
      JOIN pi_input_handoffs h ON h.sid=c.sid AND h.request_id=c.id
      WHERE c.sid=? AND c.id=?
    `,
      )
      .all(id, requestId);
    if (rows.length !== 1) return 'unknown';
    const row = rows[0];
    if (
      row.superseded ||
      row.cancelled_at !== null ||
      row.phase === 'cancelled' ||
      row.state === 'discarded' ||
      row.payload !== null ||
      row.revision !== 1 ||
      row.action !== 'send' ||
      !row.operation_id
    )
      return 'invalid';
    if (
      catalog.db
        .prepare(
          `SELECT 1 FROM pi_tool_effects WHERE sid=? AND
          (issued >= ? OR state IN ('prepared','running','launched','job_error','unknown')) LIMIT 1`,
        )
        .get(id, row.created)
    )
      return 'unknown';
    const unsent =
      row.phase === 'admitted' &&
      row.binding === null &&
      row.entry_id === null &&
      row.acknowledged === null &&
      row.state === 'uncertain' &&
      !transport;
    if (
      !unsent &&
      (row.phase !== 'received' ||
        row.state !== 'consumed' ||
        !row.entry_id ||
        row.acknowledged !== row.entry_id ||
        !catalog.inputBranchMatches(s, requestId))
    )
      return 'unknown';
    if (!s.file || !s.piSessionId) return unsent && !s.file && !s.piSessionId ? 'unsent' : 'unknown';
    const { entries, branch } = readTranscript(
      s.file,
      catalog.dir(id),
      s.transcriptCwd ?? s.workspace,
      s.piSessionId,
    );
    const origins = entries.filter((e) => {
      if (e.type !== 'message' || e.message?.role !== 'user') return false;
      const m = e.message as { forestInput?: InputStamp; forestPersonalTurn?: { requestId: string } };
      return m.forestInput?.requestId === requestId || m.forestPersonalTurn?.requestId === requestId;
    });
    if (unsent) return origins.length ? 'unknown' : 'unsent';
    if (origins.length !== 1 || !catalog.inputBranchMatches(s, requestId)) return 'unknown';
    const source = origins[0];
    const at = branch.indexOf(source);
    if (
      at < 0 ||
      source.id !== row.entry_id ||
      source.type !== 'message' ||
      source.message.role !== 'user' ||
      s.priorEntryIds?.includes(source.id) ||
      entries.length - entries.indexOf(source) !== branch.length - at
    )
      return 'invalid';
    const m = source.message as typeof source.message & {
      forestInput?: InputStamp;
      forestTrace?: { internal?: boolean };
      forestPersonalTurn?: { requestId: string; kind: string };
    };
    const stamp = m.forestInput;
    if (
      !stamp ||
      stamp.sid !== id ||
      stamp.piSessionId !== s.piSessionId ||
      stamp.requestId !== requestId ||
      stamp.parentId !== source.parentId ||
      stamp.operationId !== row.operation_id ||
      stamp.cancelled !== undefined ||
      stamp.revision !== row.revision ||
      m.forestTrace?.internal !== true ||
      m.forestPersonalTurn?.kind !== 'coordination' ||
      m.forestPersonalTurn.requestId !== requestId ||
      'forestMaterials' in m ||
      'forestTaskOrigin' in m ||
      'forestReplyTo' in m ||
      'forestTaskReference' in m
    )
      return 'invalid';
    const target = targetOf(m.content, taskId, runId);
    return target
      ? tailDecision(
          branch.slice(at + 1),
          target,
          transport,
          partialCallKey ? { owner: id, request: requestId, callKey: partialCallKey } : undefined,
        )
      : 'invalid';
  } catch {
    // Missing files, corrupt rows or older databases cannot authorize recovery.
    return 'unknown';
  }
}
