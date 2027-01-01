import { batchEvidence } from './delivery-batch-source';
import { lstatSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import type {
  CompactionEntry,
  SessionEntry,
  SessionHeader,
  SessionMessageEntry,
} from '@earendil-works/pi-coding-agent';
import { safeReadTargetPath, type CompactionInfo, type Message, type SearchAttempt } from './shared';
import type { ToWorker } from './wire';
import type { ContextBinding } from './context-binding';
import { contextUsage } from './context-usage';
import { sessionMetrics } from './session-metrics';
import { readWidget, widgetReviewResult } from './widget';
import { readQuote } from './message-quote';
import { readPlanDocument } from './work-plan';
import { workTestReceipt } from './work-check-evidence';

// Import only types here. The Electron host can display an inactive session without starting Pi.
export function readTranscript(file: string, dataDir: string, workspace: string, piSessionId?: string) {
  if (
    dirname(resolve(file)) !== resolve(dataDir) ||
    !lstatSync(dataDir).isDirectory() ||
    !file.endsWith('.jsonl') ||
    !lstatSync(file).isFile()
  )
    throw new Error('会话文件路径无效');
  const raw = readFileSync(file, 'utf8');
  // Pi opens absent/empty paths as new sessions and skips invalid rows. Fail closed before appending.
  if (!raw.endsWith('\n')) throw new Error('会话记录不完整，已停止写入');
  const entries = new Map<string, SessionEntry>();
  const lines = raw.trimEnd().split('\n');
  const header: SessionHeader = JSON.parse(lines[0]);
  if (
    header.type !== 'session' ||
    typeof header.id !== 'string' ||
    !header.id ||
    !file.endsWith('_' + header.id + '.jsonl') ||
    (piSessionId !== undefined && header.id !== piSessionId) ||
    resolve(header.cwd) !== resolve(workspace)
  )
    throw new Error('会话标识或工作区不匹配');
  let leaf: SessionEntry | undefined;
  for (let index = 1; index < lines.length; index++) {
    const entry: SessionEntry = JSON.parse(lines[index]);
    if (!entry.id || entries.has(entry.id) || (entry.parentId !== null && !entries.has(entry.parentId))) {
      throw new Error('会话记录的父子关系无效');
    }
    entries.set(entry.id, entry);
    leaf = entry;
  }
  const branch: SessionEntry[] = [];
  while (leaf) {
    branch.push(leaf);
    leaf = leaf.parentId ? entries.get(leaf.parentId) : undefined;
  }
  return { header, branch: branch.reverse(), entries: [...entries.values()] };
}

export function readHistory(
  file: string,
  dataDir: string,
  workspace: string,
  piSessionId?: string,
): Message[] {
  return readHistoryView(file, dataDir, workspace, piSessionId).messages;
}

export function latestCompaction(entries: readonly SessionEntry[]): CompactionInfo | undefined {
  const index = entries.findLastIndex((entry) => entry.type === 'compaction');
  const entry = index >= 0 ? (entries[index] as CompactionEntry) : undefined;
  if (!entry) return undefined;
  const marker = entries.findLast((candidate) => {
    if (candidate.type !== 'custom' || candidate.customType !== 'forest-compaction') return false;
    if (!candidate.data || typeof candidate.data !== 'object') return false;
    const data = candidate.data as { compactionId?: unknown; reason?: unknown };
    return (
      data.compactionId === entry.id && ['manual', 'threshold', 'overflow'].includes(String(data.reason))
    );
  });
  const reason =
    marker?.type === 'custom' && marker.data && typeof marker.data === 'object'
      ? (marker.data as { reason: 'manual' | 'threshold' | 'overflow' }).reason
      : undefined;
  const at = Date.parse(entry.timestamp);
  return {
    at: Number.isFinite(at) ? at : 0,
    ...(reason && { reason }),
    summary: entry.summary,
  };
}

export function readHistoryView(
  file: string, dataDir: string, workspace: string, piSessionId?: string, binding?: ContextBinding, cacheAfter?: string,
) {
  const { branch, entries } = readTranscript(file, dataDir, workspace, piSessionId);
  const messages = branch.flatMap((entry) => (entry.type === 'message' ? (displayMessage(entry) ?? []) : []));
  return {
    messages, metrics: sessionMetrics(entries, branch), compaction: latestCompaction(branch),
    contextUsage: contextUsage(branch, binding, cacheAfter),
  };
}

const searchAttemptSources = new Set<SearchAttempt['source']>(['crossref', 'arxiv', 'arxiv_web']);
const searchAttemptStates = new Set<SearchAttempt['state']>(['matched', 'empty', 'error']);
const searchAttemptReasons = new Set<NonNullable<SearchAttempt['reason']>>([
  'verification',
  'rate_limited',
  'unavailable',
  'access',
  'invalid',
]);

/** Rebuild academic_search attempts from a strict whitelist; any malformed attempt rejects the list. */
function validSearchAttempts(value: unknown): SearchAttempt[] | undefined {
  if (!Array.isArray(value) || !value.length || value.length > 2) return undefined;
  const attempts: SearchAttempt[] = [];
  for (const item of value) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) return undefined;
    if (
      Object.getOwnPropertyNames(item).some((key) => key !== 'source' && key !== 'state' && key !== 'reason')
    )
      return undefined;
    const { source, state, reason } = item as Record<string, unknown>;
    if (typeof source !== 'string' || !searchAttemptSources.has(source as SearchAttempt['source']))
      return undefined;
    if (typeof state !== 'string' || !searchAttemptStates.has(state as SearchAttempt['state']))
      return undefined;
    if (reason !== undefined) {
      if (
        typeof reason !== 'string' ||
        !searchAttemptReasons.has(reason as NonNullable<SearchAttempt['reason']>)
      )
        return undefined;
      attempts.push({
        source: source as SearchAttempt['source'],
        state: state as SearchAttempt['state'],
        reason: reason as NonNullable<SearchAttempt['reason']>,
      });
    } else {
      attempts.push({
        source: source as SearchAttempt['source'],
        state: state as SearchAttempt['state'],
      });
    }
  }
  return attempts;
}

