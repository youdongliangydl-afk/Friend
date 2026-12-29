import type { AccountReply, ModelRoute } from './account-contract';
import { parseModelCatalog } from './model-catalog';
import { nativeBaseUrl } from './model-endpoint';
import { withModelProxy } from './model-proxy';

type Item = NonNullable<AccountReply['catalog']>[number];
type JsonObject = Record<string, unknown>;

const OPENAI_BASE = 'https://api.openai.com/v1';
const PLAN_MODELS = OPENAI_BASE + '/models';
const MAX_BYTES = 2 * 1024 * 1024; // 所有分页合计，按实际读取的字节计数。
const MAX_PAGES = 20;

function isObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function unavailable(): AccountReply {
  return { catalog: [], message: '未能取得完整型号目录，可手动填写型号 ID。' };
}

function statusReply(status: number): AccountReply {
  switch (status) {
    case 401:
      return { catalog: [], state: 'expired', message: '凭据已失效，请重新授权。' };
    case 403:
    case 404:
      return { catalog: [], message: '供应商未开放型号目录；这不代表账号不可用，可手动填写型号 ID。' };
    case 429:
      return { catalog: [], state: 'limited', message: '目录请求受到限流，请稍后重试。' };
    default:
      return unavailable();
  }
}

function businessFailure(body: JsonObject): AccountReply | undefined {
  const raw = body['error'];
  const error = isObject(raw) ? raw : {};
  const tags = [
    raw, error['code'], error['type'], error['status'], error['statusCode'],
    body['code'], body['status'], body['statusCode'],
  ].map(v => typeof v === 'string' || typeof v === 'number' ? String(v).toLowerCase() : '');

  if (tags.some(t => ['401', 'unauthenticated', 'invalid_api_key', 'invalid_token',
    'token_expired', 'authentication_error'].includes(t))) return statusReply(401);
  if (tags.some(t => ['403', '404', 'forbidden', 'permission_denied', 'permission_error',
    'not_found', 'not_found_error'].includes(t))) return statusReply(403);
  if (tags.some(t => ['429', 'resource_exhausted', 'rate_limit_exceeded',
    'rate_limit_error', 'too_many_requests'].includes(t))) return statusReply(429);

  const errors = body['errors'];
  const code = body['code'];
  if (
    (Array.isArray(raw) ? raw.length > 0 : Boolean(raw)) ||
    (Array.isArray(errors) && errors.length > 0) ||
    body['success'] === false || body['ok'] === false || body['type'] === 'error' ||
    tags.some(t => t === 'error' || t === 'failed' || /^[45]\d\d$/.test(t)) ||
    ((typeof code === 'string' || typeof code === 'number') &&
      !['0', '200', 'ok', 'success'].includes(String(code).toLowerCase()))
  ) return unavailable();
  return undefined;
}

async function readJson(
  response: Response, budget: { remaining: number }, signal: AbortSignal,
): Promise<unknown> {
  if (Number(response.headers.get('content-length')) > budget.remaining) {
    void response.body?.cancel().catch(() => {});
    return undefined;
  }
  const reader = response.body?.getReader();
  if (!reader) return undefined;

  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener('abort', cancel, { once: true });
  try {
    const decoder = new TextDecoder();
    let text = '';
    for (;;) {
      signal.throwIfAborted();
      const part = await reader.read();
      signal.throwIfAborted();
      if (part.done) break;
      budget.remaining -= part.value.byteLength;
      if (budget.remaining < 0) {
        cancel();
        return undefined;
      }
      text += decoder.decode(part.value, { stream: true });
    }
    try {
      return JSON.parse(text + decoder.decode()) as unknown;
    } catch {
      return undefined;
    }
  } finally {
    signal.removeEventListener('abort', cancel);
    reader.releaseLock();
  }
}

function publicText(apiKey: string, headers: Record<string, string> | undefined) {
  const secrets = new Set<string>();
  for (const value of [apiKey, ...Object.values(headers ?? {})]) {
    const text = value.trim();
    if (!text) continue;
    secrets.add(text);
    const auth = /^(?:Bearer|Basic|Token)\s+(.+)$/i.exec(text);
    if (auth?.[1]) secrets.add(auth[1]);
    // Cookie 或带参数的认证头也可能只回显其中一个值。
    for (const match of text.matchAll(/(?:^|[;,\s])[\w.-]+=(?:"([^"]+)"|([^;,\s]+))/g)) {
      const part = match[1] ?? match[2];
      if (part) secrets.add(part);
    }
  }
  return (v: unknown): v is string => {
    if (typeof v !== 'string' || !v.trim() || v.length > 512 || /[\x00-\x1f\x7f]/.test(v))
      return false;
    if (/\b(?:bearer|basic)\s+\S|(?:authorization|api[-_]?key|access[-_]?token|cookie)\s*[:=]|\bsk-[\w-]{8,}|\bAIza[\w-]{20,}/i.test(v))
      return false;
    for (const secret of secrets) if (v.includes(secret)) return false;
    return true;
  };
}

