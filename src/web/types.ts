/** 联网检索与网页读取：配置、结果类型。 */

export type WebSearchProvider = 'duckduckgo' | 'tavily' | 'brave';

export interface WebSettings {
  provider: WebSearchProvider;
  apiKey?: string;
}

export interface WebSearchResult {
  title: string;
  url: string;
  snippet: string;
}

export interface WebSearchOutcome {
  query: string;
  provider: WebSearchProvider;
  results: WebSearchResult[];
}

export interface WebFetchOutcome {
  httpStatus?: number;
  url: string;
  finalUrl: string;
  title: string;
  contentType: string;
  text: string;
  truncated: boolean;
  chars: number;
}

export interface WebPort {
  search(query: string, count: number, signal?: AbortSignal): Promise<WebSearchOutcome>;
  fetch(url: string, maxChars: number, signal?: AbortSignal): Promise<WebFetchOutcome>;
}

export const MAX_WEB_QUERY = 300;
export const MAX_WEB_COUNT = 10;
export const DEFAULT_WEB_COUNT = 5;
export const MAX_WEB_URL = 2048;
export const MIN_FETCH_CHARS = 1000;
export const MAX_FETCH_CHARS = 50_000;
export const DEFAULT_FETCH_CHARS = 20_000;
