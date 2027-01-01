import type { AgentMessage } from '@earendil-works/pi-agent-core';
import type { ToolCall, ToolResultMessage } from '@earendil-works/pi-ai';

/** Keep the original receipt for history, approval and recovery. Only the adjacent,
 * successful, single-call pair has a provably redundant command in the model view. */
export function projectShellResult(previous: AgentMessage | undefined, result: ToolResultMessage): ToolResultMessage {
  if (previous?.role !== 'assistant' || previous.stopReason !== 'toolUse' ||
      result.toolName !== 'run_shell' || result.isError !== false || !result.toolCallId) return result;
  const calls = previous.content.filter(part => part.type === 'toolCall');
  const call = calls[0];
  if (calls.length !== 1 || call.name !== 'run_shell' || call.id !== result.toolCallId) return result;
  return withoutEcho(call, result);
}

function withoutEcho(call: ToolCall, result: ToolResultMessage): ToolResultMessage {
  if (result.content.length !== 1 || result.content[0].type !== 'text') return result;
  const command = call.arguments?.command;
  const detail = result.details as Record<string, unknown> | undefined;
  if (typeof command !== 'string' || !command || detail?.status !== 'ok' ||
      detail.tool !== 'run_shell' || detail.callId !== call.id || detail.command !== command ||
      detail.exitCode !== 0 || detail.truncated !== false || detail.projectChange) return result;

  const text = result.content[0].text;
  const { output, cwd, timeoutMs, durationMs, startedAt } = detail;
  const sameCwd = typeof cwd === 'string' && cwd === call.arguments.cwd;
  const sameTimeout = typeof timeoutMs === 'number' && timeoutMs === call.arguments.timeoutMs;
  try {
    // Current local receipts have a fixed key order. Rebuild the large prefix
    // just once, and only reuse it on an exact match of the entire original.
    // Any extra fields, older order or disagreement falls back to full parsing.
    if (text.length >= 1024 && typeof output === 'string' && detail.signal === null &&
        typeof cwd === 'string' && typeof timeoutMs === 'number' &&
        typeof durationMs === 'number' && typeof startedAt === 'number') {
      const prefix = JSON.stringify({ exitCode: 0, signal: null, output, truncated: false, durationMs }).slice(0, -1);
      const tail = JSON.stringify({ command, cwd, timeoutMs, startedAt });
      if (text === prefix + ',' + tail.slice(1)) {
        const rest = JSON.stringify({ ...(!sameCwd && { cwd }), ...(!sameTimeout && { timeoutMs }), startedAt });
        return { ...result, content: [{ ...result.content[0], text: prefix + ',' + rest.slice(1) }] };
      }
    }
    const receipt = JSON.parse(text);
    // Reject noncanonical or edited history, including JSON with duplicate keys.
    if (receipt?.command !== command || receipt.exitCode !== 0 || receipt.truncated !== false ||
        typeof receipt.output !== 'string' || receipt.output !== detail.output ||
        JSON.stringify(receipt) !== text) return result;
    delete receipt.command;
    if (sameCwd && receipt.cwd === cwd) delete receipt.cwd;
    if (sameTimeout && receipt.timeoutMs === timeoutMs) delete receipt.timeoutMs;
    return { ...result, content: [{ ...result.content[0], text: JSON.stringify(receipt) }] };
  } catch {
    return result;
  }
}

/** Project a parallel tool turn only when its complete, ordered set of results is
 * still present. Never cross a summary, input or other context boundary. */
export function projectShellHistory(messages: AgentMessage[]): AgentMessage[] {
  let out: AgentMessage[] | undefined;
  for (let i = 0; i < messages.length; i++) {
    const source = messages[i];
    if (source.role !== 'assistant' || source.stopReason !== 'toolUse') continue;
    const calls = source.content.filter(part => part.type === 'toolCall');
    if (!calls.length || !calls.some(c => c.name === 'run_shell')) continue;
    if (calls.length === 1) {
      const result = messages[i + 1];
      if (result?.role !== 'toolResult') continue;
      const next = projectShellResult(source, result);
      if (next !== result) (out ??= messages.slice())[i + 1] = next;
      continue;
    }
    if (i + calls.length >= messages.length || messages[i + calls.length + 1]?.role === 'toolResult') continue;
    const ids = new Set<string>();
    const updates: [number, ToolResultMessage][] = [];
    const complete = calls.every((call, index) => {
      const pos = i + index + 1;
      const result = messages[pos];
      if (!call.id || ids.has(call.id) || result.role !== 'toolResult' || result.isError !== false ||
          result.toolCallId !== call.id || result.toolName !== call.name) return false;
      ids.add(call.id);
      if (call.name === 'run_shell') {
        const next = withoutEcho(call, result);
        if (next === result) return false;
        updates.push([pos, next]);
      }
      return true;
    });
    if (complete) for (const [pos, result] of updates) (out ??= messages.slice())[pos] = result;
  }
  return out ?? messages;
}
