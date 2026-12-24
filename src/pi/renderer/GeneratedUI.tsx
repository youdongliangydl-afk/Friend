import { useId, useLayoutEffect, useMemo, useState } from 'react';
import { Icon } from '../../renderer/Icons';
import {
  evaluateGeneratedCalculator,
  formatGeneratedNumber,
  generatedCalculatorDraft,
  generatedCellText,
  generatedTableDraft,
  generatedTotals,
  MAX_GENERATED_CELL_CHARS,
  parseGeneratedNumber,
  readGeneratedUI,
  validSliderValue,
  visibleGeneratedRows,
  type GeneratedCalculator,
  type GeneratedCell,
  type GeneratedColumn,
  type GeneratedSlider,
  type GeneratedSort,
  type GeneratedTable,
  type GeneratedUISpec,
  type GeneratedView,
} from '../generated-ui';
import type { Message } from '../shared';
import './generated-ui.css';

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

function rowLabel(card: GeneratedTable, row: GeneratedCell[], index: number) {
  const label = row.find(
    (value, column) => card.columns[column].type === 'text' && typeof value === 'string' && value.trim(),
  );
  return typeof label === 'string' ? label : `第 ${index + 1} 行`;
}

function columnTitle(column: GeneratedColumn) {
  return column.unit ? `${column.label}（${column.unit}）` : column.label;
}

function valueWithUnit(value: string, unit?: string) {
  return unit ? `${value} ${unit}` : value;
}

type CellEdits = Record<string, string>;

interface TableState {
  query: string;
  sort?: GeneratedSort;
  selected: Set<number>;
  view: GeneratedView;
  metric: number;
  editing: boolean;
  edits: CellEdits;
}
type Trial = { table: TableState; inputs?: never } | { inputs: SliderInput[]; table?: never };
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
  if (!trials.size) return;
  const ids = new Set(sessions.map((s) => s.id));
  for (const key of trials.keys()) if (!ids.has(key.slice(0, key.indexOf(':')))) trials.delete(key);
}

