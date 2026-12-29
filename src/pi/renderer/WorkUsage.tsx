import { useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import type { SessionMetrics, View } from '../shared';
import { compactTokens, DatabaseIcon, GaugeIcon, cachePercentText, cacheScope, speedText } from './SessionMetrics';
import './work-usage.css';

type Cache = { read: number; input: number; samples: number; missing: number };
type Reading = 'time' | 'tokens';

function nonnegative(value?: number) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}
function tokens(value?: number) {
  return value !== undefined && value >= 0 && Number.isSafeInteger(value) ? value.toLocaleString('en-US') + ' tok' : '未报告';
}
export function timeText(ms?: number) {
  if (ms === undefined || nonnegative(ms) === undefined) return '未记录';
  if (ms < 1000) return Math.ceil(ms) + ' 毫秒';
  if (ms < 59950) return Math.round(ms / 100) / 10 + ' 秒';
  const seconds = Math.round(ms / 1000);
  return Math.floor(seconds / 60) + ' 分 ' + seconds % 60 + ' 秒';
}

function readings(metrics: SessionMetrics, cache?: Cache) {
  const counts = [
    nonnegative(metrics.rounds) !== undefined && metrics.rounds + ' 轮',
    nonnegative(metrics.steps) !== undefined && metrics.steps + ' 步',
  ].filter(Boolean).join(' ');
  const rate = nonnegative(metrics.tokensPerSecond);
  const speed = rate !== undefined ? speedText(rate) + ' tok/s' : undefined;
  const cacheRate = cachePercentText(cache);
  const total = Number.isSafeInteger(metrics.total) ? nonnegative(metrics.total) : undefined;
  return { counts, speed, cacheRate, total };
}

