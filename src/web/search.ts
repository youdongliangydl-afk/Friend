import { createHash } from 'node:crypto';
import { decodeEntities, stripTags } from './fetch';
import type { WebSearchOutcome, WebSearchProvider, WebSearchResult, WebSettings } from './types';

const SEARCH_TIMEOUT_MS = 15_000;

export type SearchFailureKind = 'verification' | 'rate_limited' | 'unavailable' | 'access' | 'invalid';

export class SearchServiceError extends Error {
  constructor(
    readonly kind: SearchFailureKind,
    message: string,
    readonly retryAt?: number,
  ) {
    super(message);
  }
}

export function httpSearchFailure(status: number): SearchFailureKind {
  if (status === 429) return 'rate_limited';
  if (status === 401 || status === 403) return 'access';
  if (status === 202 || status === 408 || status === 425 || status >= 500) return 'unavailable';
  return 'invalid';
}

function searchConfigKey(settings: WebSettings): string {
  return (
    settings.provider +
    '/' +
    createHash('sha256')
      .update(settings.apiKey ?? '')
      .digest('hex')
  );
}

// A Retry-After response applies to this transport and provider account.
// Do not resend or switch providers on the user's behalf during that window.
const limits = new WeakMap<typeof fetch, Map<string, number>>();
function respectRetryAfter(settings: WebSettings, transport: typeof fetch): typeof fetch {
  const key = searchConfigKey(settings);
  const deadlines = limits.get(transport) ?? new Map<string, number>();
  limits.set(transport, deadlines);
  return async (input, init) => {
    const now = Date.now();
    for (const [id, end] of deadlines) if (end <= now) deadlines.delete(id);
    if (deadlines.has(key))
      throw new SearchServiceError(
        'rate_limited',
        '搜索服务仍在 HTTP 429 限流期内，未再次发送请求',
        deadlines.get(key),
      );
    const response = await transport(input, init);
    const value = response.status === 429 ? response.headers.get('retry-after')?.trim() : undefined;
    if (value) {
      const until = /^\d+$/.test(value) ? Date.now() + Number(value) * 1000 : Date.parse(value);
      if (Number.isSafeInteger(until) && until > Date.now()) {
        deadlines.set(key, Math.max(deadlines.get(key) ?? 0, until));
      }
    }
    return response;
  };
}

function endpointFailure(provider: WebSearchProvider, status: number): SearchServiceError {
  const hint =
    status === 401 || status === 403
      ? '（API Key 无效或额度用尽）'
      : status === 429
        ? '（请求过于频繁）'
        : '';
  const fallback = provider === 'duckduckgo' ? '；可在 设置 → 联网 改用 Tavily / Brave' : '';
  return new SearchServiceError(httpSearchFailure(status), '搜索服务返回 HTTP ' + status + hint + fallback);
}

