export const sessionInterrupted = '会话进程意外中断。请核对最后一次操作。';
// The previous text is persisted on disk and identifies resumable read-only reviews.
export const interruptionMessages = [sessionInterrupted, '会话进程意外中断。请先核对最后一次操作，未确认的消息不会自动重发。'] as const;

export const recoveryReviewTools: ReadonlySet<string> = new Set(['task_inspect', 'task_review']);

export type ReviewInterruptionCause =
  | 'transport'
  | 'receipt'
  | 'configuration'
  | 'budget'
  | 'expired'
  | 'changed'
  | 'uncertain'
  | 'stopped';

export function wasReviewTransportFailure(error: string | undefined) {
  return /^(?:Connection (?:error|timed out)\.?|fetch failed|ECONNRESET|ETIMEDOUT|(?:502|503|504) (?:Bad Gateway|Service Unavailable|Gateway Timeout|status code \(no body\)))$/iu.test(
    error ?? '',
  );
}

export const modelRestoring = '模型正在恢复，请稍后再试。';
export const modelUnavailable = '模型暂不可用，请在模型设置中检查配置或重新测试。';
export function modelReadinessMessage(profile?: { unlocking?: boolean }) {
  return profile?.unlocking ? modelRestoring : modelUnavailable;
}

// Match exact diagnostics so desktop locks and unrelated permissions stay separate.
const legacyModelErrors = new Set([
  '请先解锁模型',
  '请先解锁当前模型',
  '模型尚未解锁，请在模型设置中解锁后再发送。',
  '无法读取已保存的 API Key。请在模型设置中重试解锁，或重新输入并保存密钥。',
]);
const configurationErrors = new Set([
  modelRestoring, modelUnavailable,
  '无法读取已保存的 API Key。请在模型设置中重试连接或重新保存密钥。',
  '请先在设置中配置或重新选择模型',
  '原模型配置已变化，请在会话中重新选择',
  '模型绑定不一致',
]);

export function currentModelError(message: string): string {
  return legacyModelErrors.has(message) ? modelUnavailable : message;
}

export const reviewAdmissionFailure = (message: string): ReviewInterruptionCause | undefined => {
  if (configurationErrors.has(currentModelError(message))) return 'configuration';
  if (message === '会话连接已关闭') return 'receipt';
};

export const reviewInterruptionText: Record<ReviewInterruptionCause, string> = {
  budget: '本步骤或本次委托的自动续核次数已用完。',
  expired: '本次自动续核已超过时限。',
  changed: '原文件、目录或交付版本发生变化，旧验收依据已失效。',
  uncertain: '无法确认上次核验是否已发送，已暂停自动续核。',
  stopped: '本次核验已停止。',
  transport: '交付核验时服务连接中断。',
  receipt: '助理会话未能接收核验请求，或核验会话连接中断。',
  configuration: '助理模型暂不可用。请稍后重试，若仍无法核验，请在模型设置中检查配置或重新测试。',
};
