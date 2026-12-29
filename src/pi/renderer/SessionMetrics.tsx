import type { ModelUsage, View } from '../shared';

type MetricsStats = NonNullable<View['metrics']> & {
  rounds?: number;
  steps?: number;
  tokensPerSecond?: number;
  cacheHitPercent?: number;
  contextPercent?: number;
};

const isText = (value: string | undefined): value is string => value !== undefined;

const finite = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);

const nonNegative = (value: unknown): number | undefined => (finite(value) && value >= 0 ? value : undefined);

const percentValue = (value: unknown): number | undefined =>
  finite(value) && value >= 0 && value <= 100 ? value : undefined;

function compactNumber(value: number) {
  if (value >= 100) return Math.floor(value).toString();
  const rounded = Math.round(value * 10) / 10;
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1);
}

export function compactTokens(value: number) {
  if (value >= 1_000_000) return compactNumber(value / 1_000_000) + 'M';
  if (value >= 1_000) return compactNumber(value / 1_000) + 'k';
  return Math.round(value).toString();
}

export function percentText(value: number, decimals = 1) {
  const clamped = Math.max(0, Math.min(100, value));
  const scale = 10 ** decimals;
  const rounded = Math.round(clamped * scale) / scale;
  if (clamped > 0 && rounded === 0) return `<${(1 / scale).toFixed(decimals)}%`;
  if (clamped < 100 && rounded === 100) return '>' + (100 - 1 / scale).toFixed(decimals) + '%';
  return (Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(decimals)) + '%';
}

// Round the integer ratio before rendering. Multiplying a floating-point
// percentage can put an exact half on the wrong side of the rounding boundary.
export function tokenPercentText(count: number, total: number, format: 'compact' | 'fixed') {
  if (!tokenCount(count) || !tokenCount(total) || !total) return;
  const input = BigInt(total);
  const tenths = (BigInt(count) * 1000n + input / 2n) / input;
  if (format === 'compact') {
    if (tenths === 0n && count > 0) return '<0.1%';
    if (tenths === 1000n && count < total) return '>99.9%';
    if (tenths === 1000n && count > total) return '>100%';
    if (tenths % 10n === 0n) return tenths / 10n + '%';
  }
  return `${tenths / 10n}.${tenths % 10n}%`;
}

export const cacheScope = '仅统计当前分支中同一主模型和服务的有效回执，按输入 Token 加权';

export function cachePercentText(cache?: NonNullable<View['contextUsage']>['cache'], format: 'compact' | 'fixed' = 'compact') {
  if (!cache || !tokenCount(cache.samples) || !cache.samples || !tokenCount(cache.missing) ||
    !tokenCount(cache.read) || !tokenCount(cache.input) || cache.read > cache.input) return;
  return tokenPercentText(cache.read, cache.input, format);
}

function tokenCount(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0;
}

function requestCacheHitPercent(usage: ModelUsage | undefined): number | undefined {
  if (!usage || ![usage.input, usage.cacheRead, usage.cacheWrite].every(tokenCount)) return undefined;
  const input = usage.input + usage.cacheRead + usage.cacheWrite;
  if (!Number.isSafeInteger(input) || input <= 0 || usage.cacheRead > input) return undefined;
  const percent = (usage.cacheRead * 100) / input;
  return finite(percent) ? Math.min(100, Math.max(0, percent)) : undefined;
}

export function speedText(value: number) {
  const rounded = Math.round(value * 10) / 10;
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1);
}

export function GaugeIcon() {
  return (
    <svg
      className="pi-metrics-icon"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      <path d="M4.5 17a8.5 8.5 0 1 1 15 0M12 13l4-4" />
      <circle cx="12" cy="13" r="1.4" fill="currentColor" stroke="none" />
    </svg>
  );
}

export function DatabaseIcon() {
  return (
    <svg
      className="pi-metrics-icon"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      <ellipse cx="12" cy="6" rx="7" ry="3" />
      <path d="M5 6v6c0 1.66 3.13 3 7 3s7-1.34 7-3V6M5 12v6c0 1.66 3.13 3 7 3s7-1.34 7-3v-6" />
    </svg>
  );
}

function ContextRing({ percent }: { percent: number }) {
  const width = Math.max(0, Math.min(100, percent));
  return (
    <svg
      className="pi-metrics-icon pi-context-ring"
      viewBox="0 0 14 14"
      fill="none"
      aria-hidden="true"
      focusable="false"
    >
      <circle cx="7" cy="7" r="6" stroke="var(--pi-metrics-track, rgba(130,135,145,0.28))" strokeWidth="2" />
      {width > 0 && (
        <circle
          cx="7"
          cy="7"
          r="6"
          stroke="var(--pi-metrics-ink, #828791)"
          strokeWidth="2"
          pathLength="100"
          strokeDasharray={`${width} 100`}
          strokeLinecap="round"
          transform="rotate(-90 7 7)"
        />
      )}
    </svg>
  );
}