export function WorkUsage({ view }: { view: View & { contextUsage?: { cache?: Cache } } }) {
  const [active, setActive] = useState<Reading>();
  const [pinned, setPinned] = useState<Reading>();
  const current = active ?? pinned;
  const { metrics: m = {} } = view;
  const cache = view.contextUsage?.cache;
  const root = useRef<HTMLDivElement>(null);
  const panel = useRef<HTMLElement>(null);
  const uid = useId();
  const { counts, speed, cacheRate, total } = readings(m, cache);
  const elapsed = view.session.status === 'idle' && nonnegative(m.turnMs) !== undefined
    ? '本轮用时 ' + timeText(m.turnMs) : undefined;
  const showTime = !!(counts || elapsed || speed);
  const showTokens = total !== undefined || !!cacheRate || !!m.missingTotals;
  const amount = total === undefined ? '用量未知' : (m.missingTotals ? '已核实 ' : '') + compactTokens(total) + ' tok';
  const heading = m.missingTotals ? '会话已核实 Token 用量' : '会话累计 Token 用量';
  const visible = current && (current === 'time' ? showTime : showTokens) ? current : undefined;

  useLayoutEffect(() => {
    const box = panel.current, host = root.current;
    if (!visible || !box || !host) return;
    const button = host.querySelector<HTMLButtonElement>('[data-reading="' + visible + '"]');
    if (!button) return;
    const fit = () => {
      const rect = button.getBoundingClientRect();
      box.style.left = Math.max(8, Math.min(innerWidth - box.offsetWidth - 8, rect.left)) + 'px';
      const below = rect.top < box.offsetHeight + 14 && innerHeight - rect.bottom > rect.top;
      // Keep the popup touching its trigger so a pointer can reach it without dismissing it.
      const top = below ? rect.bottom : rect.top - box.offsetHeight;
      box.style.top = Math.max(8, Math.min(innerHeight - box.offsetHeight - 8, top)) + 'px';
    };
    const close = () => { setActive(undefined); setPinned(undefined); };
    const outside = (event: Event) => { if (!event.composedPath().includes(host)) close(); };
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.isComposing) {
        close();
        event.preventDefault();
        event.stopPropagation();
      }
    };
    box.showPopover();
    fit();
    const resize = new ResizeObserver(fit);
    resize.observe(host);
    resize.observe(box);
    window.addEventListener('resize', fit);
    document.addEventListener('scroll', fit, true);
    document.addEventListener('pointerdown', outside, true);
    document.addEventListener('focusin', outside, true);
    document.addEventListener('keydown', escape, true);
    return () => {
      resize.disconnect();
      window.removeEventListener('resize', fit);
      document.removeEventListener('scroll', fit, true);
      document.removeEventListener('pointerdown', outside, true);
      document.removeEventListener('focusin', outside, true);
      document.removeEventListener('keydown', escape, true);
      if (box.matches(':popover-open')) box.hidePopover();
    };
  }, [visible]);

  if (!showTime && !showTokens) return null;
  function target(kind: Reading, label: string, content: ReactNode) {
    return (
      <button type="button" data-reading={kind} aria-label={label}
        aria-expanded={visible === kind} aria-describedby={visible === kind ? uid : undefined}
        onPointerEnter={e => { if (e.pointerType === 'mouse') setActive(kind); }}
        onFocus={e => { if (e.currentTarget.matches(':focus-visible')) setActive(kind); }}
        onBlur={() => setActive(undefined)}
        onClick={() => {
          setActive(undefined);
          setPinned(pinned === kind ? undefined : kind);
        }}>
        {content}
      </button>
    );
  }

  return (
    <div ref={root} className="work-usage" role="group" aria-label="运行统计"
      onPointerLeave={() => setActive(undefined)}>
      {showTime && target('time', ['会话统计', elapsed, counts, speed].filter(Boolean).join(' · '), <>
        <GaugeIcon />
        <span>{elapsed || counts || speed}</span>
        {elapsed && counts && <span className="usage-counts">· {counts}</span>}
        {speed && (elapsed || counts) && <span className="usage-rate">· {speed}</span>}
      </>)}
      {showTokens && target('tokens', [heading, tokens(total), m.missingTotals && m.missingTotals + ' 次总量未知',
        cacheRate ? '当前分支主模型缓存命中率 ' + cacheRate : m.missingCache && '当前分支主模型缓存命中率未知']
        .filter(Boolean).join(' · '), <>
        <DatabaseIcon />
        <span>{amount}</span>
        {cacheRate && <span className="usage-cache">· 缓存命中 {cacheRate}</span>}
      </>)}
      {visible && (
        <section ref={panel} popover="manual" id={uid} role="tooltip" className="work-usage-card">
          {visible === 'time' ? <>
            <header><GaugeIcon />会话统计<b>{counts}</b></header>
            {elapsed && <div>本轮用时<b>{timeText(m.turnMs)}</b></div>}
            <div>模型用时<b>{timeText(m.modelMs)}</b></div>
            <div>工具调用用时<b>{timeText(m.toolMs)}</b></div>
            <div title="首次输出片段，包括思考、正文或工具参数">首 token 平均（TTFT）<b>{timeText(m.firstOutputAverageMs)}</b></div>
            <div title="按已计时的输出词元计算，未记录首片段时使用请求总时长">输出速度（TPS）<b>{speed || '未记录'}</b></div>
            <small>当前分支已记录的用时。工具并行时分别累计。</small>
          </> : <>
            <header><DatabaseIcon />{heading}<b>{tokens(total)}</b></header>
            {total !== undefined && <>
              <div>{m.combinedInput !== undefined ? '输入合计' : m.cacheReadTotal || m.cacheWriteTotal ? '未缓存输入' : '输入'}
                <b>{tokens(m.combinedInput ?? m.uncachedTotal)}</b></div>
              <div>缓存读取<b>{m.combinedInput !== undefined ? '未完整报告' : tokens(m.cacheReadTotal)}</b></div>
              {!!m.cacheWriteTotal && <div>缓存写入<b>{tokens(m.cacheWriteTotal)}</b></div>}
              <div>输出<b>{tokens(m.outputTotal)}</b></div>
            </>}
            {!!m.missingTotals && <small>{m.missingTotals} 次请求的计数缺失或矛盾，未计入总量。</small>}
            <small>会话累计用量包含已记录的工具和压缩请求。</small>
            <div>当前主模型缓存命中率<b>{cacheRate || '未报告'}</b></div>
            {cacheRate && cache && <small>
              {cacheScope}。读取 {tokens(cache.read)} / 输入 {tokens(cache.input)}。
              {!!cache.missing && <>命中率仅统计已报告的 {cache.samples} 次主模型请求。</>}
            </small>}
          </>}
        </section>
      )}
    </div>
  );
}
