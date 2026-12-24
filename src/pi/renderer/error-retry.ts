import type { Message } from '../shared';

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