export function MetricsInline({
  view,
  showUsage = true,
  showContext = true,
  detail = false,
}: {
  view: View;
  showUsage?: boolean;
  showContext?: boolean;
  detail?: boolean;
}) {
  const metrics: MetricsStats | undefined = view.metrics;
  const rounds = nonNegative(metrics?.rounds);
  const steps = nonNegative(metrics?.steps);
  const rate = nonNegative(metrics?.tokensPerSecond);
  const total = nonNegative(metrics?.total);
  const cacheHit = percentValue(metrics?.cacheHitPercent);
  const cacheInput = metrics?.inputTotal;
  const cacheRead = metrics?.cacheReadTotal;
  const cumulativeCache =
    view.session?.kind === 'chat' &&
    cacheHit !== undefined &&
    tokenCount(cacheInput) &&
    cacheInput > 0 &&
    tokenCount(cacheRead) &&
    cacheRead <= cacheInput
      ? { input: cacheInput, read: cacheRead }
      : undefined;
  const latestCacheHit = cumulativeCache ? requestCacheHitPercent(metrics?.latest?.usage) : undefined;
  const cacheHint = cumulativeCache
    ? [
        `本会话累计命中输入 ${cumulativeCache.read} / ${cumulativeCache.input} tokens（含缓存写入，不含输出）`,
        latestCacheHit !== undefined ? `最近一次模型请求命中率 ${percentText(latestCacheHit, 2)}` : undefined,
      ]
        .filter(isText)
        .join('；')
    : metrics?.missingCache ? '缓存计数未提供或相互矛盾，无法确认命中率' : undefined;
  const coverage = [
    metrics?.missingTotals ? metrics.missingTotals + ' 次请求总量未知，未计入合计' : undefined,
    metrics?.missingCache ? metrics.missingCache + ' 次缓存计数未计入命中率' : undefined,
    cacheHint,
  ].filter(isText).join('。') || undefined;
  const context = showContext
    ? (percentValue(view.context?.percent) ?? percentValue(metrics?.contextPercent))
    : undefined;

  const gaugeCounts = [
    rounds !== undefined ? `${Math.round(rounds)} 轮` : undefined,
    steps !== undefined ? `${Math.round(steps)} 步` : undefined,
  ].filter(isText);
  const gaugeParts = [
    gaugeCounts.length > 0 ? gaugeCounts.join(' ') : undefined,
    rate !== undefined ? `${speedText(rate)} tok/s` : undefined,
  ].filter(isText);
  const gaugeText = showUsage && gaugeParts.length > 0 ? gaugeParts.join(' · ') : undefined;

  const totalParts = [
    total !== undefined ? (metrics?.missingTotals ? '已核实 ' : '') + compactTokens(total) + ' tok'
      : metrics?.missingTotals ? '用量未知' : undefined,
    cacheHit !== undefined ? `会话缓存命中 ${percentText(cacheHit)}` : metrics?.missingCache ? '会话缓存命中 —' : undefined,
  ].filter(isText);
  const usageTotal = showUsage && totalParts.length > 0 ? totalParts.join(' · ') : undefined;

  if (gaugeText === undefined && usageTotal === undefined && context === undefined) return null;

  if (detail) {
    return (
      <div className="wf-numbers">
        {showUsage && gaugeCounts.length > 0 && (
          <div>
            轮次与步骤<b>{gaugeCounts.join(' · ')}</b>
          </div>
        )}
        {showUsage && rate !== undefined && (
          <div>
            生成速度<b>{speedText(rate)} tok/s</b>
          </div>
        )}
        {showUsage && total !== undefined && (
          <div>
            {metrics?.missingTotals ? '已核实用量' : '累计用量'}<b>{compactTokens(total)} tok</b>
          </div>
        )}
        {showUsage && cacheHit !== undefined && (
          <div title={coverage}>
            会话缓存命中<b>{percentText(cacheHit)}</b>
          </div>
        )}
        {showUsage && !!metrics?.missingTotals && <div>用量未核实<b>{metrics.missingTotals} 次</b></div>}
        {showUsage && !!metrics?.missingCache && cacheHit === undefined && <div>会话缓存命中<b>—</b></div>}
        {context !== undefined && (
          <div>
            会话上下文估算<b>{percentText(context)}</b>
          </div>
        )}
      </div>
    );
  }
  return (
    <span className="pi-metrics-inline">
      {gaugeText !== undefined && (
        <span className="pi-metrics-gauge">
          <GaugeIcon />
          <span>{gaugeText}</span>
        </span>
      )}
      {usageTotal !== undefined && (
        <span className="pi-metrics-total" title={coverage} aria-label={coverage}>
          <DatabaseIcon />
          <span>{usageTotal}</span>
        </span>
      )}
      {context !== undefined && (
        <span className="pi-context-meter" aria-description="会话上下文估算">
          <ContextRing percent={context} />
          <span>{percentText(context)}</span>
        </span>
      )}
    </span>
  );
}
