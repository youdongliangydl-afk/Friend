import { useId, useState } from 'react';
import { type View } from '../shared';
import { contextKeys } from '../context-usage';
import { cachePercentText, tokenPercentText } from './SessionMetrics';

const labels = {
  messages: '消息', tools: '工具', skills: '技能', system: '系统提示词', memory: '记忆', other: '其他',
};

type Usage = View['contextUsage'];

// Use the complement of the displayed occupancy for available space, so
// an exact half cannot round both numbers up. Token counts stay unrounded.
function windowPercent(used: number, limit: number, remaining = false) {
  const size = BigInt(limit);
  const rounded = (BigInt(used) * 100n + size / 2n) / size;
  if (used > limit) {
    if (remaining) return '0%';
    return rounded === 100n ? '>100%' : rounded + '%';
  }
  if (rounded === 0n && used > 0) return remaining ? '>99%' : '<1%';
  if (rounded === 100n && used < limit) return remaining ? '<1%' : '>99%';
  return (remaining ? 100n - rounded : rounded) + '%';
}

function tokens(count: number) {
  return count.toLocaleString('en-US');
}

export function contextReadings(usage: Usage) {
  const window = usage?.window;
  const used = window && Number.isSafeInteger(window.tokens) && window.tokens >= 0 &&
    Number.isSafeInteger(window.limit) && window.limit > 0 ? window.tokens / window.limit : undefined;
  return {
    fraction: used === undefined ? undefined : Math.min(1, used),
    context: window && used !== undefined ? windowPercent(window.tokens, window.limit) : '未知',
    hit: cachePercentText(usage?.cache, 'fixed') ?? '未知',
  };
}

export function ContextDetails({ usage, fullWindow = false }: { usage: Usage; fullWindow?: boolean }) {
  const [expanded, expand] = useState(true);
  const id = useId();
  const { context, fraction, hit } = contextReadings(usage);
  const window = fraction === undefined ? undefined : usage?.window;
  const parts = window?.parts;
  const remaining = window && Math.max(0, window.limit - window.tokens);
  const available = window && windowPercent(window.tokens, window.limit, true);
  const used = window && <small className="cu-used">已用 {tokens(window.tokens)} / {tokens(window.limit)} Token</small>;
  return (
    <>
      {fullWindow ? (
        <div className="cu-summary">
          <strong>{window && remaining !== undefined ? '还剩 ' + available + ' 可用' : '上下文用量未知'}</strong>
          {used}
        </div>
      ) : <button type="button" className="cu-heading" aria-expanded={expanded} aria-controls={id}
        onClick={() => expand(!expanded)}>
        上下文窗口
        <span>{context}</span>
        <svg viewBox="0 0 14 14" width="14" height="14" aria-hidden="true">
          <path d="M3 9l4-4 4 4" fill="none" stroke="currentColor" strokeWidth="1.3"
            strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      </button>}
      {!fullWindow && <p className="cu-available">
        {window && remaining !== undefined
          ? '还剩 ' + available + ' 可用 · ' + tokens(remaining) + ' Token'
          : '可用空间未知'}
      </p>}
      <div className="cu-track" aria-hidden="true">
        {fraction !== undefined && (
          <div className="cu-fill" style={{ width: fraction * 100 + '%' }}>
            {parts && contextKeys.map(key => parts[key] > 0 &&
              <i key={key} data-category={key} style={{ flexGrow: parts[key] }} />)}
          </div>
        )}
      </div>
      <div id={id} hidden={!expanded}>
        <dl className="cu-list">
          {fullWindow && window && !parts && <div><dt><i data-category="total" />已用空间</dt><dd>{context}</dd></div>}
          {(!fullWindow || parts) && contextKeys.map(key => {
            const count = parts?.[key];
            const base = fullWindow ? window?.limit : window?.tokens;
            const share = base && count !== undefined
              ? tokenPercentText(count, base, fullWindow ? 'compact' : 'fixed') : undefined;
            return (
              <div key={key} title={count !== undefined ? '≈ ' + tokens(count) + ' Token' : undefined}>
                <dt><i data-category={key} />{labels[key]}</dt>
                <dd>{share ?? '未知'}</dd>
              </div>
            );
          })}
          {fullWindow && window && remaining !== undefined && <div>
            <dt><i data-category="remaining" />可用空间</dt><dd>{available}</dd>
          </div>}
        </dl>
        {!fullWindow && used}
      </div>
      <div className="cu-cache">
        <span>缓存命中率</span>
        <span>{hit}</span>
      </div>
    </>
  );
}