function cleanResult(item: {
  title?: unknown;
  url?: unknown;
  snippet?: unknown;
  content?: unknown;
  description?: unknown;
}): WebSearchResult | undefined {
  const url = typeof item.url === 'string' ? item.url.trim() : '';
  if (!/^https?:\/\//i.test(url)) return undefined;
  const title = typeof item.title === 'string' ? stripTags(item.title) : '';
  const snippetRaw =
    typeof item.snippet === 'string'
      ? item.snippet
      : typeof item.content === 'string'
        ? item.content
        : typeof item.description === 'string'
          ? item.description
          : '';
  return { title: title || url, url, snippet: stripTags(snippetRaw).slice(0, 400) };
}

function decodeDuckDuckGoUrl(href: string): string {
  const cleaned = decodeEntities(href);
  try {
    const url = new URL(cleaned, 'https://duckduckgo.com');
    const target = url.searchParams.get('uddg');
    return target ? decodeURIComponent(target) : url.href;
  } catch {
    return cleaned;
  }
}

function parseDuckDuckGo(html: string, count: number): WebSearchResult[] {
  const results: WebSearchResult[] = [];
  const linkPattern = /<a[^>]+class="[^"]*result__a[^"]*"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
  const links = [...html.matchAll(linkPattern)];
  const snippets = [
    ...html.matchAll(/class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/(?:a|div|td)>/gi),
  ].map((match) => stripTags(match[1]));
  for (const [index, match] of links.entries()) {
    if (results.length >= count) break;
    const url = decodeDuckDuckGoUrl(match[1]);
    if (!/^https?:\/\//i.test(url)) continue;
    results.push({ title: stripTags(match[2]) || url, url, snippet: snippets[index] ?? '' });
  }
  return results;
}

async function searchDuckDuckGo(
  query: string,
  count: number,
  signal: AbortSignal,
  fetchImpl: typeof fetch,
): Promise<WebSearchResult[]> {
  const response = await fetchImpl('https://html.duckduckgo.com/html/?q=' + encodeURIComponent(query), {
    signal,
    headers: {
      'user-agent':
        'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Friend/0.6 Safari/537.36',
      accept: 'text/html',
    },
  });
  if (!response.ok) throw endpointFailure('duckduckgo', response.status);
  const html = await response.text();
  if (
    /<form\b[^>]*\b(?:id=["']challenge-form["']|action=["'][^"']*\/anomaly\.js\b)|class=["']anomaly-modal(?:__|["' ])/i.test(
      html,
    )
  ) {
    throw new SearchServiceError(
      'verification',
      '搜索服务要求人机验证，请稍后重试或在联网设置中选择其他服务',
    );
  }
  if (response.status === 202)
    throw new SearchServiceError('unavailable', '搜索服务尚未返回结果，请稍后重试');
  return parseDuckDuckGo(html, count);
}

async function searchTavily(
  settings: WebSettings,
  query: string,
  count: number,
  signal: AbortSignal,
  fetchImpl: typeof fetch,
): Promise<WebSearchResult[]> {
  if (!settings.apiKey)
    throw new SearchServiceError('access', '尚未配置 Tavily API Key：请到 设置 → 联网 填写');
  const response = await fetchImpl('https://api.tavily.com/search', {
    method: 'POST',
    signal,
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + settings.apiKey },
    body: JSON.stringify({ query, max_results: count, search_depth: 'basic' }),
  });
  if (!response.ok) throw endpointFailure('tavily', response.status);
  let data: { results?: Array<{ title?: string; url?: string; content?: string }> };
  try {
    data = (await response.json()) as { results?: Array<{ title?: string; url?: string; content?: string }> };
  } catch {
    throw new SearchServiceError('invalid', '搜索服务返回了无效 JSON');
  }
  return (data.results ?? [])
    .map(cleanResult)
    .filter((item): item is WebSearchResult => Boolean(item))
    .slice(0, count);
}

async function searchBrave(
  settings: WebSettings,
  query: string,
  count: number,
  signal: AbortSignal,
  fetchImpl: typeof fetch,
): Promise<WebSearchResult[]> {
  if (!settings.apiKey)
    throw new SearchServiceError('access', '尚未配置 Brave Search API Key：请到 设置 → 联网 填写');
  const response = await fetchImpl(
    'https://api.search.brave.com/res/v1/web/search?q=' + encodeURIComponent(query) + '&count=' + count,
    {
      signal,
      headers: { accept: 'application/json', 'x-subscription-token': settings.apiKey },
    },
  );
  if (!response.ok) throw endpointFailure('brave', response.status);
  let data: { web?: { results?: Array<{ title?: string; url?: string; description?: string }> } };
  try {
    data = (await response.json()) as {
      web?: { results?: Array<{ title?: string; url?: string; description?: string }> };
    };
  } catch {
    throw new SearchServiceError('invalid', '搜索服务返回了无效 JSON');
  }
  return (data.web?.results ?? [])
    .map(cleanResult)
    .filter((item): item is WebSearchResult => Boolean(item))
    .slice(0, count);
}

/** 调用配置的搜索服务。DuckDuckGo 无需 Key；Tavily / Brave 需要 API Key。 */
export async function searchWeb(
  settings: WebSettings,
  query: string,
  count: number,
  signal?: AbortSignal,
  fetchImpl: typeof fetch = fetch,
): Promise<WebSearchOutcome> {
  const timeout = AbortSignal.timeout(SEARCH_TIMEOUT_MS);
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const transport = respectRetryAfter(settings, fetchImpl);
  let results: WebSearchResult[];
  try {
    results =
      settings.provider === 'tavily'
        ? await searchTavily(settings, query, count, combined, transport)
        : settings.provider === 'brave'
          ? await searchBrave(settings, query, count, combined, transport)
          : await searchDuckDuckGo(query, count, combined, transport);
  } catch (error) {
    if (signal?.aborted) throw new Error('搜索已取消');
    if (timeout.aborted) throw new SearchServiceError('unavailable', '搜索超时');
    throw error instanceof Error ? error : new Error(String(error));
  }
  return { query, provider: settings.provider, results };
}
