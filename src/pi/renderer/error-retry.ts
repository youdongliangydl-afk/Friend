import type { Message } from '../shared';

export const requestRefusedHint = '请求被拒绝。仅凭状态码无法确定原因。请核对模型服务、接口访问权限和当前数据范围。';

/** Only inspect transport diagnostics. A local permission refusal has its own recovery path. */
export function isHttp403Failure(raw: string, httpStatus?: number): boolean {
  if (httpStatus !== undefined) return httpStatus === 403;
  const text = raw.trimStart().slice(0, 160);
  return /^(?:HTTP(?:\/[\d.]+)?\s+|(?:HTTP\s+)?status(?:\s+code)?\s*[:=]?\s*)403\b/i.test(text) ||
    /^(?:[\w-]+\s+)?API error\s*[(:]?\s*403\b/i.test(text) ||
    /^403\b:?\s*(?:(?:status code|forbidden|permission denied|access denied)\b|\{)/i.test(text);
}

export function isRefusedReply(message: Message) {
  return message.role === 'assistant' && !!message.error && !!message.emptyFailure &&
    !message.lengthTruncated && !message.personalDelivery && isHttp403Failure(message.text, message.httpStatus);
}

/** Match only error text that names an HTTP 413 / payload-too-large condition, never arbitrary numbers. */
export function isHttp413Error(
  message: Pick<Message, 'role' | 'error' | 'text' | 'httpStatus' | 'lengthTruncated'>,
): boolean {
  if (message.role !== 'assistant' || message.error !== true || message.lengthTruncated) return false;
  if (message.httpStatus === 413) return true;
  const text = message.text.trim();
  if (!text) return false;
  return (
    /\b(?:http\s+status|http|status(?:\s+code)?|code)\s*[:=]?\s*413\b/i.test(text) ||
    /^413(?:\s|:|$)/i.test(text) ||
    /\bapi error \(413\)\s*:/i.test(text) ||
    /^400\/413\s*(?:status code)?\s*\(no body\)/i.test(text) ||
    /\b(?:request(?:\s+entity)?|payload|content|entity)\s+(?:is\s+)?too\s+large\b/i.test(text) ||
    /\brequest_too_large\b/i.test(text)
  );
}
