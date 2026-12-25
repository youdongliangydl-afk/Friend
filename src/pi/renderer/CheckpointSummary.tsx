import { useEffect, useMemo, useRef, useState } from 'react';
import type { Message } from '../shared';
import { parseCheckpoint, validPath, type Scalar, type CheckpointItem } from '../ptc-receipt';
import './checkpoint-summary.css';

function resultText(item: Extract<CheckpointItem, { ok: true }>, literals: string[] | undefined): string {
  if ('hits' in item) return `计数 ${item.hits}${literals ? ` · ${literals[0]}` : ''}`;
  if ('counts' in item) {
    return item.counts
      .map((count, index) => (literals ? `${literals[index]}：${count}` : `计数 ${index + 1}：${count}`))
      .join(' · ');
  }
  const notes = [`字段 ${Object.keys(item.value).length} 个`];
  if (item.missing?.length) notes.push(`缺失 ${item.missing.length} 个`);
  if (item.truncated?.length) notes.push(`截断 ${item.truncated.length} 个`);
  return notes.join(' · ');
}

const INITIAL_ITEMS = 24;
const ITEM_PAGE_SIZE = 24;
type ExtractedItem = Extract<CheckpointItem, { value: Record<string, Scalar> }>;

function scalarText(value: Scalar): string {
  return typeof value === 'string' ? JSON.stringify(value) : String(value);
}

function JsonFields({ item }: { item: ExtractedItem }) {
  const [expanded, setExpanded] = useState(false);
  return (
    <details className="pi-checkpoint-fields" onToggle={(event) => setExpanded(event.currentTarget.open)}>
      <summary title="展开查看实际提取的 JSON 字段">
        <span className="pi-checkpoint-result">
          {resultText(item, undefined)}
          {item.cached ? ' · 已复用' : ''}
        </span>
      </summary>
      {expanded && (
        <dl className="pi-checkpoint-field-values">
          {Object.entries(item.value).map(([name, value]) => {
            const missing = item.missing?.includes(name) ?? false;
            const truncated = item.truncated?.includes(name) ?? false;
            return (
              <div key={name}>
                <dt>
                  <code className="pi-checkpoint-field-name">{name}</code>
                </dt>
                <dd>
                  <code className="pi-checkpoint-field-value">{scalarText(value)}</code>
                  <span className="pi-checkpoint-field-flags">
                    {missing ? (
                      <span className="pi-checkpoint-field-flag is-missing">缺失 · null 为占位值</span>
                    ) : value === null ? (
                      <span className="pi-checkpoint-field-flag">JSON null</span>
                    ) : null}
                    {truncated && (
                      <span
                        className="pi-checkpoint-field-flag is-truncated"
                        title="仅显示提取值的前 500 个字符"
                      >
                        已截断
                      </span>
                    )}
                  </span>
                </dd>
              </div>
            );
          })}
        </dl>
      )}
    </details>
  );
}

