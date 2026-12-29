import { useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Icon } from '../../renderer/Icons';
import {
  formatGeneratedNumber,
  generatedCellText,
  generatedTotals,
  MAX_GENERATED_CELL_CHARS,
  readGeneratedUI,
  visibleGeneratedRows,
  type GeneratedCalculator,
  type GeneratedColumn,
  type GeneratedSlider,
  type GeneratedSort,
  type GeneratedTable,
  type GeneratedUISpec,
  type GeneratedView,
} from '../generated-ui';
import type { Message } from '../shared';
import {
  applyEdits, calculatorSnapshot, chronologicalRows, numericFormula, rangeIssue, rowLabel,
  tableHint, tableSnapshot, undoSelected, type CellEdits,
} from './card-model';
import { attachCard, pruneCardLinks, publishCalculation } from './card-draft';
import './generated-ui.css';
import { pruneQuestionMemory } from './card-question';
import { excludedLabel, lineChartFrame } from './line-chart';
import './card-focus.css';
import {
  applyTrial, changeTrial, initialTrial, restoreTrial, sliderNumber, trialDelta, trialPreview,
  type CalculationTrial, type SliderInput,
} from './card-trial';
import { TrialChart } from './TrialChart';
import './card-trial.css';

type Draft = (text: string) => void;

function CardHeading({ card }: { card: GeneratedUISpec }) {
  return (
    <header className="pi-generated-heading">
      <h3>{card.title}</h3>
      {card.description && <p>{card.description}</p>}
    </header>
  );
}

function CardActions({
  reset,
  draft,
  changed,
  canDraft,
}: {
  reset: () => void;
  draft: () => void;
  changed: boolean;
  canDraft: boolean;
}) {
  return (
    <footer className="pi-generated-actions">
      <button type="button" data-generated-reset disabled={!changed} onClick={reset}>
        重置
      </button>
      <button
        type="button"
        className="pi-generated-draft"
        data-generated-draft
        disabled={!canDraft}
        onClick={draft}
      >
        <Icon name="compose" size={14} /> 填入草稿
      </button>
    </footer>
  );
}

function columnTitle(column: GeneratedColumn) {
  return column.unit ? `${column.label}（${column.unit}）` : column.label;
}

function valueWithUnit(value: string, unit?: string) {
  return unit ? `${value} ${unit}` : value;
}

interface TableState {
  query: string;
  sort?: GeneratedSort;
  selected: Set<number>;
  view: GeneratedView;
  metric: number;
  editing?: number[];
  chartOrder: boolean;
  edits: CellEdits;
}
type Trial = { table: TableState; calculation?: never } | { calculation: CalculationTrial; table?: never };
// Temporary what-if values belong to the window and never become tool receipts.
// A branch can share the original Pi entry id and still have different edits.
const trials = new Map<string, Trial>();
function remember(key: string, trial?: Trial) {
  trials.delete(key);
  if (!trial) return;
  trials.set(key, trial);
  if (trials.size > 64) trials.delete(trials.keys().next().value!);
}
export function pruneTrials(sessions: readonly { id: string }[]) {
  const ids = new Set(sessions.map((s) => s.id));
  pruneCardLinks(ids);
  pruneQuestionMemory(ids);
  for (const key of trials.keys()) if (!ids.has(key.slice(0, key.indexOf(':')))) trials.delete(key);
}

interface ChartItem {
  index: number;
  label: string;
  value: number | null;
}

function chartRange(items: ChartItem[]) {
  const values = items.flatMap(({ value }) => (value === null ? [] : [value]));
  const min = Math.min(0, ...values);
  const max = Math.max(0, ...values);
  return { min, max: max === min ? min + 1 : max };
}

interface ChartProps {
  items: ChartItem[];
  column: GeneratedColumn;
  selected: ReadonlySet<number>;
  toggle: (index: number) => void;
}

