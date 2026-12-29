import { useId, useState } from 'react';
import type { View } from '../shared';
import { contextKeys } from '../context-usage';
import { cachePercentText, percentText } from './SessionMetrics';

const labels = {
  messages: '消息', tools: '工具', skills: '技能', system: '系统提示词', memory: '记忆', other: '其他',
};

type Usage = View['contextUsage'];

function percent(fraction?: number) {
  if (fraction === undefined) return '未知';
  const rounded = Math.round(fraction * 100);
  if (rounded === 0 && fraction > 0) return '<1%';
  if (rounded === 100 && fraction < 1) return '>99%';
  if (rounded === 100 && fraction > 1) return '>100%';
  return rounded + '%';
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
    context: percent(used),
    hit: cachePercentText(usage?.cache, 'fixed') ?? '未知',
  };
}

export function ContextDetails({ usage, fullWindow = false }: { usage: Usage; fullWindow?: boolean }) {
  const [expanded, expand] = useState(true);
  const id = useId();
  const { context, fraction, hit } = contextReadings(usage);
  const window = fraction === undefined ? undefined : usage?.window;
  const cache = hit === '未知' ? undefined : usage?.cache;
  const parts = window?.parts;
  const remaining = window && Math.max(0, window.limit - window.tokens);
  const source = window ? `最近一次请求及回复 · ${tokens(window.tokens)} / ${tokens(window.limit)} Token` :
    '尚无当前窗口的用量回执';
  const cacheSource = cache
    ? `本会话主模型已报告 ${cache.samples} 次，读取 ${tokens(cache.read)} / 输入 ${tokens(cache.input)} Token`
    : '主模型尚未提供有效缓存读数';
  return (
    <>
      {fullWindow ? (
        <div className="cu-summary">
          <strong>{window && remaining !== undefined ? '还剩 ' + percent(remaining / window.limit) + ' 可用' : '上下文用量未知'}</strong>
          <small>{source}</small>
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
          ? '还剩 ' + percent(remaining / window.limit) + ' 可用 · ' + tokens(remaining) + ' Token'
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
            const share = base && count !== undefined ? count / base : undefined;
            return (
              <div key={key} title={count !== undefined ? '本地估算约 ' + tokens(count) + ' Token' : undefined}>
                <dt><i data-category={key} />{labels[key]}</dt>
                <dd>{share === undefined ? '未知' : fullWindow ? percentText(100 * share) : (100 * share).toFixed(1) + '%'}</dd>
              </div>
            );
          })}
          {fullWindow && window && remaining !== undefined && <div>
            <dt><i data-category="remaining" />可用空间</dt><dd>{percent(remaining / window.limit)}</dd>
          </div>}
        </dl>
        {fullWindow
          ? window && <div className="cu-source">{parts ? '分项为本地估算，占比按整个窗口计算' : '本次没有分类估算'}</div>
          : <div className="cu-source">{source}{parts && ' · 分项为本地估算'}</div>}
      </div>
      <div className="cu-cache" title={cacheSource} aria-description={cacheSource}>
        <span>缓存命中率</span>
        <span>{hit}</span>
      </div>
      {!!cache?.missing && <div className="cu-source">仅统计主模型已报告的 {cache.samples} 次请求</div>}
    </>
  );
}
