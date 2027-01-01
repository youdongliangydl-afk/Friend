import type { AgentMessage } from '@earendil-works/pi-agent-core';
import type { ToolResultMessage } from '@earendil-works/pi-ai';

const separator = '\n\nReceived arguments:\n';

/** Pi 1.11 repeats the complete tool arguments after schema diagnostics. Keep the
 * adjacent assistant call and the error itself intact. A different SDK format,
 * execution receipt or incomplete turn must pass through unchanged. */
export function projectValidationError(history: readonly AgentMessage[], index: number,
  result: ToolResultMessage): ToolResultMessage {
  const source = history[index - 1];
  if (source?.role !== 'assistant' || source.stopReason !== 'toolUse' ||
      history[index] !== result || history[index + 1]?.role === 'toolResult' ||
      result.isError !== true || result.durationMs !== undefined || result.nestedCalls !== undefined ||
      result.usage !== undefined || !result.details || typeof result.details !== 'object' ||
      Array.isArray(result.details) || Object.keys(result.details).length !== 0 ||
      result.content.length !== 1 || result.content[0].type !== 'text') return result;
  const calls = source.content.filter(c => c.type === 'toolCall');
  const call = calls[0];
  if (calls.length !== 1 || !call.id || call.id !== result.toolCallId || call.name !== result.toolName ||
      call.argumentsError !== undefined || call.namespace !== undefined ||
      !['write', 'edit', 'run_shell'].includes(call.name) ||
      !call.arguments || typeof call.arguments !== 'object' || Array.isArray(call.arguments)) return result;
  const block = result.content[0];
  const prefix = 'Validation failed for tool "' + call.name + '":\n  - ';
  if (!block.text.startsWith(prefix)) return result;
  const pos = block.text.indexOf(separator, prefix.length);
  if (pos <= prefix.length) return result;
  try {
    if (block.text.slice(pos + separator.length) !== JSON.stringify(call.arguments, null, 2)) return result;
  } catch {
    return result;
  }
  return { ...result, content: [{ ...block, text: block.text.slice(0, pos) }] };
}
