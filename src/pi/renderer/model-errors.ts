import type { Action } from '../shared';

// The host normally returns a short, public reason. Guard against echoed
// credentials in bridge errors too, including providers with no known key prefix.
export function safeModelMessage(value: string, action?: Action, limit = 240) {
  let text = value.replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/, '');
  if (action?.type === 'model'||(action?.type==='account'&&action.op==='begin')) {
    // A header such as X-Revision: 1 must not obscure the status in HTTP 401.
    const status = text.match(/^HTTP [1-5]\d\d\b/)?.[0] ?? '';
    text = text.slice(status.length);
    const values = [action.apiKey, ...Object.values(action.headers ?? {})]
      .map((item) => item?.trim() ?? '')
      .filter(Boolean)
      .sort((a, b) => b.length - a.length);
    for (const secret of values) text = text.replaceAll(secret, '[已脱敏]');
    text = status + text;
  }
  text = text
    .replace(/\b(?:sk|pk|rk|ghp|gho|xox[baprs])[-_][A-Za-z0-9_-]{8,}\b/gi, '[已脱敏]')
    .replace(/((?:Bearer|Basic)\s+)[^\s,;]+/gi, '$1[已脱敏]')
    .replace(/(\/\/)[^/\s:@]+:[^/\s@]+@/g, '$1[已脱敏]@')
    .replace(
      /((?:api[ _-]?key|access[_-]?token|token|secret|authorization|password|key)["']?\s*[:=]\s*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;&]+)/gi,
      '$1[已脱敏]',
    )
    .replace(/\s+/g, ' ')
    .trim();
  return text.length > limit ? `${text.slice(0, limit - 1)}…` : text;
}

export function safeConnectionError(error: unknown, action?: Action) {
  return (error instanceof Error && safeModelMessage(error.message, action)) || '连接失败，请检查设置后重试';
}
