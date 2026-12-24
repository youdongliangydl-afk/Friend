import { useEffect, useMemo, useState } from 'react';
import { Icon } from '../../renderer/Icons';
import type { Message, SearchAttempt, SearchAttemptSource } from '../shared';

interface CitationEntry {
  url: string;
  title: string;
  /** Only successful fetch_url or browser reads with actual content count as read. */
  read: boolean;
  partial: boolean;
}

// Exact-URL dedupe: complete reads, truncated reads, then search candidates.
// A later or earlier complete read always replaces a partial read's title and state.
export function collectCitations(messages: readonly Message[]): CitationEntry[] {
  const byUrl = new Map<string, CitationEntry>();
  for (const message of messages) {
    if (
      message.role !== 'tool' ||
      message.error ||
      message.failureKind ||
      (message.httpStatus !== undefined && (message.httpStatus < 200 || message.httpStatus >= 300)) ||
      (message.outcome !== undefined && message.outcome !== 'ok') ||
      message.emptyFailure ||
      message.running === true
    )
      continue;
    if (!message.sources?.length) continue;
    let fetched = false;
    if (['fetch_url', 'browser_read', 'browser_open', 'browser_click_link'].includes(message.tool ?? '')) {
      try {
        const receipt = JSON.parse(message.text);
        fetched = typeof receipt?.text === 'string' && !!receipt.text.trim();
      } catch {
        // Older browser integrations exported the body directly.
        fetched = message.tool === 'fetch_url' && !!message.text.trim();
      }
    }
    const rank = fetched ? (message.truncated === true ? 1 : 2) : 0;
    for (const source of message.sources ?? []) {
      if (!source || typeof source.url !== 'string' || !source.url) continue;
      const title = typeof source.title === 'string' ? source.title.trim() : '';
      const existing = byUrl.get(source.url);
      if (!existing) {
        byUrl.set(source.url, { url: source.url, title, read: rank > 0, partial: rank === 1 });
        continue;
      }
      const existingRank = existing.read ? (existing.partial ? 1 : 2) : 0;
      if (rank > existingRank) {
        existing.read = rank > 0;
        existing.partial = rank === 1;
        if (title) existing.title = title;
      } else if (!existing.title && title) {
        existing.title = title;
      }
    }
  }
  return [...byUrl.values()].sort(
    (a, b) => Number(b.read) - Number(a.read) || Number(a.partial) - Number(b.partial),
  );
}

function domainOf(url: string) {
  try {
    return new URL(url).hostname || url;
  } catch {
    return url;
  }
}

function titleForCopy(source: CitationEntry) {
  const title = source.title.replace(/\s+/g, ' ').trim();
  if (title) return title;
  const domain = domainOf(source.url);
  return domain === source.url ? '' : domain;
}

const scopes = [
  { value: 'all', label: '全部来源' },
  { value: 'read', label: '已读取' },
  { value: 'candidate', label: '搜索候选' },
] as const;
type SourceScope = (typeof scopes)[number]['value'];

interface CopyFeedback {
  id: string;
  ok: boolean;
}

function useCopyFeedback() {
  const [feedback, setFeedback] = useState<CopyFeedback | null>(null);
  useEffect(() => {
    if (!feedback) return;
    const timer = setTimeout(() => setFeedback(null), 1800);
    return () => clearTimeout(timer);
  }, [feedback]);
  async function copy(id: string, text: string) {
    setFeedback(null);
    try {
      if (!navigator.clipboard || typeof navigator.clipboard.writeText !== 'function') {
        throw new Error('clipboard unavailable');
      }
      await navigator.clipboard.writeText(text);
      setFeedback({ id, ok: true });
    } catch {
      setFeedback({ id, ok: false });
    }
  }
  function feedbackFor(id: string, okText: string) {
    if (feedback?.id !== id) return { className: 'pi-source-feedback', text: '' };
    return {
      className: 'pi-source-feedback ' + (feedback.ok ? 'is-ok' : 'is-bad'),
      text: feedback.ok ? okText : '复制失败',
    };
  }
  return { copy, feedbackFor };
}

