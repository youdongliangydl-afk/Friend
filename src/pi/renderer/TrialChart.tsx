import { useLayoutEffect, useRef, useState } from 'react';
import { formatGeneratedNumber, type GeneratedCalculator } from '../generated-ui';

export function TrialChart({ card, values, baseline }: {
  card: GeneratedCalculator;
  values: number[];
  baseline: number[];
}) {
  const container = useRef<HTMLDivElement>(null);
  const [available, setAvailable] = useState(0);
  useLayoutEffect(() => {
    const box = container.current;
    if (!box) return;
    const measure = () => setAvailable(box.clientWidth);
    const observer = new ResizeObserver(measure);
    measure();
    observer.observe(box);
    return () => observer.disconnect();
  }, []);
  const series = card.trend!;
  // Keep the axes fixed across the full permitted range, including negative values.
  const bounds: number[] = [];
  const points = series.map(({ label, value }) => {
    if (typeof value !== 'string') {
      if (value !== null) bounds.push(value);
      return { label, number: value, original: value, adjustable: false };
    }
    const index = card.sliders.findIndex(s => s.id === value);
    const slider = card.sliders[index];
    bounds.push(slider.min, slider.max);
    return { label, number: values[index], original: baseline[index], adjustable: true };
  });
  const unit = card.sliders.find(s => series.some(p => p.value === s.id))?.unit;
  const format = (value: number | null) => value === null ? '未知' :
    formatGeneratedNumber(value) + (unit ? ' ' + unit : '');
  const min = Math.min(...bounds), max = Math.max(...bounds);
  const compactLabels = points.every(p => p.label.length <= 3) &&
    bounds.every(n => formatGeneratedNumber(n).length <= 4) && (unit?.length ?? 0) <= 1;
  const width = Math.max(available, points.length * (compactLabels ? 56 : 88));
  const x = (i: number) => (i + 0.5) * width / points.length;
  const y = (v: number) => 136 - (v - min) / (max - min) * 104;
  const target = points.findIndex(point => point.adjustable);
  useLayoutEffect(() => {
    const box = container.current;
    if (box) box.scrollLeft = x(target) - box.clientWidth / 2;
  }, [target, width, available]);
  return (
    <div className="pi-trial-chart" ref={container} tabIndex={0} aria-label="趋势试算">
      <svg viewBox={`0 0 ${width} 172`} style={{ minWidth: width }} role="group" aria-label={card.title + '趋势图'}>
        <g className="pi-generated-axis" aria-hidden="true">
          {[32, 67, 102, 137].map(line => <line key={line} x1="10" x2={width - 10} y1={line} y2={line} />)}
        </g>
        {points.slice(1).map(({ number }, i) => {
          const previous = points[i].number;
          return previous === null || number === null ? null : (
            <line key={i} className="pi-generated-series-line" x1={x(i)} y1={y(previous)} x2={x(i + 1)} y2={y(number)} />
          );
        })}
        {points.map(({ label, number, original }, i) => {
          const changed = number !== original && original !== null && number !== null;
          const title = label + ' · ' + (changed ? '原值 ' + format(original) + ' → 试算 ' : '') + format(number);
          const name = Array.from(label);
          const value = format(number);
          const compact = number !== null && formatGeneratedNumber(number).length > 9
            ? number.toExponential(2) : formatGeneratedNumber(number ?? 0);
          return (
            <g key={i} transform={`translate(${x(i)} 0)`} role="img" aria-label={title}>
              <title>{title}</title>
              {changed && (
                <g className="pi-trial-original">
                  <line x1="0" x2="0" y1={y(original)} y2={y(number)} strokeDasharray="4 4" />
                  <circle cy={y(original)} r="4.5" />
                </g>
              )}
              {number !== null && <circle className="pi-generated-point-dot" cy={y(number)} r={changed ? 5 : 4} />}
              {changed && (
                <text className="pi-trial-change" y={Math.abs(y(number) - y(original)) < 28
                  ? Math.min(y(original), y(number)) - 13 : y(number) - 13}>
                  {value.length <= (compactLabels ? 5 : 6) ? value : compact}
                </text>
              )}
              <text y="162">{name.length <= 6 ? label : name.slice(0, 5).join('') + '…'}</text>
            </g>
          );
        })}
      </svg>
    </div>
  );
}