// Reconstruct the requested edit from the exact Pi branch. The user message
// embeds quoted HTML for generation, never feed that code to blind prediction.
export function widgetQuestion(branch: readonly SessionEntry[], owner?: string) {
  let index = branch.findLastIndex((entry) => entry.type === 'message' &&
    entry.message.role === 'user' && (!owner || entry.id === owner));
  const turns: string[] = [];
  for (; index >= 0 && turns.length < 8; index--) {
    const entry = branch[index];
    if (entry.type !== 'message' || entry.message.role !== 'user') continue;
    if (!turns.length && !(entry.message as {forestReplyTo?: Message['replyTo']}).forestReplyTo?.widget) {
      const content = entry.message.content;
      return typeof content === 'string' ? content : content.flatMap(p => p.type === 'text' ? [p.text] : []).join('\n');
    }
    const user = displayMessage(entry);
    if (!user) break;
    const ref = user.replyTo;
    if (!ref?.widget) {
      turns.push(user.text);
      break;
    }
    turns.push('修改要求 ' + user.text + '\n所选卡片 ' + ref.text + '\n当前控件 ' + ref.widget.selection);
    while (--index >= 0) {
      const origin = branch[index];
      if (origin.id === ref.id && origin.type === 'message' &&
          origin.message.role === 'toolResult' && origin.message.toolName === 'show_widget' &&
          !origin.message.isError) break;
    }
  }
  return turns.reverse().join('\n');
}