function publicItem(item: Item, safe: (v: unknown) => v is string): Item | undefined {
  if (!safe(item.id)) return undefined;
  const out: Item = { id: item.id };
  if (safe(item.name)) out.name = item.name;
  for (const key of ['contextWindow', 'maxOutputTokens'] as const) {
    const n = item[key];
    if (typeof n === 'number' && Number.isSafeInteger(n) && n > 0) out[key] = n;
  }
  if (typeof item.supportsImages === 'boolean') out.supportsImages = item.supportsImages;
  if (typeof item.denied === 'boolean') out.denied = item.denied;
  if (Array.isArray(item.reasoningEffortLevels)) {
    const levels = item.reasoningEffortLevels.filter(safe);
    if (levels.length) out.reasoningEffortLevels = levels;
  }
  return out;
}

export async function requestDirectory(
  route: ModelRoute, apiKey: string, headers: Record<string, string> | undefined,
  signal: AbortSignal, proxy: string, fetcher: typeof fetch = fetch, plan = false,
): Promise<AccountReply> {
  if (signal.aborted) return { catalog: [], state: 'cancelled' };
  // 在 URL 归一化前检查；尾斜杠、显式端口和 /responses 均不是套餐路由。
  if (plan && (route.baseUrl !== OPENAI_BASE || route.api !== 'openai-responses'))
    return { catalog: [], message: 'ChatGPT 套餐仅支持标准 OpenAI Responses 路由。' };

  const google = !plan && route.api === 'google-generative-ai';
  const anthropic = !plan && route.api === 'anthropic-messages';
  let endpoint: URL;
  let outgoing: Headers;
  try {
    endpoint = new URL(plan ? PLAN_MODELS :
      nativeBaseUrl(route) + (anthropic ? '/v1/models' : '/models'));
    outgoing = new Headers();
    if (google) outgoing.set('x-goog-api-key', apiKey);
    else if (anthropic && !apiKey.includes('sk-ant-oat')) outgoing.set('x-api-key', apiKey);
    else outgoing.set('Authorization', `Bearer ${apiKey}`);
    if (anthropic) outgoing.set('anthropic-version', '2023-06-01');
    if (!plan) {
      for (const [key, value] of Object.entries(headers ?? {})) outgoing.set(key, value);
    }
  } catch {
    return { catalog: [], message: '目录请求配置无效。' };
  }

  const deadline = AbortSignal.any([signal, AbortSignal.timeout(15_000)]);
  const budget = { remaining: MAX_BYTES };
  const items = new Map<string, Item>();
  const tokens = new Set<string>();
  const safe = publicText(apiKey, headers);
  if (google) endpoint.searchParams.set('pageSize', '1000');

  try {
    const get = withModelProxy(proxy, fetcher);
    for (let page = 0; page < MAX_PAGES; page++) {
      deadline.throwIfAborted();
      const response = await get(new URL(endpoint.href), {
        method: 'GET', headers: outgoing, signal: deadline, redirect: 'manual',
        credentials: 'omit', referrerPolicy: 'no-referrer', cache: 'no-store',
      });
      if (!response.ok || response.redirected) {
        void response.body?.cancel().catch(() => {});
        deadline.throwIfAborted();
        return statusReply(response.status);
      }

      const body = await readJson(response, budget, deadline);
      deadline.throwIfAborted();
      if (!isObject(body)) return unavailable();
      const failure = businessFailure(body);
      if (failure) return failure;

      const rows = body[plan || google ? 'models' : 'data'];
      if (!Array.isArray(rows)) return unavailable();
      const payload = plan ? { models: rows.filter(row=>isObject(row)&&row.visibility==='list'&&safe(row.slug))
        .map(row=>({...row,id:row.slug})) } : body;
      for (const entry of parseModelCatalog(payload)) {
        const item=publicItem(entry,safe);
        if(item) items.set(item.id,item);
      }

      const next = google ? body['nextPageToken'] : undefined;
      if (next == null || next === '') {
        const catalog = [...items.values()];
        return catalog.length ? { catalog } : { catalog, state: 'empty' };
      }
      if (typeof next !== 'string' || tokens.has(next)) return unavailable();
      tokens.add(next);
      endpoint.searchParams.set('pageToken', next);
    }
    return unavailable(); // 不把截断的分页结果当成完整目录。
  } catch {
    if (signal.aborted) return { catalog: [], state: 'cancelled' };
    return { catalog: [], state: 'offline', message: deadline.aborted ? '目录请求超时。' : '无法连接型号目录。' };
  }
}