function applyEdits(card: GeneratedTable, edits: CellEdits) {
  const invalid = new Set<string>();
  const rows = card.rows.map((row, ri) =>
    row.map((original, ci) => {
      const address = `${ri}:${ci}`;
      const entry = edits[address];
      if (entry === undefined) return original;
      if (entry === '') return null;
      if (card.columns[ci].type === 'text') return entry;
      if (!entry.trim()) return null;
      const number = parseGeneratedNumber(entry);
      if (number !== undefined) return number;
      invalid.add(address);
      return null;
    }),
  );
  return { rows, invalid };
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
  const { min, max } = chartRange(items);
  const width = Math.max(352, items.length * 62 + 78);
  const height = 190,
    left = 59,
    right = 30,
    top = 14,
    bottom = height - 36;
  const x = (index: number) =>
    left + (width - left - right) * (items.length === 1 ? 0.5 : index / (items.length - 1));
  const y = (value: number) => top + ((bottom - top) * (max - value)) / (max - min);
  const points = items.map((item, index) => ({
    ...item,
    x: x(index),
    y: item.value === null ? null : y(item.value),
  }));
  const ticks = [0, 0.25, 0.5, 0.75, 1].map((fraction) => min + (max - min) * fraction);
  return (
    <div className="pi-generated-line-scroll" tabIndex={0} aria-label="折线图数据">
      <svg
        viewBox={`0 0 ${width} ${height}`}
        style={{ minWidth: width }}
        role="group"
        aria-label={`${column.label} 折线图`}
      >
        {ticks.map((tick, index) => (
          <g key={index} className="pi-generated-axis" aria-hidden="true">
            <line x1={left - 4} y1={y(tick)} x2={width - right + 4} y2={y(tick)} />
            <text x={left - 9} y={y(tick) + 4} textAnchor="end">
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
          const valueLabel =
            point.value === null ? '未知' : valueWithUnit(formatGeneratedNumber(point.value), column.unit);
          return (
            <g
              key={point.index}
              className="pi-generated-line-point"
              role="button"
              tabIndex={0}
              aria-pressed={selected.has(point.index)}
              aria-label={`${point.label} · ${valueLabel}`}
              onClick={() => toggle(point.index)}
              onKeyDown={(event) => {
                if (event.key === 'Enter' || event.key === ' ') {
                  event.preventDefault();
                  toggle(point.index);
                }
              }}
            >
              <title>{`${point.label} · ${valueLabel}`}</title>
              {point.y !== null && (
                <>
                  <circle className="pi-generated-point-hit" cx={point.x} cy={point.y} r={12} />
                  <circle className="pi-generated-point-dot" cx={point.x} cy={point.y} r={4} />
                </>
              )}
              <text x={point.x} y={height - 15} textAnchor="middle">
                {point.label.length > 9 ? point.label.slice(0, 8) + '…' : point.label}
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

function TableCard({ card, onDraft, trialKey }: { card: GeneratedTable; onDraft?: Draft; trialKey: string }) {
  const saved = trials.get(trialKey)?.table;
  const numericColumns = card.columns.flatMap((column, index) => (column.type === 'number' ? [index] : []));
  const [query, setQuery] = useState(saved?.query ?? '');
  const [sort, setSort] = useState<GeneratedSort | undefined>(saved?.sort);
  const [selected, setSelected] = useState<Set<number>>(() => saved?.selected ?? new Set());
  const [view, setView] = useState<GeneratedView>(saved?.view ?? card.view ?? 'table');
  const [metric, setMetric] = useState(saved?.metric ?? numericColumns[0]);
  const [editing, setEditing] = useState(saved?.editing ?? false);
  const [edits, setEdits] = useState<CellEdits>(saved?.edits ?? {});
  const { rows, invalid } = useMemo(() => applyEdits(card, edits), [card, edits]);
  const visible = useMemo(() => visibleGeneratedRows(rows, query, sort), [rows, query, sort]);
  const visibleSelected = visible.filter((index) => selected.has(index)).length;
  const allVisibleSelected = visible.length > 0 && visibleSelected === visible.length;
  const hidden = selected.size - visibleSelected;
  const invalidSelected = [...invalid].some((address) => selected.has(Number(address.split(':')[0])));
  const totals = generatedTotals(card.columns, rows, selected);
  const changed =
    !!query ||
    !!sort ||
    selected.size > 0 ||
    editing ||
    Object.keys(edits).length > 0 ||
    view !== (card.view ?? 'table') ||
    metric !== numericColumns[0];
  useLayoutEffect(() => {
    remember(
      trialKey,
      changed ? { table: { query, sort, selected, view, metric, editing, edits } } : undefined,
    );
  }, [trialKey, changed, query, sort, selected, view, metric, editing, edits]);

  function toggle(index: number) {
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
    setEditing(false);
    setEdits({});
  }
  const column = card.columns[metric];
  const items: ChartItem[] = visible.map((index) => ({
    index,
    label: rowLabel(card, rows[index], index),
    value: typeof rows[index][metric] === 'number' ? (rows[index][metric] as number) : null,
  }));

  return (
    <section className="pi-generated-ui" data-generated-ui="table" aria-label={card.title}>
      <CardHeading card={card} />
      <div className="pi-generated-toolbar">
        <label className="pi-generated-search">
          <Icon name="search" size={15} />
          <input
            type="search"
            aria-label="筛选表格"
            placeholder="筛选表格"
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
      {view === 'table' ? (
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
                      <span>
                        {column.label}
                        {column.unit && <small>{column.unit}</small>}
                      </span>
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
                      data-invalid={invalid.has(`${index}:${ci}`)}
                    >
                      {generatedCellText(value)}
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
            <small>{visible.length} 行</small>
          </div>
          {!items.length ? (
            <p className="pi-generated-empty">没有符合筛选条件的数据</p>
          ) : !items.some((item) => item.value !== null) ? (
            <p className="pi-generated-empty">该指标暂无可用数值</p>
          ) : view === 'bar' ? (
            <BarChart items={items} column={column} selected={selected} toggle={toggle} />
          ) : (
            <LineChart items={items} column={column} selected={selected} toggle={toggle} />
          )}
        </div>
      )}
      <div className="pi-generated-selection">
        <div data-generated-summary className="pi-generated-summary">
          <div className="pi-generated-selection-count" aria-live="polite">
            已选 <strong>{selected.size}</strong> 行{hidden > 0 && <small> · 其中 {hidden} 行隐藏</small>}
          </div>
          {selected.size > 0 && totals.length > 0 && (
            <div className="pi-generated-totals">
              {totals.map(({ column, count, total }) => (
                <div key={column.label}>
                  <span>{column.label}合计</span>
                  <strong>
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
        <button
          type="button"
          className="pi-generated-edit"
          data-generated-edit
          aria-pressed={editing}
          disabled={!editing && !selected.size}
          onClick={() => setEditing(!editing)}
        >
          {editing ? '完成编辑' : '编辑所选'}
        </button>
      </div>
      {editing && (
        <div className="pi-generated-editor" aria-label="编辑所选数据">
          {!selected.size && <p className="pi-generated-empty">请选择要编辑的行</p>}
          {[...selected]
            .sort((a, b) => a - b)
            .map((index) => (
              <fieldset key={index}>
                <legend>{rowLabel(card, rows[index], index)}</legend>
                <div className="pi-generated-edit-fields">
                  {card.columns.map((column, ci) => {
                    const address = `${index}:${ci}`;
                    const original = card.rows[index][ci];
                    return (
                      <label key={ci}>
                        <span>{columnTitle(column)}</span>
                        <input
                          type="text"
                          inputMode={column.type === 'number' ? 'decimal' : 'text'}
                          data-generated-cell={address}
                          aria-invalid={invalid.has(address)}
                          maxLength={column.type === 'number' ? 48 : MAX_GENERATED_CELL_CHARS}
                          value={edits[address] ?? (original === null ? '' : String(original))}
                          onChange={(event) => {
                            const raw = event.currentTarget.value;
                            setEdits((previous) => ({ ...previous, [address]: raw }));
                          }}
                        />
                      </label>
                    );
                  })}
                </div>
              </fieldset>
            ))}
        </div>
      )}
      {invalidSelected && (
        <p className="pi-generated-validation" role="status">
          所选行存在无效数值，请修正后继续。
        </p>
      )}
      <CardActions
        reset={reset}
        changed={changed}
        canDraft={!!onDraft && !!selected.size && !invalidSelected}
        draft={() => onDraft?.(generatedTableDraft(card, rows, selected))}
      />
    </section>
  );
}

interface SliderInput {
  raw: string;
  value: number;
}

function sliderNumber(slider: GeneratedSlider, raw: string) {
  const parsed = parseGeneratedNumber(raw);
  return validSliderValue(slider, parsed) ? parsed : undefined;
}

function Slider({
  slider,
  input,
  update,
}: {
  slider: GeneratedSlider;
  input: SliderInput;
  update: (raw: string) => void;
}) {
  const id = useId();
  const invalid = sliderNumber(slider, input.raw) === undefined;
  return (
    <div className="pi-generated-slider">
      <div className="pi-generated-slider-heading">
        <label htmlFor={id}>{slider.label}</label>
        <label className="pi-generated-number-input">
          <input
            type="number"
            data-generated-number={slider.id}
            aria-label={`输入${slider.label}`}
            aria-invalid={invalid}
            min={slider.min}
            max={slider.max}
            step={slider.step}
            value={input.raw}
            onChange={(event) => update(event.currentTarget.value)}
          />
          {slider.unit && <span>{slider.unit}</span>}
        </label>
      </div>
      <input
        id={id}
        type="range"
        data-generated-slider={slider.id}
        min={slider.min}
        max={slider.max}
        step={slider.step}
        value={input.value}
        onChange={(event) => update(event.currentTarget.value)}
      />
      <div className="pi-generated-range-limits">
        <span>{formatGeneratedNumber(slider.min)}</span>
        <span>{formatGeneratedNumber(slider.max)}</span>
      </div>
      {invalid && (
        <p className="pi-generated-validation">
          请输入范围内的数值，步长 {formatGeneratedNumber(slider.step)}。
        </p>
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
  const initialInputs = () =>
    card.sliders.map((slider) => ({ raw: String(slider.value), value: slider.value }));
  const [inputs, setInputs] = useState<SliderInput[]>(() => trials.get(trialKey)?.inputs ?? initialInputs());
  const values = inputs.map((input) => input.value);
  const invalid = inputs.some((input, index) => sliderNumber(card.sliders[index], input.raw) === undefined);
  const results = invalid ? card.metrics.map(() => null) : evaluateGeneratedCalculator(card, values);
  const changed = inputs.some((input, index) => input.raw !== String(card.sliders[index].value));
  useLayoutEffect(() => {
    remember(trialKey, changed ? { inputs } : undefined);
  }, [trialKey, changed, inputs]);
  function update(index: number, raw: string) {
    setInputs((previous) =>
      previous.map((input, i) =>
        i === index ? { raw, value: sliderNumber(card.sliders[i], raw) ?? input.value } : input,
      ),
    );
  }
  return (
    <section className="pi-generated-ui" data-generated-ui="calculator" aria-label={card.title}>
      <CardHeading card={card} />
      <div className="pi-generated-calculator">
        <div className="pi-generated-sliders">
          {card.sliders.map((slider, index) => (
            <Slider
              key={slider.id}
              slider={slider}
              input={inputs[index]}
              update={(raw) => update(index, raw)}
            />
          ))}
        </div>
        <dl className="pi-generated-results" aria-live="polite">
          {card.metrics.map((metric, index) => (
            <div className="pi-generated-result" key={index}>
              <dt>{metric.label}</dt>
              <dd data-generated-result={index}>
                <strong>
                  {results[index] === null ? '—' : formatGeneratedNumber(results[index], metric.decimals)}
                </strong>
                {!!metric.unit && <small> {metric.unit}</small>}
              </dd>
              <dd className="pi-generated-formula">{metric.formula}</dd>
            </div>
          ))}
        </dl>
        {!invalid && results.some((value) => value === null) && (
          <p className="pi-generated-validation" role="status">
            部分算式在当前参数下不可计算。
          </p>
        )}
      </div>
      <CardActions
        reset={() => setInputs(initialInputs())}
        changed={changed}
        canDraft={!!onDraft && !invalid}
        draft={() => onDraft?.(generatedCalculatorDraft(card, values))}
      />
    </section>
  );
}

export function GeneratedUI({
  sessionId,
  message,
  onDraft,
}: {
  sessionId: string;
  message: Message;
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
      trialKey={sessionId + ':' + message.id + ':' + message.text}
      onDraft={onDraft}
    />
  );
}

export function InteractiveCard({
  card,
  trialKey: key,
  onDraft,
}: {
  card: GeneratedUISpec;
  trialKey: string;
  onDraft?: Draft;
}) {
  return card.kind === 'table' ? (
    <TableCard key={key} trialKey={key} card={card} onDraft={onDraft} />
  ) : (
    <CalculatorCard key={key} trialKey={key} card={card} onDraft={onDraft} />
  );
}