export function displayMessage({ id, message }: SessionMessageEntry): Message | undefined {
  if (message.role !== 'assistant' && message.role !== 'user' && message.role !== 'toolResult') return;
  const text =
    typeof message.content === 'string'
      ? message.content
      : message.content
          .map((part) => (part.type === 'text' ? part.text : part.type === 'image' ? '[图片]' : ''))
          .join('');
  const base: Pick<Message, 'id' | 'entryId' | 'at' | 'text' | 'taskReference' | 'taskOrigin' | 'personalTurn'> = {
    id,
    entryId: id,
    at: message.timestamp,
    text,
  };
  if (message.role === 'user') {
    const turn = (message as { forestPersonalTurn?: Message['personalTurn'] }).forestPersonalTurn;
    if (
      turn &&
      (turn.kind === 'user' || turn.kind === 'coordination') &&
      typeof turn.requestId === 'string' &&
      turn.requestId.length > 0 &&
      turn.requestId.length <= 180
    )
      base.personalTurn = { requestId: turn.requestId, kind: turn.kind };
    const origin = (message as { forestTaskOrigin?: unknown }).forestTaskOrigin;
    if (origin === 'assistant' || origin === 'scheduled' || origin === 'retry' || origin === 'folder' || origin === 'calendar' || origin === 'feishu' || origin === 'wechat')
      base.taskOrigin = origin;
    const ref = (message as { forestTaskReference?: Message['taskReference'] }).forestTaskReference;
    if (
      ref &&
      (ref.kind === 'task' || ref.kind === 'matter') &&
      typeof ref.id === 'string' &&
      typeof ref.title === 'string' &&
      (ref.kind === 'task' || Number.isSafeInteger(ref.count))
    )
      base.taskReference = ref;
    const index = (message as { forestMaterials?: Extract<ToWorker, { type: 'send' }>['materialIndex'] })
      .forestMaterials;
    if (
      !Array.isArray(index?.files) ||
      !index.files.length ||
      !Number.isInteger(index.length) ||
      index.length < 0 ||
      index.length > text.length
    )
      return { ...base, role: 'user', ...readQuote(message, text) };
    const images =
      typeof message.content === 'string' ? [] : message.content.filter((part) => part.type === 'image');
    const materials = index.files.map(({ name, start, size, image }) => {
      if (image === undefined) return { name, text: text.slice(start, start + size) };
      const part = images[image];
      return {
        name,
        image:
          part && /^image\/(jpeg|png|webp|gif)$/.test(part.mimeType)
            ? 'data:' + part.mimeType + ';base64,' + part.data
            : undefined,
      };
    });
    return { ...base, role: 'user', ...readQuote(message, text.slice(0, index.length)), materials };
  }
  if (message.role === 'assistant') {
    const error = message.stopReason === 'error' || message.stopReason === 'length';
    if (!text && !error) return;
    const tokens = message.usage?.totalTokens;
    const draft = message.stopReason === 'stop' &&
      readPlanDocument((message as {forestPlanDraft?: unknown}).forestPlanDraft, true);
    return {
      ...base,
      role: 'assistant',
      ...(draft && { planDocument: draft }),
      error,
      ...('forestChildReport' in message &&
        message.forestChildReport === true && { backgroundStart: message.timestamp }),
      ...(message.stopReason === 'stop' && { finalAnswer: true as const }),
      ...(message.stopReason === 'length' && { lengthTruncated: true as const }),
      ...(!text && message.stopReason === 'error' && { emptyFailure: true }),
      text: text || message.errorMessage || (message.stopReason === 'length' ? '模型输出达到上限' : '模型请求失败'),
      ...(Number.isSafeInteger(tokens) && tokens > 0 ? { tokens } : {}),
    };
  }
  const extra = (message.details ?? {}) as Partial<Message> & { status?: string; operationId?: string; manifestHash?: string };
  const batch = message.isError === false && message.nestedCalls?.complete &&
    batchEvidence(message.toolName, message.toolCallId, extra.batchEvidence);
  const rawTarget = extra.targetPath;
  const planDocument = message.toolName === 'confirm_plan' && readPlanDocument(extra.planDocument, false);
  const choice = message.toolName === 'ask_user' && message.isError === false && extra.status === 'ok'
    ? extra.automaticChoice : undefined;
  const failureTarget =
    message.isError === true && message.toolName === 'read' && safeReadTargetPath(rawTarget)
      ? rawTarget
      : undefined;
  const searchAttempts =
    message.toolName === 'academic_search' ? validSearchAttempts(extra.searchAttempts) : undefined;
  const shell = message.toolName === 'run_shell';
  const test = message.toolName === 'run_tests' && extra.priorWorkspace !== true &&
    (extra.status === 'ok' || extra.status === 'error') &&
    workTestReceipt(extra.workTestReceipt);
  return {
    ...base,
    role: 'tool',
    tool: message.toolName,
    ...(choice && typeof choice.question === 'string' && choice.question.trim() && choice.question.length <= 500 &&
      typeof choice.option === 'string' && choice.option.trim() && choice.option.length <= 120 &&
      { automaticChoice: { question: choice.question, option: choice.option } }),
    ...(message.toolName === 'show_widget' && !message.isError && extra.status === 'ok' &&
      { widget: readWidget(extra.widget), widgetReview:widgetReviewResult(extra.widgetReview) }),
    ...(batch && { batchEvidence: batch }),
    callId: message.toolCallId,
    error: message.isError,
    outcome: extra.status,
    resultStatus: extra.resultStatus,
    ...(message.toolName === 'fetch_url' &&
      Number.isInteger(extra.httpStatus) && { httpStatus: extra.httpStatus }),
    failureKind: extra.failureKind,
    truncated: extra.truncated,
    applied: extra.applied,
    beforeHash: extra.beforeHash,
    afterHash: extra.afterHash,
    ...((message.toolName === 'write' || message.toolName === 'edit') && !message.isError &&
      extra.applied === true && extra.status === 'ok' && typeof extra.afterIdentity === 'string' &&
      /^[a-f0-9]{64}$/.test(extra.afterIdentity) && { afterIdentity: extra.afterIdentity }),
    hash: extra.hash,
    sources: extra.sources,
    ...(searchAttempts && { searchAttempts }),
    steps: extra.steps,
    planSteps: extra.planSteps,
    ...(planDocument && { planDocument }),
    file: extra.file,
    ...(extra.priorWorkspace === true && { priorWorkspace: true }),
    ...(failureTarget !== undefined && { targetPath: failureTarget }),
    before: extra.before,
    after: extra.after,
    ...(['run_shell', 'run_tests', 'read_job', 'stop_job'].includes(message.toolName) && extra.projectChange && { projectChange: extra.projectChange }),
    ...(message.toolName === 'run_tests' && typeof extra.operationId === 'string' &&
      /^[a-f0-9]{64}$/.test(extra.operationId) && { testOperationId: extra.operationId }),
    ...(message.toolName === 'run_tests' && typeof extra.manifestHash === 'string' &&
      /^[a-f0-9]{64}$/.test(extra.manifestHash) && { testManifestHash: extra.manifestHash }),
    ...(test && test.manifestHash === extra.manifestHash &&
      (test.status === 'passed' ? extra.status === 'ok' && message.isError === false :
        extra.status === 'error' && message.isError === true) && { workTestReceipt: test }),
    ...(message.toolName === 'run_tests' && !message.isError && typeof extra.projectTestVersion === 'string' &&
      { projectTestVersion: extra.projectTestVersion }),
    ...(shell && typeof extra.command === 'string' && { command: extra.command }),
    ...(shell && typeof extra.cwd === 'string' && { cwd: extra.cwd }),
    ...(shell && typeof extra.timeoutMs === 'number' && { timeoutMs: extra.timeoutMs }),
    ...(shell && typeof extra.startedAt === 'number' && { startedAt: extra.startedAt }),
    ...(shell && typeof extra.durationMs === 'number' && { durationMs: extra.durationMs }),
    ...(shell && typeof extra.termination === 'string' && { termination: extra.termination }),
    ...(shell &&
      (typeof extra.exitCode === 'number' || extra.exitCode === null) && { exitCode: extra.exitCode }),
  };
}
