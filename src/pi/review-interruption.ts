export const recoveryReviewTools: ReadonlySet<string> = new Set(['task_inspect', 'task_review']);

export type ReviewInterruptionCause = 'transport' | 'receipt' | 'configuration';

export function wasReviewTransportFailure(error: string | undefined) {
  return /^(?:Connection (?:error|timed out)\.?|fetch failed|ECONNRESET|ETIMEDOUT|(?:502|503|504) (?:Bad Gateway|Service Unavailable|Gateway Timeout|status code \(no body\)))$/iu.test(error ?? '');
}

export const reviewAdmissionFailure = (message: string): ReviewInterruptionCause | undefined => {
  if (/^(?:请先解锁模型|请先在设置中配置或重新选择模型|原模型配置已变化，请在会话中重新选择|模型绑定不一致)$/u.test(message))
    return 'configuration';
  if (message === '会话连接已关闭') return 'receipt';
};

export const reviewInterruptionText: Record<ReviewInterruptionCause, string> = {
  transport: '交付核验时服务连接中断。',
  receipt: '助理会话未能接收核验请求，或核验会话连接中断。',
  configuration: '当前助理模型需要在设置中恢复可用状态，才能开始交付核验。',
};
