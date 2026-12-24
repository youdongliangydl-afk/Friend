import { createHash } from 'node:crypto';
import type { ExtensionFactory } from '@earendil-works/pi-coding-agent';

/** Consecutive no-progress rounds of the same call before a reminder / a block. */
export const LOOP_NOTICE_AT = 3;
export const LOOP_BLOCK_AT = 4;

export const LOOP_NOTICE_TEXT =
  '【工具调用提醒】同一工具调用已连续 3 轮没有取得新内容。请更换参数、换一种检索方式，或根据已有结果收束，不要重复同一调用。';
export const LOOP_LIMIT_TEXT =
  '【工具调用警告】同一工具调用已连续 4 轮没有取得新内容。再次重复同一调用将被拦截，请立即更换参数或检索方式。';
export const LOOP_BLOCKED_TEXT =
  '同一工具调用已连续多轮没有新进展，本次重复调用已拦截。请更换参数或检索方式；继续重复同一调用将终止本轮执行。';

/** Task orchestration and clarifying questions never take part in loop protection. */
export function isToolRoundExempt(name: string) {
  return name === 'ask_user' || name.startsWith('task_');
}

function canonical(value: unknown): string {
  if (value === null) return 'null';
  if (typeof value !== 'object') return JSON.stringify(value) ?? String(value);
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  const record = value as Record<string, unknown>;
  return (
    '{' +
    Object.keys(record)
      .sort()
      .map((key) => JSON.stringify(key) + ':' + canonical(record[key]))
      .join(',') +
    '}'
  );
}

function digest(value: string) {
  return createHash('sha256').update(value).digest('hex').slice(0, 24);
}

/** Only a digest of the tool name and equivalent arguments is retained. */
export function toolCallSignature(name: string, input: unknown) {
  return digest('call\0' + name + '\0' + canonical(input));
}

/** Only a digest of the result content is retained. */
export function toolResultDigest(content: unknown, isError = false) {
  return digest('result\0' + (isError ? 'error' : 'ok') + '\0' + canonical(content));
}

interface ToolCallProgress {
  lastRound: number;
  lastHash: string;
  streak: number;
  blockedRound?: number;
}

interface RoundOutcome {
  signature: string;
  results: { hash: string; isError: boolean }[];
}

/** In-memory no-progress guard for one assistant user turn. Stores only digests. */
export class AssistantToolLoopGuard {
  private readonly calls = new Map<string, ToolCallProgress>();
  private readonly pending = new Map<string, { signature: string; round: number }>();
  private readonly roundPending = new Map<number, number>();
  private readonly roundOutcomes = new Map<number, Map<string, RoundOutcome>>();
  private readonly blockedByRound = new Map<number, Set<string>>();
  private requestToken = 0;
  private lastCallToken = -1;
  private round = 0;
  private sequence = 0;

  /** Pi calls context_with_system once before each model request. */
  noteRequest() {
    this.requestToken++;
  }

  reset() {
    this.calls.clear();
    this.pending.clear();
    this.roundPending.clear();
    this.roundOutcomes.clear();
    this.blockedByRound.clear();
    this.requestToken = 0;
    this.lastCallToken = -1;
    this.round = 0;
    this.sequence = 0;
  }

  private nextRound() {
    if (this.lastCallToken !== this.requestToken) {
      this.round++;
      this.lastCallToken = this.requestToken;
      for (const key of this.blockedByRound.keys()) if (key < this.round) this.blockedByRound.delete(key);
    }
    return this.round;
  }

  private prune(round: number) {
    for (const [signature, call] of this.calls) if (call.lastRound < round - 1) this.calls.delete(signature);
  }

  private markBlocked(round: number, signature: string) {
    const signatures = this.blockedByRound.get(round) ?? new Set<string>();
    signatures.add(signature);
    this.blockedByRound.set(round, signatures);
  }

  private finishRound(round: number) {
    const outcomes = this.roundOutcomes.get(round);
    const blocked = this.blockedByRound.get(round);
    this.roundOutcomes.delete(round);
    this.roundPending.delete(round);
    this.blockedByRound.delete(round);
    if (!outcomes?.size) return;
    let progress = false;
    for (const outcome of outcomes.values()) {
      const previous = this.calls.get(outcome.signature);
      const success = outcome.results.filter((result) => !result.isError);
      if (!previous || (success.length > 0 && success.some((result) => result.hash !== previous.lastHash)))
        progress = true;
    }
    const next = new Map<string, ToolCallProgress>();
    if (progress) {
      for (const outcome of outcomes.values()) {
        const hash =
          outcome.results.find((result) => !result.isError)?.hash ?? outcome.results.at(-1)?.hash ?? '';
        next.set(outcome.signature, { lastRound: round, lastHash: hash, streak: 1 });
      }
    } else {
      for (const outcome of outcomes.values()) {
        const previous = this.calls.get(outcome.signature);
        if (!previous) continue;
        const hash =
          outcome.results.find((result) => !result.isError)?.hash ??
          outcome.results.at(-1)?.hash ??
          previous.lastHash;
        const streak = previous.lastRound === round - 1 ? previous.streak + 1 : 1;
        next.set(outcome.signature, { lastRound: round, lastHash: hash, streak });
      }
      for (const signature of blocked ?? []) {
        const previous = this.calls.get(signature);
        if (previous) next.set(signature, previous);
      }
    }
    this.calls.clear();
    for (const [signature, state] of next) this.calls.set(signature, state);
  }

