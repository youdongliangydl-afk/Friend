import { parseCheckpoint } from '../ptc-receipt';
import type { Message, Pending } from '../shared';
import type { PlanStep } from '../../contracts';

export { toolName } from '../tool-labels';

const inactive: Record<string, string> = {
  rejected: '已拒绝',
  superseded: '旧稿已撤回',
  cancelled: '已取消',
  unknown: '待核实',
};
const checkpointStatus = new WeakMap<Message, { text: string; status: string }>();
function batchStatus(message: Message) {
  const saved = checkpointStatus.get(message);
  if (saved?.text === message.text) return saved.status;
  let result: { failed: number; succeeded: number } | undefined;
  if (message.tool === 'read_batch') {
    try {
      const { items } = JSON.parse(message.text);
      if (Array.isArray(items) && items.length > 0 && items.length <= 24) {
        const succeeded = items.filter(item => item?.ok === true).length;
        result = { failed: items.length - succeeded, succeeded };
      }
    } catch {
      // Incomplete or older receipts cannot establish successful coverage.
    }
    if (!result) return '待核实';
  } else {
    result = parseCheckpoint(message);
  }
  const status = result?.failed ? (result.succeeded ? '部分失败' : '失败') : '已完成';
  checkpointStatus.set(message, { text: message.text, status });
  return status;
}

export function toolFailed(message: Message) {
  const status = toolStatus(message);
  return status === '失败' || status === '部分失败';
}
export function toolStatus(message: Message, pending?: Pending[]) {
  if (message.running) {
    const req = pending?.find((p) => p.callId && p.callId === message.callId);
    return req ? (req.kind === 'approval' ? '等待批准' : '等待回复') : '进行中';
  }
  if (message.outcome === 'superseded' && ['run_shell','run_tests','start_job','mcp_call'].includes(message.tool ?? ''))
    return '确认已失效';
  if (message.tool === 'run_shell' && message.termination === 'timeout') return '超时';
  if ((message.tool === 'ptc_checkpoint' || message.tool === 'read_batch') && !message.error && (!message.outcome || message.outcome === 'ok'))
    return batchStatus(message);
  return inactive[message.outcome ?? ''] ?? (message.error ? '失败' : '已完成');
}

export function planOf(message?: Message): PlanStep[] {
  if (!message || message.error || message.running) return [];
  return (
    message.planSteps ?? message.steps?.map((text, i) => ({ text, id: String(i), status: 'pending' })) ?? []
  );
}
export const stepStatus = {
  pending: ['○', '待处理'],
  in_progress: ['◐', '进行中'],
  completed: ['✓', '已完成'],
} as const;

export function duration(ms: number) {
  const seconds = Math.round(ms / 1000);
  if (seconds < 1) return '不到 1 秒';
  return (seconds >= 60 ? Math.floor(seconds / 60) + ' 分 ' : '') + (seconds % 60) + ' 秒';
}