function BarChart({ items, column, selected, toggle }: ChartProps) {
  const { min, max } = chartRange(items);
  const position = (value: number) => (100 * (value - min)) / (max - min);
  const zero = position(0);
  return (
    <div className="pi-generated-bars" aria-label={`${column.label} 柱状图`}>
      {items.map(({ index, label, value }) => {
        const point = value === null ? zero : position(value);
        const valueLabel = value === null ? '—' : valueWithUnit(formatGeneratedNumber(value), column.unit);
        return (
          <button
            type="button"
            className="pi-generated-bar-row"
            key={index}
            aria-pressed={selected.has(index)}
            onClick={() => toggle(index)}
            title={`${label} · ${valueLabel}`}
          >
            <span className="pi-generated-bar-label">{label}</span>
            <span className="pi-generated-bar-track" aria-hidden="true">
              <i className="pi-generated-bar-zero" style={{ left: `${zero}%` }} />
              {value !== null && (
                <i
                  className="pi-generated-bar-fill"
                  style={{ left: `${Math.min(point, zero)}%`, width: `${Math.abs(point - zero)}%` }}
                />
              )}
            </span>
            <span className="pi-generated-bar-value">{valueLabel}</span>
          </button>
        );
      })}
    </div>
  );
}

function axisLabel(value: number) {
  if (Math.abs(value) >= 100_000)
    return value.toLocaleString('zh-CN', { notation: 'compact', maximumFractionDigits: 1 });
  if (value && Math.abs(value) < 0.001) return value.toExponential(1);
  return value.toLocaleString('zh-CN', { maximumSignificantDigits: 4 });
}

function LineChart({ items, column, selected, toggle }: ChartProps) {
  const { min, max: peak } = chartRange(items);
  const max = min === 0 && items.every(item => item.value === null || Number.isInteger(item.value))
    ? Math.ceil(peak / 4) * 4 : peak;
  const area = useRef<HTMLDivElement>(null);
  const [available, setAvailable] = useState(0);
  useLayoutEffect(() => {
    const current = area.current;
    if (!current) return;
    const observer = new ResizeObserver(() => setAvailable(current.clientWidth));
    observer.observe(current);
    return () => observer.disconnect();
  }, []);
  const ticks = [0, 0.25, 0.5, 0.75, 1].map((fraction) => min + (max - min) * fraction);
  const labels = items.map(({ value, label }) => {
    const full = value === null ? '未知' : valueWithUnit(formatGeneratedNumber(value), column.unit);
    return {
      name: label.length > 9 ? label.slice(0, 8) + '…' : label,
      number: full.length > 12 && value !== null ? axisLabel(value) : full,
      full,
    };
  });
  const { width, axisX, right, x } = lineChartFrame(available, ticks.map(axisLabel), labels);
  const anySelected = selected.size > 0;
  const height = 190, top = 32, bottom = height - 36;
  const y = (value: number) => top + ((bottom - top) * (max - value)) / (max - min);
  const points = items.map((item, index) => ({
    ...item,
    text: labels[index],
    x: x(index),
    y: item.value === null ? null : y(item.value),
  }));
  return (
    <div className="pi-generated-line-scroll" ref={area} tabIndex={0} aria-label="折线图数据">
      <svg
        viewBox={`0 0 ${width} ${height}`}
        style={{ minWidth: width }}
        role="group"
        aria-label={`${column.label} 折线图`}
      >
        {ticks.map((tick, index) => (
          <g key={index} className="pi-generated-axis" aria-hidden="true">
            <line x1={axisX + 8} y1={y(tick)} x2={width - right + 4} y2={y(tick)} />
            <text x={axisX} y={y(tick) + 4} textAnchor="end">
              {axisLabel(tick)}
            </text>
          </g>
        ))}
        {points.slice(1).map((point, index) => {
          const previous = points[index];
          return previous.y === null || point.y === null ? null : (
            <line
              key={point.index}
              className="pi-generated-series-line"
              x1={previous.x}
              y1={previous.y}
              x2={point.x}
              y2={point.y}
            />
          );
        })}
        {points.map((point) => {
          const excluded = anySelected && !selected.has(point.index);
          const y = point.y ?? bottom;
          const description = `${point.label} · ${point.text.full}`;
          return (
            <g key={point.index} className="pi-generated-line-entry">
              {/* Only concentric circles belong to the button. Its accessibility
                  bounds and the pointer target must share the same centre. */}
              <g
                data-excluded={excluded || undefined}
                className="pi-generated-line-point"
                role="button"
                tabIndex={0}
                aria-pressed={selected.has(point.index)}
                aria-label={description + (excluded ? ' · 未计入合计' : '')}
                onClick={() => toggle(point.index)}
                onKeyDown={(event) => {
                  if (event.key !== 'Enter' && event.key !== ' ') return;
                  event.preventDefault();
                  if (!event.repeat) toggle(point.index);
                }}
              >
                <title>{description}</title>
                <circle className="pi-generated-point-hit" cx={point.x} cy={y} r={15} />
                <circle className="pi-generated-point-ring" cx={point.x} cy={y} r={8} />
                {point.y !== null && <circle className="pi-generated-point-dot" cx={point.x} cy={y} r={4} />}
              </g>
              <text className="pi-generated-point-number" aria-hidden="true" onClick={() => toggle(point.index)}
                x={point.x} y={y - 14} textAnchor="middle">
                {point.text.number}{excluded ? excludedLabel : ''}
              </text>
              <text aria-hidden="true" onClick={() => toggle(point.index)}
                x={point.x} y={height - 15} textAnchor="middle">
                {point.text.name}
              </text>
            </g>
          );
        })}
      </svg>
    </div>
  );
}