  /** Inspect a tool call before execution; returns a block decision only for the repeating call. */
  checkToolCall(
    name: string,
    input: unknown,
    callId?: string,
  ): { reason: string; terminate: boolean } | undefined {
    if (isToolRoundExempt(name)) return undefined;
    const round = this.nextRound();
    this.prune(round);
    const signature = toolCallSignature(name, input);
    const call = this.calls.get(signature);
    if (call && call.streak >= LOOP_BLOCK_AT) {
      if (call.blockedRound === round) return { reason: LOOP_BLOCKED_TEXT, terminate: false };
      if (call.lastRound === round - 1) {
        const terminate = call.blockedRound === round - 1;
        call.blockedRound = round;
        call.lastRound = round;
        this.markBlocked(round, signature);
        return { reason: LOOP_BLOCKED_TEXT, terminate };
      }
    }
    const key = callId ?? '#' + ++this.sequence;
    this.pending.set(key, { signature, round });
    this.roundPending.set(round, (this.roundPending.get(round) ?? 0) + 1);
    return undefined;
  }

  /** Record a result for a previously allowed call. Only its digest is kept. */
  observeToolResult(callId: string | undefined, content: unknown, isError = false) {
    if (!callId) return;
    const pending = this.pending.get(callId);
    if (!pending) return;
    this.pending.delete(callId);
    const { signature, round } = pending;
    const outcomes = this.roundOutcomes.get(round) ?? new Map<string, RoundOutcome>();
    const outcome = outcomes.get(signature) ?? { signature, results: [] };
    outcome.results.push({ hash: toolResultDigest(content, isError), isError });
    outcomes.set(signature, outcome);
    this.roundOutcomes.set(round, outcomes);
    const remaining = (this.roundPending.get(round) ?? 1) - 1;
    if (remaining <= 0) this.finishRound(round);
    else this.roundPending.set(round, remaining);
  }

  /** State-driven reminder; a failed request retry sees the same reminder again. */
  reminder() {
    let worst = 0;
    for (const call of this.calls.values()) {
      if (call.blockedRound !== undefined) continue;
      if (call.streak > worst) worst = call.streak;
    }
    if (worst >= LOOP_BLOCK_AT) return LOOP_LIMIT_TEXT;
    if (worst >= LOOP_NOTICE_AT) return LOOP_NOTICE_TEXT;
    return undefined;
  }
}

function eventObject(event: unknown): Record<string, unknown> {
  return event && typeof event === 'object' ? (event as Record<string, unknown>) : {};
}

function eventToolName(event: unknown) {
  const name = eventObject(event).toolName;
  return typeof name === 'string' ? name : undefined;
}

function eventCallId(event: unknown) {
  const record = eventObject(event);
  const id = record.toolCallId ?? record.callId ?? record.id;
  return typeof id === 'string' ? id : undefined;
}

function eventInput(event: unknown) {
  const record = eventObject(event);
  return record.input ?? record.args ?? record.arguments;
}

function eventResultContent(event: unknown) {
  const record = eventObject(event);
  return record.content ?? record.result ?? record.output;
}

function eventIsError(event: unknown) {
  const record = eventObject(event);
  return record.isError === true || record.error === true;
}

/** Pi extension hooks: detect no-progress loops from tool events, remind via context, then block the loop call. */
export function assistantToolLoopExtension(guard: AssistantToolLoopGuard): ExtensionFactory {
  return (pi) => {
    pi.on('context_with_system', (event) => {
      guard.noteRequest();
      const reminder = guard.reminder();
      if (!reminder) return;
      const system = event.messages.find((message) => message.role === 'system');
      if (!system) return;
      if (typeof system.content === 'string') system.content += '\n\n' + reminder;
      else if (Array.isArray(system.content))
        system.content = [...system.content, { type: 'text' as const, text: '\n\n' + reminder }];
      else return;
      return { messages: event.messages };
    });
    pi.on('tool_call', (event) => {
      const name = eventToolName(event);
      if (!name) return;
      const blocked = guard.checkToolCall(name, eventInput(event), eventCallId(event));
      if (blocked) return { block: true, ...blocked };
    });
    pi.on('tool_result', (event) => {
      guard.observeToolResult(eventCallId(event), eventResultContent(event), eventIsError(event));
    });
  };
}
