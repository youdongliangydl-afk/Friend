import { useEffect, useRef, useState } from 'react';
import type { EChartsType } from 'echarts/core';

export function chartErrorMessage(error: unknown, limit = 200): string {
  const raw = error instanceof Error ? error.message : typeof error === 'string' ? error : error == null ? '' : String(error);
  const text = raw.replace(/\s+/g, ' ').trim() || '图表渲染失败';
  return text.length > limit ? text.slice(0, Math.max(1, limit - 1)) + '…' : text;
}

/** 渲染失败降级：展示 option JSON 与一行错误；单独导出以便 SSR 断言。 */
export function ShowChartFallback({ option, error }: { option: Record<string, unknown>; error: string }) {
  return <div className="show-chart-fallback">
    <p className="show-card-status" role="status">{error}</p>
    <pre className="show-chart-option" tabIndex={0}>{JSON.stringify(option, null, 2)}</pre>
  </div>;
}

type EChartsCore = typeof import('echarts/core');
let echartsLoading: Promise<EChartsCore> | undefined;

// ECharts 体积较大，首次真正渲染图表时才按需加载并只注册用到的图表与组件。
function loadEcharts(): Promise<EChartsCore> {
  echartsLoading ??= Promise.all([
    import('echarts/core'), import('echarts/charts'), import('echarts/components'), import('echarts/renderers'),
  ]).then(([core, charts, components, renderers]) => {
    core.use([
      charts.BarChart, charts.LineChart, charts.PieChart, charts.ScatterChart,
      components.GridComponent, components.TooltipComponent, components.LegendComponent, components.TitleComponent,
      renderers.SVGRenderer,
    ]);
    return core;
  });
  return echartsLoading;
}

function prefersDarkTheme() {
  if (typeof document === 'undefined') return false;
  const root = document.documentElement;
  const scheme = root.style.colorScheme || getComputedStyle(root).colorScheme;
  if (scheme === 'dark') return true;
  if (scheme === 'light') return false;
  return matchMedia('(prefers-color-scheme: dark)').matches;
}

// 主题切换会改写 <html> 的 data-theme / color-scheme / style，系统切换走 matchMedia。
function useDarkTheme() {
  const [dark, setDark] = useState(prefersDarkTheme);
  useEffect(() => {
    const sync = () => setDark(prefersDarkTheme());
    sync();
    const observer = new MutationObserver(sync);
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme', 'data-color-scheme', 'style', 'class'] });
    const media = matchMedia('(prefers-color-scheme: dark)');
    media.addEventListener('change', sync);
    return () => { observer.disconnect(); media.removeEventListener('change', sync); };
  }, []);
  return dark;
}

export function ShowChartCard({ option, title }: { option: Record<string, unknown>; title?: string }) {
  const dark = useDarkTheme();
  const host = useRef<HTMLDivElement>(null);
  const [error, setError] = useState<string>();
  const [copied, setCopied] = useState<'idle' | 'copied' | 'failed'>('idle');
  const json = useRef('');
  json.current = JSON.stringify(option, null, 2);

  useEffect(() => {
    const node = host.current;
    if (!node) return;
    let live = true;
    let chart: EChartsType | undefined;
    let resize: ResizeObserver | undefined;
    setError(undefined);
    void loadEcharts().then(core => {
      if (!live) return;
      try {
        chart = core.init(node, dark ? 'dark' : undefined, { renderer: 'svg' });
        // 让深色主题沿用卡片自身的表面色，而不是 ECharts 默认的深蓝底。
        const themed = 'backgroundColor' in option ? option : { ...option, backgroundColor: 'transparent' };
        chart.setOption(themed as Parameters<EChartsType['setOption']>[0], true);
        if (typeof ResizeObserver !== 'undefined') {
          resize = new ResizeObserver(() => chart?.resize());
          resize.observe(node);
        }
      } catch (reason) {
        chart?.dispose();
        chart = undefined;
        setError(chartErrorMessage(reason));
      }
    }).catch(reason => {
      if (live) setError(chartErrorMessage(reason));
    });
    return () => { live = false; resize?.disconnect(); chart?.dispose(); };
  }, [option, dark]);

  useEffect(() => {
    if (copied === 'idle') return;
    const timer = window.setTimeout(() => setCopied('idle'), 1400);
    return () => window.clearTimeout(timer);
  }, [copied]);

  const copy = () => {
    const clipboard = typeof navigator === 'undefined' ? undefined : navigator.clipboard;
    if (!clipboard?.writeText) { setCopied('failed'); return; }
    clipboard.writeText(json.current).then(() => setCopied('copied'), () => setCopied('failed'));
  };

  return <section className="show-card show-chart-card" data-show-chart-card>
    <header className="show-chart-header">
      {title && <h4 className="show-chart-title">{title}</h4>}
      <button type="button" className="show-chart-copy" onClick={copy}>
        {copied === 'copied' ? '已复制' : copied === 'failed' ? '复制失败' : '复制 option'}
      </button>
    </header>
    <div className="show-chart-host" ref={host} hidden={Boolean(error)} />
    {error && <ShowChartFallback option={option} error={error} />}
  </section>;
}