const views: { value: GeneratedView; label: string }[] = [
  { value: 'table', label: '表格' },
  { value: 'bar', label: '柱状图' },
  { value: 'line', label: '折线图' },
];

function TableCard({ card, onDraft, trialKey, reply }: {
  card: GeneratedTable; onDraft?: Draft; trialKey: string; reply?: Message;
}) {
  const saved = trials.get(trialKey)?.table;
  const numericColumns = card.columns.flatMap((column, index) => (column.type === 'number' ? [index] : []));
  const [query, setQuery] = useState(saved?.query ?? '');
  const [sort, setSort] = useState<GeneratedSort | undefined>(saved?.sort);
  const [selected, setSelected] = useState<Set<number>>(() => saved?.selected ?? new Set());
  const [view, setView] = useState<GeneratedView>(saved?.view ?? card.view ?? 'table');
  const [metric, setMetric] = useState(saved?.metric ?? numericColumns[0]);
  const [editing, setEditing] = useState(saved?.editing);
  const [chartOrder, setChartOrder] = useState(saved?.chartOrder ?? false);
  const hint = useMemo(() => tableHint(card, reply?.text), [card, reply?.text]);
  const [edits, setEdits] = useState<CellEdits>(saved?.edits ?? {});
  const { rows, invalid } = useMemo(() => applyEdits(card, edits), [card, edits]);
  const visible = useMemo(() => visibleGeneratedRows(rows, query, sort), [rows, query, sort]);
  const ordered = useMemo(() => visibleGeneratedRows(rows, '', sort).filter(i => selected.has(i)),
    [rows, sort, selected]);
  const selectedOrder = editing ?? ordered;
  const visibleSelected = visible.filter((index) => selected.has(index)).length;
  const allVisibleSelected = visible.length > 0 && visibleSelected === visible.length;
  const hidden = selected.size - visibleSelected;
  const invalidSelected = [...invalid].some((address) => selected.has(Number(address.split(':')[0])));
  const totals = generatedTotals(card.columns, rows, selected);
  const originals = generatedTotals(card.columns, card.rows, selected);
  const edited = (i: number, ci: number) => invalid.has(i + ':' + ci) || rows[i][ci] !== card.rows[i][ci];
  const selectedEdits = ordered.some(i => rows[i].some((_, ci) => edited(i, ci)));
  const changed =
    chartOrder || !!query ||
    !!sort ||
    selected.size > 0 ||
    !!editing ||
    Object.keys(edits).length > 0 ||
    view !== (card.view ?? 'table') ||
    metric !== numericColumns[0];
  useLayoutEffect(() => {
    remember(
      trialKey,
      changed ? { table: { query, sort, selected, view, metric, editing, edits, chartOrder } } : undefined,
    );
  }, [trialKey, changed, query, sort, selected, view, metric, editing, edits, chartOrder]);

  function toggle(index: number) {
    setEditing(undefined);
    setSelected((previous) => {
      const next = new Set(previous);
      if (next.has(index)) next.delete(index);
      else next.add(index);
      return next;
    });
  }
  function selectVisible() {
    setSelected((previous) => {
      const next = new Set(previous);
      for (const index of visible) {
        if (allVisibleSelected) next.delete(index);
        else next.add(index);
      }
      return next;
    });
  }
  function toggleSort(column: number) {
    setSort((previous) => ({
      column,
      direction:
        previous?.column === column && previous.direction === 'ascending' ? 'descending' : 'ascending',
    }));
  }
  function reset() {
    setQuery('');
    setSort(undefined);
    setSelected(new Set());
    setView(card.view ?? 'table');
    setMetric(numericColumns[0]);
    setEditing(undefined);
    setChartOrder(false);
    setEdits({});
  }
  const column = card.columns[metric];
  const items: ChartItem[] = visible.map((index) => ({
    index,
    label: rowLabel(card, rows[index], index),
    value: typeof rows[index][metric] === 'number' ? (rows[index][metric] as number) : null,
  }));

  const timed = view === 'line' ? chronologicalRows(items) : undefined;
  const skipped = items.filter(item => !selected.has(item.index));
  const editingTable = !!editing && view === 'table';
  const editor = editing && (
    <div className="pi-generated-editor" aria-label="编辑所选数据">
      <div className="pi-card-edit-heading">
        <strong>编辑所选 · {editing.length} 行</strong><span>仅此卡片</span><small>保持当前顺序</small>
      </div>
      <div className="pi-generated-table-scroll" tabIndex={0} aria-label="编辑表格">
        <table className="pi-generated-table">
          <thead><tr>{card.columns.map(column => <th key={column.label} scope="col">{columnTitle(column)}</th>)}</tr></thead>
          <tbody>{editing.map(index => (
            <tr key={index}>
              {card.columns.map((column, ci) => {
                const address = index + ':' + ci;
                const original = card.rows[index][ci];
                return (
                  <td key={ci} className={column.type === 'number' ? 'is-number' : ''} data-modified={edited(index, ci)}>
                    <input
                      type="text"
                      inputMode={column.type === 'number' ? 'decimal' : 'text'}
                      aria-label={rowLabel(card, card.rows[index], index) + ' · ' + columnTitle(column)}
                      data-generated-cell={address}
                      aria-invalid={invalid.has(address)}
                      maxLength={column.type === 'number' ? 48 : MAX_GENERATED_CELL_CHARS}
                      value={edits[address] ?? (original === null ? '' : String(original))}
                      onChange={(event) => {
                        const raw = event.currentTarget.value;
                        setEdits(previous => ({ ...previous, [address]: raw }));
                      }}
                    />
                    {edited(index, ci) && <small>原值 {generatedCellText(original)}</small>}
                  </td>
                );
              })}
            </tr>
          ))}</tbody>
        </table>
      </div>
    </div>
  );
  return (
    <section className="pi-generated-ui" data-generated-ui="table" data-generated-answer={reply?.id} aria-label={card.title}>
      <header className="pi-generated-heading">
        <h3>{card.title}</h3><small>共 {card.rows.length} 行</small>
        {card.description && <p>{card.description}</p>}
      </header>
      <div className="pi-generated-toolbar">
        <label className="pi-generated-search">
          <Icon name="search" size={15} />
          <input
            type="search"
            aria-label="筛选表格"
            placeholder={editingTable ? '完成编辑后应用筛选' : '筛选表格'}
            value={query}
            onChange={(event) => setQuery(event.currentTarget.value)}
          />
        </label>
        {!!numericColumns.length && (
          <div className="pi-generated-segments" role="group" aria-label="显示方式">
            {views.map((option) => (
              <button
                type="button"
                key={option.value}
                data-generated-view={option.value}
                aria-pressed={view === option.value}
                onClick={() => setView(option.value)}
              >
                {option.label}
              </button>
            ))}
          </div>
        )}
      </div>
      {editingTable ? editor : view === 'table' ? (
        <div className="pi-generated-table-scroll" tabIndex={0} aria-label="表格数据">
          <table className="pi-generated-table">
            <thead>
              <tr>
                <th className="pi-generated-select-cell" scope="col">
                  <input
                    type="checkbox"
                    data-generated-select-all
                    aria-label="选择当前筛选结果"
                    ref={(element) => {
                      if (element) element.indeterminate = visibleSelected > 0 && !allVisibleSelected;
                    }}
                    checked={allVisibleSelected}
                    disabled={!visible.length}
                    onChange={selectVisible}
                  />
                </th>
                {card.columns.map((column, index) => (
                  <th
                    key={index}
                    scope="col"
                    aria-sort={sort?.column === index ? sort.direction : 'none'}
                    className={column.type === 'number' ? 'is-number' : ''}
                  >
                    <button
                      type="button"
                      data-generated-sort={index}
                      aria-label={`按${column.label}排序`}
                      onClick={() => toggleSort(index)}
                    >
                      <span>{columnTitle(column)}</span>
                      <span className="pi-generated-sort-mark" aria-hidden="true">
                        {sort?.column === index ? (sort.direction === 'ascending' ? '↑' : '↓') : '↕'}
                      </span>
                    </button>
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {visible.map((index) => (
                <tr key={index} data-selected={selected.has(index)}>
                  <td className="pi-generated-select-cell">
                    <input
                      type="checkbox"
                      data-generated-row={index}
                      aria-label={`选择第 ${index + 1} 行 ${rowLabel(card, rows[index], index)}`}
                      checked={selected.has(index)}
                      onChange={() => toggle(index)}
                    />
                  </td>
                  {rows[index].map((value, ci) => (
                    <td
                      key={ci}
                      className={card.columns[ci].type === 'number' ? 'is-number' : ''}
                      data-modified={edited(index, ci)}
                      data-invalid={invalid.has(`${index}:${ci}`)}
                    >
                      {generatedCellText(value)}
                      {edited(index, ci) && <small>原值 {generatedCellText(card.rows[index][ci])}</small>}
                    </td>
                  ))}
                </tr>
              ))}
              {!visible.length && (
                <tr>
                  <td colSpan={card.columns.length + 1} className="pi-generated-empty">
                    没有符合筛选条件的数据
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      ) : (
        <div className="pi-generated-chart" data-generated-chart={view}>
          <div className="pi-generated-chart-heading">
            <label>
              指标{' '}
              <select
                data-generated-metric
                aria-label="图表指标"
                value={metric}
                onChange={(event) => setMetric(Number(event.currentTarget.value))}
              >
                {numericColumns.map((index) => (
                  <option key={index} value={index}>
                    {columnTitle(card.columns[index])}
                  </option>
                ))}
              </select>
            </label>
            {timed && (
              <div className="pi-generated-segments" role="group" aria-label="折线图顺序">
                <button type="button" aria-pressed={!chartOrder} onClick={() => setChartOrder(false)}>按时段</button>
                <button type="button" aria-pressed={chartOrder} onClick={() => setChartOrder(true)}>保持表格排序</button>
              </div>
            )}
            <small>{visible.length} 行</small>
          </div>
          {!items.length ? (
            <p className="pi-generated-empty">没有符合筛选条件的数据</p>
          ) : !items.some((item) => item.value !== null) ? (
            <p className="pi-generated-empty">该指标暂无可用数值</p>
          ) : view === 'bar' ? (
            <BarChart items={items} column={column} selected={selected} toggle={toggle} />
          ) : (
            <LineChart items={!chartOrder && timed ? timed : items} column={column} selected={selected} toggle={toggle} />
          )}
        </div>
      )}
      {!editingTable && editor}
      {!query && !editing && view === 'table' && (hint.conclusion || hint.query) && (
        <div className="pi-card-conclusion">
          {!Object.keys(edits).length && hint.conclusion && <strong>{hint.conclusion}</strong>}
          {hint.query && <button type="button" onClick={() => setQuery(hint.query!)}>只看{hint.query}</button>}
        </div>
      )}
      {view === 'line' && !!selected.size && !!skipped.length && (
        <div className="pi-card-omitted">
          <span>未计入合计　{skipped.map(item => item.label + ' ' + valueWithUnit(generatedCellText(item.value), column.unit)).join('、')}</span>
          <button type="button" onClick={() => {
            setEditing(undefined);
            setSelected(new Set([...selected, ...visible]));
          }}>重新选中{skipped.length === 1 ? skipped[0].label : '这 ' + skipped.length + ' 行'}</button>
        </div>
      )}
      <div className="pi-generated-selection">
        <div data-generated-summary className="pi-generated-summary">
          <div className="pi-generated-selection-count" aria-live="polite">
            已选 <strong>{selected.size}</strong> 行{hidden > 0 && <small> · 其中 {hidden} 行隐藏</small>}
          </div>
          {selected.size > 0 && totals.length > 0 && (
            <div className="pi-generated-totals">
              {totals.map(({ column, count, total }, i) => (
                <div key={column.label}>
                  <span>{column.label}合计</span>
                  <strong>
                    {originals[i].total !== total && <span>{generatedCellText(originals[i].total)} → </span>}
                    {total === null ? '—' : valueWithUnit(formatGeneratedNumber(total), column.unit)}
                  </strong>
                  {count < selected.size && (
                    <small>
                      已知 {count}/{selected.size} 行
                    </small>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
        {selectedEdits && (
          <button type="button" className="pi-generated-edit" onClick={() => setEdits(previous => undoSelected(previous, selected))}>撤销修改</button>
        )}
        <button
          type="button"
          className="pi-generated-edit"
          data-generated-edit
          aria-pressed={!!editing}
          disabled={!selected.size || (!!editing && invalidSelected)}
          onClick={() => setEditing(editing ? undefined : ordered)}
        >
          {editing ? '完成编辑' : '编辑所选'}
        </button>
      </div>
      {invalidSelected && (
        <p className="pi-generated-validation" role="status">
          所选行存在无效数值，请修正后继续。
        </p>
      )}
      <CardActions
        reset={reset}
        changed={changed}
        canDraft={!!onDraft && !!selected.size && !invalidSelected}
        draft={() => onDraft && attachCard(tableSnapshot(trialKey, card, rows, selectedOrder, hidden ? '' : query), onDraft)}
      />
    </section>
  );
}

function Slider({
  slider,
  input,
  original,
  update,
}: {
  slider: GeneratedSlider;
  input: SliderInput;
  original: number;
  update: (raw: string) => void;
}) {
  const id = useId();
  const invalid = sliderNumber(slider, input.raw) === undefined;
  const issue = invalid ? rangeIssue(slider, input.raw) : undefined;
  return (
    <div className="pi-generated-slider">
      <div className="pi-generated-slider-heading">
        <label htmlFor={id}>{slider.label}</label>
        <span>原值 {valueWithUnit(formatGeneratedNumber(original), slider.unit)}</span>
      </div>
      <div className="pi-trial-control">
        <input
          id={id}
          type="range"
          data-generated-slider={slider.id}
          min={slider.min}
          max={slider.max}
          step={slider.step}
          value={input.value}
          aria-label={slider.label}
          aria-valuetext={valueWithUnit(formatGeneratedNumber(input.value), slider.unit)}
          onChange={(event) => update(event.currentTarget.value)}
        />
        <label className="pi-generated-number-input">
          <input
            type="number"
            data-generated-number={slider.id}
            aria-label={`输入${slider.label}`}
            aria-invalid={invalid}
            aria-describedby={invalid ? id + "-issue" : undefined}
            min={slider.min}
            max={slider.max}
            step={slider.step}
            value={input.raw}
            onChange={(event) => update(event.currentTarget.value)}
          />
          {slider.unit && <span>{slider.unit}</span>}
        </label>
      </div>
      {issue && (
        <div className="pi-generated-validation" id={id + '-issue'} role="status">
          {issue.reason && <strong>{issue.reason}</strong>}
          <span>{issue.guide}</span>
          {issue.bound !== undefined && (
            <button type="button" onClick={() => update(String(issue.bound))}>改为 {issue.label}</button>
          )}
        </div>
      )}
    </div>
  );
}

function CalculatorCard({
  card,
  onDraft,
  trialKey,
}: {
  card: GeneratedCalculator;
  onDraft?: Draft;
  trialKey: string;
}) {
  const [trial, setTrial] = useState(() => trials.get(trialKey)?.calculation ?? initialTrial(card));
  const { inputs, baseline, applied } = trial;
  const { values, results, original, invalid, ready, changed, canApply } = trialPreview(card, trial);
  const restorable = invalid || changed;
  const pointOnly = card.trend && card.sliders.length === 1 && card.metrics.length === 1 &&
    card.metrics[0].formula.trim() === card.sliders[0].id && card.metrics[0].unit === card.sliders[0].unit;
  useLayoutEffect(() => {
    // Restoring a proposed value to its original must also survive a session switch.
    const edited = applied || inputs.some((input, i) =>
      input.raw !== String(card.sliders[i].trial ?? card.sliders[i].value));
    remember(trialKey, edited ? { calculation: trial } : undefined);
    publishCalculation(trialKey, ready ? calculatorSnapshot(trialKey, card, values) : undefined);
  }, [trialKey, trial, card]);
  return (
    <section className="pi-generated-ui" data-generated-ui="calculator" aria-label={card.title}>
      <CardHeading card={card} />
      {card.trend && <TrialChart card={card} values={values} baseline={baseline} />}
      <div className="pi-generated-calculator" data-single-point={pointOnly || undefined}>
        <div className="pi-generated-sliders">
          {card.sliders.map((slider, index) => (
            <Slider
              key={slider.id}
              slider={slider}
              input={inputs[index]}
              original={baseline[index]}
              update={(raw) => setTrial(previous => changeTrial(card, previous, index, raw))}
            />
          ))}
        </div>
        <dl className="pi-generated-results" aria-live="polite">
          {card.metrics.map(({ label, unit, decimals, formula }, index) => (
            <div className="pi-generated-result" key={index}>
              <dt>{label}</dt>
              <dd>
                <span>{pointOnly ? '原值' : '原方案'}</span>
                <strong>
                  {original[index] === null ? '—' : formatGeneratedNumber(original[index], decimals)}
                </strong>
                {unit && <small> {unit}</small>}
              </dd>
              <dd data-generated-result={index}>
                <span>{invalid ? '上次有效试算' : '试算'}</span>
                <strong>
                  {results[index] === null ? '—' : formatGeneratedNumber(results[index], decimals)}
                </strong>
                {unit && <small> {unit}</small>}
              </dd>
              <dd className="pi-trial-delta" aria-label="差额">
                {trialDelta(original[index], results[index], unit, decimals)}
              </dd>
              {!card.sliders.some(s => s.id === formula.trim()) && (
                <dd className="pi-generated-formula">{numericFormula(card, index, values)}</dd>
              )}
            </div>
          ))}
        </dl>
        {!invalid && !ready && (
          <p className="pi-generated-validation" role="status">
            部分算式在当前参数下不可计算。
          </p>
        )}
      </div>
      <footer className="pi-generated-actions pi-trial-actions">
        <span role="status">
          {invalid ? '请修正参数，已保留上次有效值' :
            applied && !changed ? '已应用到当前卡片' : '试算不会修改原方案'}
        </span>
        {onDraft && (
          <button
            type="button"
            className="pi-generated-draft"
            data-generated-draft
            disabled={!ready}
            onClick={() => ready && attachCard(calculatorSnapshot(trialKey, card, values), onDraft)}
          >
            <Icon name="compose" size={14} /> 填入草稿
          </button>
        )}
        <button type="button" data-generated-reset disabled={!restorable} onClick={() => setTrial(restoreTrial)}>
          恢复
        </button>
        <button
          type="button"
          data-generated-apply
          disabled={!canApply}
          title="仅更新当前卡片的原方案，不发送消息或修改文件"
          onClick={() => setTrial(previous => applyTrial(card, previous))}
        >
          应用这组数值
        </button>
      </footer>
    </section>
  );
}

export function GeneratedUI({
  sessionId,
  message,
  reply,
  onDraft,
}: {
  sessionId: string;
  message: Message;
  reply?: Message;
  onDraft?: Draft;
}) {
  const card = useMemo(
    () =>
      message.role === 'tool' && message.tool === 'show_ui' && !message.running && !message.error
        ? readGeneratedUI(message.text)
        : undefined,
    [message.role, message.tool, message.running, message.error, message.text],
  );
  if (!card) return null;
  return (
    <InteractiveCard
      card={card}
      reply={reply}
      trialKey={sessionId + ':' + message.id + ':' + message.text}
      onDraft={onDraft}
    />
  );
}

export function InteractiveCard({
  card,
  trialKey: key,
  reply,
  onDraft,
}: {
  card: GeneratedUISpec;
  reply?: Message;
  trialKey: string;
  onDraft?: Draft;
}) {
  return card.kind === 'table' ? (
    <TableCard key={key} trialKey={key} reply={reply} card={card} onDraft={onDraft} />
  ) : (
    <CalculatorCard key={key} trialKey={key} card={card} onDraft={onDraft} />
  );
}