export function Citations({
  messages,
  openUrl,
}: {
  messages: readonly Message[];
  openUrl: (url: string) => void;
}) {
  const sources = useMemo(() => collectCitations(messages), [messages]);
  const [query, setQuery] = useState('');
  const [scope, setScope] = useState<SourceScope>('all');
  const { copy, feedbackFor } = useCopyFeedback();
  const needle = query.trim().toLowerCase();
  const visible = useMemo(
    () =>
      sources.filter((source) => {
        if (scope === 'read' && !source.read) return false;
        if (scope === 'candidate' && source.read) return false;
        if (!needle) return true;
        return [source.title, domainOf(source.url), source.url].some((value) =>
          value.toLowerCase().includes(needle),
        );
      }),
    [sources, scope, needle],
  );
  if (!sources.length) return null;
  const readCount = sources.filter((source) => source.read).length;
  const partialCount = sources.filter((source) => source.partial).length;
  const listText = visible
    .map((source) => {
      const title = titleForCopy(source);
      return title ? `${title}\n${source.url}` : source.url;
    })
    .join('\n\n');
  const listFeedback = feedbackFor('list', '来源清单已复制');
  const clearFilters = () => {
    setQuery('');
    setScope('all');
  };
  return (
    <details className="pi-citations">
      <summary>
        <Icon name="globe" size={14} /> {sources.length} 个来源 · 已读取 {readCount} 页
        {partialCount > 0 && `（其中部分读取 ${partialCount} 页）`}
      </summary>
      <div
        className="pi-citations-body"
        onKeyDown={(event) => {
          if (event.key !== 'Escape' || event.nativeEvent.isComposing || (!query && scope === 'all')) return;
          event.preventDefault();
          event.stopPropagation();
          if (query) {
            setQuery('');
            return;
          }
          if (scope !== 'all') setScope('all');
        }}
      >
        <div className="pi-source-tools">
          <input
            className="pi-source-search"
            type="search"
            aria-label="搜索来源"
            placeholder="搜索标题、域名或 URL"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
          {sources.length > 1 && (
            <div className="pi-source-scopes" role="group" aria-label="来源范围">
              {scopes.map((item) => (
                <button
                  key={item.value}
                  type="button"
                  aria-label={item.label}
                  aria-pressed={scope === item.value}
                  onClick={() => setScope(item.value)}
                >
                  {item.label}
                </button>
              ))}
            </div>
          )}
        </div>
        {visible.length ? (
          <>
            <div className="pi-source-actions">
              <small>
                {visible.length === sources.length
                  ? `共 ${sources.length} 个来源`
                  : `显示 ${visible.length} / ${sources.length} 个来源`}
              </small>
              <button
                type="button"
                className="pi-source-copy-list"
                title="复制来源清单"
                onClick={() => void copy('list', listText)}
              >
                复制来源清单
              </button>
              <span className={listFeedback.className} role="status" aria-live="polite">
                {listFeedback.text}
              </span>
            </div>
            <div className="pi-source-list">
              {visible.map((source) => {
                const id = 'url:' + source.url;
                const rowFeedback = feedbackFor(id, '链接已复制');
                const domain = domainOf(source.url);
                return (
                  <div className="pi-source-row" key={source.url}>
                    <button
                      type="button"
                      className="pi-source"
                      title={source.url}
                      onClick={() => openUrl(source.url)}
                    >
                      <span className="pi-source-title" title={source.title || source.url}>
                        {source.title || source.url}
                      </span>
                      <span className="pi-source-meta">
                        <span className="pi-source-domain" title={domain}>
                          {domain}
                        </span>
                        <small className={'pi-source-state' + (source.read ? ' is-read' : '')}>
                          {source.read ? (source.partial ? '部分读取' : '已读取') : '搜索候选'}
                        </small>
                      </span>
                    </button>
                    <button
                      type="button"
                      className="pi-source-copy"
                      aria-label="复制来源链接"
                      title="复制来源链接"
                      onClick={() => void copy(id, source.url)}
                    >
                      复制链接
                    </button>
                    <span className={rowFeedback.className} role="status" aria-live="polite">
                      {rowFeedback.text}
                    </span>
                  </div>
                );
              })}
            </div>
          </>
        ) : (
          <div className="pi-source-empty" role="status">
            <span>没有匹配的来源</span>
            <button type="button" onClick={clearFilters}>
              清除来源筛选
            </button>
          </div>
        )}
      </div>
    </details>
  );
}

const sourceNames: Record<SearchAttemptSource, string> = {
  crossref: 'Crossref',
  arxiv: 'arXiv',
  arxiv_web: 'arXiv 网页',
};

function attemptLabel(attempt: SearchAttempt) {
  const name = sourceNames[attempt.source];
  if (attempt.state === 'matched') return `${name}已命中`;
  if (attempt.state === 'empty') return `${name}未命中`;
  switch (attempt.reason) {
    case 'verification':
      return `${name}要求验证`;
    case 'rate_limited':
      return `${name}接口限流`;
    case 'unavailable':
      return `${name}暂不可用`;
    case 'access':
      return `${name}访问受限`;
    case 'invalid':
      return `${name}返回异常`;
    default:
      return `${name}检索失败`;
  }
}

// Only a sequence of two or more attempts is worth reporting. Failed attempts are
// described as limits, never as read pages; candidates only count real returned sources.
function fallbackSummary(attempts: readonly SearchAttempt[], candidates: number): string | undefined {
  if (attempts.length < 2) return undefined;
  const last = attempts[attempts.length - 1];
  const earlier = attempts.slice(0, -1);
  const head = earlier.map(attemptLabel).join('，');
  const name = sourceNames[last.source];
  const lead = earlier.some((attempt) => attempt.source !== last.source) ? '已改用' : '随后使用';
  if (last.state === 'matched') {
    return `${head}，${lead} ${name}${candidates > 0 ? ` · ${candidates} 项候选` : ''}`;
  }
  if (last.state === 'empty') return `${head}，${lead} ${name} · 暂无命中`;
  return `${head}，${lead} ${name} 仍失败`;
}

export function SearchFallback({ message }: { message: Message }) {
  const attempts = message.searchAttempts;
  if (!attempts || attempts.length < 2) return null;
  const candidates = new Set(
    (message.sources ?? [])
      .map((source) => (source && typeof source.url === 'string' ? source.url : ''))
      .filter(Boolean),
  ).size;
  const summary = fallbackSummary(attempts, candidates);
  if (!summary) return null;
  const verification = attempts.some(
    (attempt) => attempt.state === 'error' && attempt.reason === 'verification',
  );
  return (
    <div className="pi-search-fallback">
      <small className="pi-net-notice pi-search-fallback-summary" role="status">
        {summary}
      </small>
      {verification && message.error && (
        <small className="pi-search-fallback-note">
          检索服务要求人机验证。请稍后再试，或在联网设置中选择其他服务。
        </small>
      )}
    </div>
  );
}