export function CheckpointSummary({
  message,
  onRetry,
}: {
  message: Message;
  onRetry?: (paths: string[]) => void;
}) {
  const result = useMemo(
    () => parseCheckpoint(message),
    [message.role, message.tool, message.error, message.running, message.text],
  );
  const [failuresOnly, setFailuresOnly] = useState(false);
  const [itemLimit, setItemLimit] = useState(INITIAL_ITEMS);
  const [copyStatus, setCopyStatus] = useState<'idle' | 'copying' | 'copied' | 'failed'>('idle');
  const copyOperation = useRef(0);
  useEffect(() => {
    copyOperation.current++;
    setFailuresOnly(false);
    setItemLimit(INITIAL_ITEMS);
    setCopyStatus('idle');
  }, [message.id, message.text]);
  if (!result) return null;
  const failures = result.items.filter((item): item is Extract<CheckpointItem, { ok: false }> => !item.ok);
  const retryPaths = failures.filter((item) => validPath(item.path)).map((item) => item.path);
  const matchingItems = failuresOnly ? failures : result.items;
  const totals = result.totals;
  const columns = !totals ? [] : 'counts' in totals
    ? totals.counts.map((sum, index) => [result.countedLiterals?.[index], sum] as const)
    : Object.entries(totals.fields);
  const visibleItems = matchingItems.slice(0, itemLimit);
  const remainingItems = matchingItems.length - visibleItems.length;
  async function copyFailures() {
    if (!failures.length || copyStatus === 'copying') return;
    setCopyStatus('copying');
    const operation = ++copyOperation.current;
    try {
      if (!navigator.clipboard) throw new Error('clipboard unavailable');
      await navigator.clipboard.writeText(failures.map((item) => item.path).join('\n'));
      if (operation === copyOperation.current) setCopyStatus('copied');
    } catch {
      if (operation === copyOperation.current) setCopyStatus('failed');
    }
  }
  return (
    <details className="pi-checkpoint-summary">
      <summary>
        <strong>批量读取</strong>
        <span className="pi-checkpoint-success">成功 {result.succeeded}</span>
        <span className={result.failed ? 'pi-checkpoint-failed' : undefined}>失败 {result.failed}</span>
        <span>复用 {result.cached}</span>
        {failures.length > 0 && (
          <span className="pi-checkpoint-copy">
            <button
              type="button"
              disabled={copyStatus === 'copying'}
              aria-label="复制失败路径清单"
              title="仅复制失败路径，每行一个"
              onClick={(event) => {
                event.preventDefault();
                event.stopPropagation();
                void copyFailures();
              }}
            >
              {copyStatus === 'copying'
                ? '复制中…'
                : copyStatus === 'copied'
                  ? '已复制'
                  : copyStatus === 'failed'
                    ? '复制失败'
                    : '复制失败清单'}
            </button>
            <span className="pi-checkpoint-copy-status" role="status" aria-live="polite">
              {copyStatus === 'copied' ? '失败路径已复制' : copyStatus === 'failed' ? '无法复制失败路径' : ''}
            </span>
          </span>
        )}
      </summary>
      <div className="pi-checkpoint-body">
        {result.relatedCount && (
          <small className="pi-checkpoint-hint">
            原词包含引号，命中 0 次。另一个检索词「{result.relatedCount.literal}」在相同文件版本的缓存中合计
            {result.relatedCount.hits.reduce((sum, hits) => sum + hits, 0)} 次，未计入本批。
          </small>
        )}
        {!!columns.length && (
          <div className="pi-checkpoint-totals">
            <strong>合计</strong>
            {columns.map(([label, sum]) => <span key={label}>{label} <b>{sum}</b></span>)}
          </div>
        )}
        {failures.length > 0 && (
          <div className="pi-checkpoint-filter">
            <button
              type="button"
              aria-pressed={failuresOnly}
              onClick={() => {
                setFailuresOnly((value) => !value);
                setItemLimit(INITIAL_ITEMS);
              }}
            >
              {failuresOnly ? '显示全部路径' : `仅看失败 · ${failures.length}`}
            </button>
            {onRetry && (
              <button
                type="button"
                className="pi-checkpoint-retry"
                disabled={retryPaths.length === 0}
                title={retryPaths.length ? '只重新读取上次失败的文件，保留原始回执' : '没有可重试的安全路径'}
                onClick={() => {
                  if (retryPaths.length) onRetry(retryPaths);
                }}
              >
                重试失败项{retryPaths.length ? ` · ${retryPaths.length}` : ''}
              </button>
            )}
          </div>
        )}
        <ol className="pi-checkpoint-items">
          {visibleItems.map((item, index) => (
            <li key={`${index}:${item.path}`} className={item.ok ? undefined : 'is-failed'}>
              <code className="pi-checkpoint-path" title={item.path}>
                {item.path}
              </code>
              {item.ok && 'value' in item ? (
                <JsonFields item={item} />
              ) : (
                <span className="pi-checkpoint-result">
                  {item.ok
                    ? `${resultText(item, result.countedLiterals)}${item.cached ? ' · 已复用' : ''}`
                    : validPath(item.path)
                      ? '读取失败'
                      : '读取失败 · 不可重试'}
                </span>
              )}
              {!item.ok && <p className="pi-checkpoint-error">{item.error}</p>}
            </li>
          ))}
        </ol>
        {remainingItems > 0 && (
          <button
            type="button"
            className="pi-checkpoint-more"
            onClick={() => setItemLimit((limit) => limit + ITEM_PAGE_SIZE)}
          >
            显示更多路径 · 剩余 {remainingItems}
          </button>
        )}
        <small className="pi-checkpoint-elapsed">本批耗时 {result.elapsedMs} ms</small>
      </div>
    </details>
  );
}
