import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { DEFAULT_FETCH_CHARS, MAX_FETCH_CHARS, MAX_WEB_URL, MIN_FETCH_CHARS, type WebFetchOutcome } from './types';

const MAX_BODY_BYTES = 2 * 1024 * 1024;
const MAX_REDIRECTS = 5;
const FETCH_TIMEOUT_MS = 20_000;
const USER_AGENT = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Friend/0.6 Safari/537.36';

/** 内网、本机、链路本地、CGNAT 与保留地址一律拒绝。 */
export function isPrivateAddress(address: string): boolean {
  if (isIP(address) === 4) {
    const [a, b] = address.split('.').map(Number);
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    if (a === 198 && (b === 18 || b === 19)) return true;
    if (a >= 224) return true;
    return false;
  }
  if (isIP(address) === 6) {
    const lower = address.toLowerCase();
    if (lower === '::' || lower === '::1') return true;
    if (/^f[cd]/.test(lower) || /^fe[89ab]/.test(lower)) return true;
    const mapped = lower.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (mapped) return isPrivateAddress(mapped[1]);
    return false;
  }
  return true;
}

export function parseWebUrl(value: string): URL {
  const text = value.trim();
  if (!text || text.length > MAX_WEB_URL || /[\s\0]/.test(text)) throw new Error('链接不合法');
  let url: URL;
  try { url = new URL(/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(text) ? text : 'https://' + text); } catch { throw new Error('链接不合法'); }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('只支持 http 或 https 链接');
  if (url.username || url.password) throw new Error('链接不能包含用户名或密码');
  url.hash = '';
  return url;
}

type LookupFn = typeof lookup;

export async function assertPublicUrl(url: URL, lookupFn: LookupFn = lookup): Promise<void> {
  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (!host) throw new Error('链接缺少主机名');
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal') || host.endsWith('.home.arpa')) {
    throw new Error('不能读取本机或内网地址');
  }
  if (isIP(host)) {
    if (isPrivateAddress(host)) throw new Error('不能读取本机或内网地址');
    return;
  }
  let addresses: Array<{ address: string }>;
  try { addresses = await lookupFn(host, { all: true, verbatim: true }); } catch { throw new Error('无法解析域名：' + host); }
  if (!addresses.length || addresses.some(item => isPrivateAddress(item.address))) throw new Error('不能读取本机或内网地址');
}

export function decodeEntities(text: string): string {
  return text
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex: string) => String.fromCodePoint(Number.parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec: string) => String.fromCodePoint(Number.parseInt(dec, 10)))
    .replace(/&nbsp;/gi, ' ').replace(/&amp;/gi, '&').replace(/&lt;/gi, '<').replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"').replace(/&apos;|&#39;/gi, "'").replace(/&mdash;/gi, '—').replace(/&ndash;/gi, '–')
    .replace(/&hellip;/gi, '…').replace(/&rsquo;|&lsquo;/gi, "'").replace(/&ldquo;|&rdquo;/gi, '"');
}

export function stripTags(html: string): string {
  return decodeEntities(html.replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim();
}

/** 把 HTML 转成可读纯文本：去掉脚本 / 样式 / 注释，块级元素换行，压缩空白。 */
export function htmlToText(html: string): { title: string; text: string } {
  const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const title = titleMatch ? stripTags(titleMatch[1]).slice(0, 200) : '';
  let body = html
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style|noscript|svg|template|iframe|canvas|head)[^>]*>[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|section|article|header|footer|li|tr|h[1-6]|blockquote|pre|table|ul|ol|dd|dt)>/gi, '\n')
    .replace(/<li[^>]*>/gi, '\n- ')
    .replace(/<[^>]+>/g, ' ');
  body = decodeEntities(body)
    .replace(/[ \t\u00a0]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return { title, text: body };
}

async function readBounded(response: Response, limit: number): Promise<{ text: string; truncated: boolean }> {
  if (!response.body) return { text: '', truncated: false };
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  let truncated = false;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value) continue;
      if (size + value.byteLength > limit) {
        chunks.push(value.subarray(0, Math.max(0, limit - size)));
        size = limit;
        truncated = true;
        await reader.cancel().catch(() => {});
        break;
      }
      chunks.push(value);
      size += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
  return { text: Buffer.concat(chunks.map(chunk => Buffer.from(chunk))).toString('utf8'), truncated };
}

/** 读取一个公网网页并转换为纯文本。重定向逐跳校验，拒绝内网 / 本机地址。 */
export async function fetchWebPage(rawUrl: string, maxChars = DEFAULT_FETCH_CHARS, signal?: AbortSignal,
  options: { fetch?: typeof fetch; lookup?: LookupFn } = {}): Promise<WebFetchOutcome> {
  const doFetch = options.fetch ?? fetch;
  const doLookup = options.lookup ?? lookup;
  const limit = Math.min(MAX_FETCH_CHARS, Math.max(MIN_FETCH_CHARS, Math.floor(maxChars)));
  let current = parseWebUrl(rawUrl);
  const timeout = AbortSignal.timeout(FETCH_TIMEOUT_MS);
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    await assertPublicUrl(current, doLookup);
    let response: Response;
    try {
      response = await doFetch(current, {
        redirect: 'manual', signal: combined,
        headers: { 'user-agent': USER_AGENT, accept: 'text/html,application/xhtml+xml,text/plain;q=0.9,application/json;q=0.8,*/*;q=0.5', 'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8' },
      });
    } catch (error) {
      if (signal?.aborted) throw new Error('网页读取已取消');
      if (timeout.aborted) throw new Error('网页读取超时');
      throw new Error('无法访问该网页：' + (error instanceof Error ? error.message : String(error)));
    }
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location');
      void response.body?.cancel().catch(() => {});
      if (!location) throw new Error('网页返回 HTTP ' + response.status + ' 但没有跳转地址');
      if (hop === MAX_REDIRECTS) throw new Error('重定向次数过多');
      let next: URL;
      try { next = new URL(location, current); } catch { throw new Error('跳转地址不合法'); }
      if (next.protocol !== 'http:' && next.protocol !== 'https:') throw new Error('跳转地址只支持 http 或 https');
      next.hash = '';
      current = next;
      continue;
    }
    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      throw new Error('网页返回 HTTP ' + response.status);
    }
    const contentType = (response.headers.get('content-type') ?? 'text/html').split(';')[0].trim().toLowerCase();
    const textish = contentType.startsWith('text/') || contentType === 'application/json' || contentType === 'application/xml' || contentType === 'application/xhtml+xml' || contentType === 'application/rss+xml';
    if (!textish) {
      void response.body?.cancel().catch(() => {});
      throw new Error('不支持的内容类型：' + contentType + '（只能读取文本、HTML 或 JSON）');
    }
    const { text: raw, truncated: bodyTruncated } = await readBounded(response, MAX_BODY_BYTES);
    const isHtml = contentType === 'text/html' || contentType === 'application/xhtml+xml' || /^\s*<(!doctype|html)/i.test(raw);
    const { title, text } = isHtml ? htmlToText(raw) : { title: '', text: raw.replace(/\r\n/g, '\n').trim() };
    const truncated = text.length > limit || bodyTruncated;
    const sliced = text.slice(0, limit);
    return { url: rawUrl, finalUrl: current.href, httpStatus: response.status, title: title || current.hostname, contentType, text: sliced, truncated, chars: sliced.length };
  }
  throw new Error('重定向次数过多');
}
