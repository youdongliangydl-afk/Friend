import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import type { CapabilityRun, CapabilitySummary } from '../capability-types';
import './capability-panel.css';

import type { CapabilityPanelField, CapabilityPanelSpec } from '../capability-panel';
type Props = {
  item: CapabilitySummary & { pinned?: boolean };
  panel: CapabilityPanelSpec;
  run: (arg: CapabilityRun) => Promise<{ output: unknown }>;
  onDraft?: (text: string) => void;
  onPinChange?: () => void;
};

type Values = Record<string, string | boolean>;
type Row = Record<string, unknown>;
type Point = { label: string; value: number };
import type { SpaceRecordEntry, SpaceRecordsResponse, SpaceRecordsArg } from '../capability-types';

const MAX_ROWS = 50,
  MAX_COLS = 8,
  MAX_POINTS = 60,
  MAX_TEXT = 4000,
  MAX_CELL = 120,
  MAX_RECORD_NAME = 40;

const isRecord = (value: unknown): value is Row =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const isNum = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);
const asText = (value: unknown): string =>
  typeof value === 'string' ? value : (JSON.stringify(value, null, 2) ?? '');
const cell = (value: unknown): string =>
  value === undefined
    ? ''
    : value === null
      ? 'null'
      : typeof value === 'string'
        ? value
        : typeof value === 'object'
          ? (JSON.stringify(value) ?? '')
          : String(value);
const clip = (text: string, max = MAX_CELL): string => (text.length > max ? `${text.slice(0, max)}…` : text);
const message = (error: unknown, fallback: string): string =>
  error instanceof Error
    ? error.message.replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/, '') || fallback
    : fallback;

function initialValues(fields: CapabilityPanelField[]): Values {
  const values: Values = {};
  for (const { key, kind, initial } of fields) {
    if (kind === 'toggle') values[key] = Boolean(initial);
    else if (kind === 'json')
      values[key] = initial === undefined ? '' : (JSON.stringify(initial, null, 2) ?? '');
    else values[key] = initial === undefined || initial === null ? '' : String(initial);
  }
  return values;
}

function valuesFromInput(fields: CapabilityPanelField[], input: Row): Values {
  const values = initialValues(fields);
  for (const { key, kind } of fields) {
    if (!Object.prototype.hasOwnProperty.call(input, key)) continue;
    const value = input[key];
    values[key] =
      kind === 'toggle'
        ? Boolean(value)
        : kind === 'json'
          ? (JSON.stringify(value, null, 2) ?? '')
          : value === undefined || value === null
            ? ''
            : String(value);
  }
  return values;
}

function collect(
  fields: CapabilityPanelField[],
  values: Values,
): { input: Record<string, unknown>; errors: Record<string, string> } {
  const input: Record<string, unknown> = {};
  const errors: Record<string, string> = {};
  for (const field of fields) {
    const raw = values[field.key];
    const text = String(raw ?? '').trim();
    if (field.kind === 'toggle') input[field.key] = Boolean(raw);
    else if (field.kind === 'number') {
      const num = Number(text);
      if (!text || !Number.isFinite(num)) errors[field.key] = '请输入数字';
      else input[field.key] = num;
    } else if (field.kind === 'json') {
      if (!text) errors[field.key] = '请输入 JSON';
      else
        try {
          input[field.key] = JSON.parse(text) as unknown;
        } catch {
          errors[field.key] = 'JSON 无法解析，请检查格式';
        }
    } else if (field.kind === 'select') {
      if (!text || !field.options?.includes(text)) errors[field.key] = '请选择一项';
      else input[field.key] = text;
    } else input[field.key] = String(raw ?? '');
  }
  return { input, errors };
}

function series(output: unknown): Point[] | undefined {
  if (Array.isArray(output) && output.length > 0) {
    if (output.every(isNum)) return output.map((value, index) => ({ label: `#${index + 1}`, value }));
    if (!output.every(isRecord)) return undefined;
    const rows = output as Row[];
    const keys = Object.keys(rows[0]);
    const valueKey = keys.find((key) => rows.every((row) => isNum(row[key])));
    if (!valueKey) return undefined;
    const labelKey = keys.find(
      (key) => key !== valueKey && rows.every((row) => typeof row[key] === 'string'),
    );
    return rows.map((row, index) => ({
      label: labelKey ? String(row[labelKey]) : `#${index + 1}`,
      value: row[valueKey] as number,
    }));
  }
  if (isRecord(output)) {
    const entries = Object.entries(output);
    return entries.length > 0 && entries.every(([, value]) => isNum(value))
      ? entries.map(([label, value]) => ({ label, value: value as number }))
      : undefined;
  }
  return undefined;
}

function Chart({ points, kind }: { points: Point[]; kind: 'bar' | 'line' }) {
  const width = 320,
    height = 132,
    pad = 10;
  const values = points.map((point) => point.value);
  const max = Math.max(...values);
  const min = Math.min(...values, 0);
  const span = max - min || 1;
  const y = (value: number) => height - pad - ((value - min) / span) * (height - pad * 2);
  const band = (width - pad * 2) / points.length;
  const spread = points.length > 1 ? (width - pad * 2) / (points.length - 1) : 0;
  const bar = Math.max(2, Math.min(18, band * 0.6));
  const path = points
    .map(
      (point, index) =>
        `${index ? 'L' : 'M'}${(pad + index * spread).toFixed(1)} ${y(point.value).toFixed(1)}`,
    )
    .join(' ');
  const summary = points
    .slice(0, 6)
    .map((point) => `${point.label} ${point.value}`)
    .join('，');
  const bars = points.map((point, index) => (
    <rect
      key={index}
      className="bar"
      x={pad + band * (index + 0.5) - bar / 2}
      y={Math.min(y(point.value), y(0))}
      width={bar}
      height={Math.max(1, Math.abs(y(point.value) - y(0)))}
    />
  ));
  return (
    <svg
      className="capability-panel-chart"
      viewBox={`0 0 ${width} ${height}`}
      role="img"
      aria-label={`${kind === 'bar' ? '柱状图' : '折线图'}，共 ${points.length} 项：${summary}`}
    >
      <title>{kind === 'bar' ? '柱状图' : '折线图'}</title>
      <line className="axis" x1={pad} x2={width - pad} y1={y(0)} y2={y(0)} />
      {kind === 'bar' ? bars : <path className="line" d={path} />}
    </svg>
  );
}

function ResultTable({ rows }: { rows: Row[] }) {
  const columns = [...new Set(rows.flatMap((row) => Object.keys(row)))].slice(0, MAX_COLS);
  const head = (
    <tr>
      {columns.map((column) => (
        <th key={column} scope="col">
          {column}
        </th>
      ))}
    </tr>
  );
  const body = rows.slice(0, MAX_ROWS).map((row, index) => (
    <tr key={index}>
      {columns.map((column) => (
        <td key={column}>{clip(cell(row[column]))}</td>
      ))}
    </tr>
  ));
  return (
    <div className="capability-panel-scroll" tabIndex={0} role="region" aria-label="结果表格">
      <table>
        <thead>{head}</thead>
        <tbody>{body}</tbody>
      </table>
    </div>
  );
}

function Output({ output, view }: { output: unknown; view: CapabilityPanelSpec['view'] }) {
  const notes: string[] = [];
  const text = asText(output);
  if (text.length > MAX_TEXT) notes.push(`结果较大，仅显示前 ${MAX_TEXT} 个字符`);
  const rows =
    Array.isArray(output) && output.length > 0 && output.every(isRecord) ? (output as Row[]) : undefined;
  const chart = view === 'bar' || view === 'line' ? series(output) : undefined;
  const limit = (shown: number, total: number, unit: string) => {
    if (total > shown) notes.push(`仅显示前 ${shown} ${unit}，共 ${total} ${unit}`);
  };
  let body: ReactNode;
  if (isNum(output)) body = <p className="capability-panel-number">{output}</p>;
  else if (view === 'text') body = <pre>{clip(text, MAX_TEXT)}</pre>;
  else if (view === 'bar' || view === 'line') {
    if (!chart) {
      notes.push('当前结果不适合绘图，已按文本展示');
      body = <pre>{clip(text, MAX_TEXT)}</pre>;
    } else {
      limit(MAX_POINTS, chart.length, '项');
      body = <Chart points={chart.slice(0, MAX_POINTS)} kind={view} />;
    }
  } else if (rows) {
    limit(MAX_COLS, new Set(rows.flatMap((row) => Object.keys(row))).size, '列');
    limit(MAX_ROWS, rows.length, '行');
    body = <ResultTable rows={rows} />;
  } else if (isRecord(output)) {
    const entries = Object.entries(output);
    limit(MAX_ROWS, entries.length, '项');
    body = (
      <dl className="capability-panel-kv">
        {entries.slice(0, MAX_ROWS).map(([key, value]) => (
          <div key={key}>
            <dt>{key}</dt>
            <dd>{clip(cell(value))}</dd>
          </div>
        ))}
      </dl>
    );
  } else if (Array.isArray(output) && output.every((item) => typeof item !== 'object' || item === null)) {
    limit(MAX_ROWS, output.length, '项');
    body = (
      <ul className="capability-panel-list">
        {output.slice(0, MAX_ROWS).map((item, index) => (
          <li key={index}>{clip(cell(item))}</li>
        ))}
      </ul>
    );
  } else body = <pre>{clip(text, MAX_TEXT)}</pre>;
  return (
    <>
      {body}
      {notes.length > 0 ? <p className="capability-panel-note">{notes.join('；')}</p> : null}
    </>
  );
}

export function CapabilityPanel({ item, panel, run, onDraft, onPinChange }: Props) {
  const base = useId();
  const stamp = `${item.id}@${item.version}`;
  const [values, setValues] = useState<Values>(() => initialValues(panel.fields));
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [pending, setPending] = useState(false);
  const [result, setResult] = useState<{ output: unknown; input: Row }>();
  const [runError, setRunError] = useState<string>();
  const [notice, setNotice] = useState<string>();
  const [entries, setEntries] = useState<SpaceRecordEntry[]>([]);
  const [pinned, setPinned] = useState(Boolean(item.pinned));
  const [recordsLoaded, setRecordsLoaded] = useState(false);
  const [recordsLoading, setRecordsLoading] = useState(false);
  const [recordPending, setRecordPending] = useState<string>();
  const [recordError, setRecordError] = useState<string>();
  const [recordNotice, setRecordNotice] = useState<string>();
  const [recordsOpen, setRecordsOpen] = useState(false);
  const [saveOpen, setSaveOpen] = useState(false);
  const [recordName, setRecordName] = useState('');
  const [deleting, setDeleting] = useState<string>();
  const token = useRef(0);
  const recordToken = useRef(0);
  const recordActive = useRef(false);
  const latest = useRef(stamp);

  useEffect(() => {
    latest.current = stamp;
    token.current += 1;
    recordToken.current += 1;
    recordActive.current = false;
    setPending(false);
    setResult(undefined);
    setErrors({});
    setRunError(undefined);
    setNotice(undefined);
    setRecordsOpen(false);
    setSaveOpen(false);
    setRecordName('');
    setDeleting(undefined);
    setRecordPending(undefined);
    return () => {
      token.current += 1;
      recordToken.current += 1;
      recordActive.current = false;
    };
  }, [stamp]);

  useEffect(() => {
    setPinned(Boolean(item.pinned));
  }, [item.pinned, stamp]);

  useEffect(() => {
    let alive = true;
    const at = stamp;
    const mine = ++recordToken.current;
    setEntries([]);
    setRecordsLoaded(false);
    setRecordsLoading(true);
    setRecordError(undefined);
    setRecordNotice(undefined);
    void (async () => {
      try {
        const response: SpaceRecordsResponse = await window.friendPi.spaceRecords({
          id: item.id,
          version: item.version,
          action: 'list',
        });
        if (!alive || mine !== recordToken.current || latest.current !== at) return;
        setEntries(response.entries);
        setPinned(response.pinned);
        setRecordsLoaded(true);
      } catch (error) {
        if (alive && mine === recordToken.current && latest.current === at)
          setRecordError(message(error, '无法读取本机记录，请稍后重试'));
      } finally {
        if (alive && mine === recordToken.current && latest.current === at) setRecordsLoading(false);
      }
    })();
    return () => {
      alive = false;
    };
  }, [stamp]);

  const change = (key: string, value: string | boolean) => {
    setResult(undefined);
    setSaveOpen(false);
    setValues((prev) => ({ ...prev, [key]: value }));
    setErrors((prev) => (prev[key] ? { ...prev, [key]: '' } : prev));
  };

  const submit = async () => {
    if (pending) return;
    const { input, errors: found } = collect(panel.fields, values);
    setErrors(found);
    if (Object.keys(found).length > 0) return;
    const at = `${item.id}@${item.version}`;
    token.current += 1;
    const mine = token.current;
    setResult(undefined);
    setPending(true);
    setRunError(undefined);
    setNotice(undefined);
    try {
      const response = await run({ id: item.id, version: item.version, input });
      if (mine !== token.current) return;
      if (latest.current !== at) {
        setNotice('能力版本已切换，本次结果已丢弃，请重新运行');
        return;
      }
      setResult({ output: response.output, input });
    } catch (error) {
      if (mine === token.current) setRunError(message(error, '运行失败，请稍后重试'));
    } finally {
      if (mine === token.current) setPending(false);
    }
  };

  const reset = () => {
    setValues(initialValues(panel.fields));
    setErrors({});
    setResult(undefined);
    setSaveOpen(false);
    setRunError(undefined);
    setNotice(undefined);
  };

  const source = result && isRecord(result.output) ? result.output : undefined;
  const canBackfill = Boolean(source) && panel.fields.some((field) => field.key in (source as Row));
  const backfill = () => {
    if (!source) return;
    setValues((prev) => {
      const next = { ...prev };
      for (const { key, kind } of panel.fields) {
        if (!(key in source)) continue;
        const value = source[key];
        next[key] =
          kind === 'toggle'
            ? Boolean(value)
            : kind === 'json'
              ? typeof value === 'string'
                ? value
                : (JSON.stringify(value, null, 2) ?? '')
              : value === undefined || value === null
                ? ''
                : String(value);
      }
      return next;
    });
    setErrors({});
    setResult(undefined);
    setSaveOpen(false);
    setNotice('已按结果回填输入并清除旧结果，确认后再运行');
  };

  const changeRecords = async (
    action: 'pin' | 'unpin' | 'save' | 'delete',
    options: { key?: string; name?: string; input?: Row } = {},
  ): Promise<SpaceRecordsResponse | undefined> => {
    if (recordActive.current) return undefined;
    recordActive.current = true;
    const at = stamp;
    const mine = ++recordToken.current;
    const pendingKey = action === 'delete' ? `delete:${options.key}` : action === 'save' ? 'save' : 'pin';
    setRecordPending(pendingKey);
    setRecordsLoading(false);
    setRecordError(undefined);
    setRecordNotice(undefined);
    const arg: SpaceRecordsArg = { id: item.id, version: item.version, action, ...options };
    try {
      const response: SpaceRecordsResponse = await window.friendPi.spaceRecords(arg);
      if (mine !== recordToken.current || latest.current !== at) return undefined;
      setEntries(response.entries);
      setPinned(response.pinned);
      setRecordsLoaded(true);
      return response;
    } catch (error) {
      if (mine === recordToken.current && latest.current === at)
        setRecordError(message(error, '本机记录操作失败，请稍后重试'));
      return undefined;
    } finally {
      if (mine === recordToken.current) {
        recordActive.current = false;
        if (latest.current === at) setRecordPending(undefined);
      }
    }
  };

  const togglePin = () => {
    if (recordActive.current) return;
    onPinChange?.();
    void changeRecords(pinned ? 'unpin' : 'pin');
  };

  const beginSave = () => {
    setRecordsOpen(true);
    setSaveOpen(true);
    setRecordError(undefined);
    setRecordNotice(undefined);
  };

  const save = async () => {
    const name = recordName.trim();
    if (!result || recordActive.current) return;
    if (!name) {
      setRecordError('请输入记录名称');
      return;
    }
    const response = await changeRecords('save', { name, input: result.input });
    if (!response) return;
    setSaveOpen(false);
    setRecordName('');
    setRecordsOpen(true);
    setRecordNotice(`已保存“${name}”，共 ${response.entries.length} 条本机记录`);
  };

  const load = (entry: SpaceRecordEntry) => {
    if (pending || recordActive.current || entry.version !== item.version) return;
    setValues(valuesFromInput(panel.fields, entry.input));
    setErrors({});
    setResult(undefined);
    setSaveOpen(false);
    setRunError(undefined);
    setNotice(undefined);
    setRecordNotice(
      `已载入“${entry.name}”（v${entry.version}）的输入，请检查并再次运行；未自动运行或发送草稿`,
    );
  };

  const remove = async (entry: SpaceRecordEntry) => {
    if (recordActive.current) return;
    const response = await changeRecords('delete', { key: entry.key });
    if (!response) return;
    setDeleting(undefined);
    setRecordNotice(`已删除“${entry.name}”`);
  };

  return (
    <section className="capability-panel" aria-label={panel.title}>
      <header className="capability-panel-head">
        <h3>{panel.title}</h3>
        <div className="capability-panel-head-actions">
          <span className="capability-panel-meta">
            {item.name} · v{item.version}
          </span>
          <button
            type="button"
            className="capability-panel-btn capability-panel-pin"
            disabled={Boolean(recordPending)}
            onClick={togglePin}
          >
            {recordPending === 'pin' ? '处理中…' : pinned ? '取消置顶' : '置顶这一能力'}
          </button>
        </div>
      </header>
      <form
        className="capability-panel-form"
        noValidate
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
      >
        {panel.fields.map((field) => {
          const id = `${base}-${field.key}`;
          const error = errors[field.key];
          const described = error ? `${id}-error` : undefined;
          const value = String(values[field.key] ?? '');
          const onChange = (next: string | boolean) => change(field.key, next);
          const shared = {
            id,
            disabled: pending,
            'aria-invalid': Boolean(error),
            'aria-describedby': described,
          };
          return (
            <div
              className={field.kind === 'json' ? 'capability-panel-field is-code' : 'capability-panel-field'}
              key={field.key}
            >
              {field.kind === 'toggle' ? (
                <label className="capability-panel-toggle" htmlFor={id}>
                  <input
                    id={id}
                    type="checkbox"
                    disabled={pending}
                    checked={Boolean(values[field.key])}
                    aria-describedby={described}
                    onChange={(event) => onChange(event.target.checked)}
                  />
                  {field.label}
                </label>
              ) : (
                <>
                  <label htmlFor={id}>{field.label}</label>
                  {field.kind === 'select' ? (
                    <select {...shared} value={value} onChange={(event) => onChange(event.target.value)}>
                      <option value="">请选择…</option>
                      {(field.options ?? []).map((option) => (
                        <option key={option} value={option}>
                          {option}
                        </option>
                      ))}
                    </select>
                  ) : field.kind === 'textarea' || field.kind === 'json' ? (
                    <textarea
                      {...shared}
                      rows={field.kind === 'json' ? 4 : 3}
                      spellCheck={false}
                      value={value}
                      onChange={(event) => onChange(event.target.value)}
                    />
                  ) : (
                    <input
                      {...shared}
                      type={field.kind === 'number' ? 'number' : 'text'}
                      step={field.kind === 'number' ? 'any' : undefined}
                      value={value}
                      onChange={(event) => onChange(event.target.value)}
                    />
                  )}
                </>
              )}
              {error ? (
                <p className="capability-panel-error" id={`${id}-error`} role="alert">
                  {error}
                </p>
              ) : null}
            </div>
          );
        })}
        <div className="capability-panel-actions">
          <button type="submit" className="capability-panel-btn is-primary" disabled={pending}>
            {pending ? '运行中…' : panel.submit}
          </button>
          <button type="button" className="capability-panel-btn" disabled={pending} onClick={reset}>
            重置
          </button>
        </div>
      </form>
      {runError ? (
        <p className="capability-panel-error" role="alert">
          {runError}
        </p>
      ) : null}
      {notice ? (
        <p className="capability-panel-note" role="status">
          {notice}
        </p>
      ) : null}
      {result ? (
        <div className="capability-panel-result">
          <Output output={result.output} view={panel.view} />
          <div className="capability-panel-actions">
            <button
              type="button"
              className="capability-panel-btn"
              aria-expanded={saveOpen}
              aria-controls={`${base}-record-save`}
              disabled={Boolean(recordPending)}
              onClick={beginSave}
            >
              保存到本机
            </button>
            {onDraft ? (
              <button
                type="button"
                className="capability-panel-btn"
                onClick={() => onDraft(asText(result.output))}
              >
                发送到草稿
              </button>
            ) : null}
            {canBackfill ? (
              <button type="button" className="capability-panel-btn" onClick={backfill}>
                回填输入
              </button>
            ) : null}
          </div>
          <details className="capability-panel-raw">
            <summary>查看原始结果</summary>
            <pre>{clip(asText(result.output), MAX_TEXT)}</pre>
          </details>
        </div>
      ) : null}
      <details
        className="capability-panel-records"
        open={recordsOpen}
        onToggle={(event) => {
          const open = event.currentTarget.open;
          setRecordsOpen(open);
          if (!open) setSaveOpen(false);
        }}
      >
        <summary>
          <span>本机记录</span>
          <span className="capability-panel-record-count">
            {recordsLoaded ? entries.length : '—'} 条 · v{item.version}
          </span>
        </summary>
        <div className="capability-panel-records-body">
          {saveOpen && result ? (
            <form
              id={`${base}-record-save`}
              className="capability-panel-record-save"
              noValidate
              onSubmit={(event) => {
                event.preventDefault();
                void save();
              }}
            >
              <div className="capability-panel-field">
                <label htmlFor={`${base}-record-name`}>记录名称</label>
                <input
                  id={`${base}-record-name`}
                  type="text"
                  value={recordName}
                  maxLength={MAX_RECORD_NAME}
                  autoComplete="off"
                  disabled={Boolean(recordPending)}
                  aria-describedby={`${base}-record-name-note`}
                  onChange={(event) => {
                    setRecordName(event.target.value);
                    setRecordError(undefined);
                  }}
                />
                <p className="capability-panel-note" id={`${base}-record-name-note`}>
                  仅保存本次成功运行对应的输入，最多 40 字。
                </p>
              </div>
              <div className="capability-panel-actions">
                <button
                  type="submit"
                  className="capability-panel-btn is-primary"
                  disabled={Boolean(recordPending)}
                >
                  {recordPending === 'save' ? '保存中…' : '保存记录'}
                </button>
                <button
                  type="button"
                  className="capability-panel-btn"
                  disabled={Boolean(recordPending)}
                  onClick={() => setSaveOpen(false)}
                >
                  取消
                </button>
              </div>
            </form>
          ) : null}
          {recordsLoading ? <p className="capability-panel-note">正在读取本机记录…</p> : null}
          {!recordsLoading && recordsLoaded && entries.length === 0 ? (
            <p className="capability-panel-note">暂无记录。成功运行后可保存本次输入。</p>
          ) : null}
          {entries.length > 0 ? (
            <ul className="capability-panel-record-list" aria-label="本机记录列表">
              {entries.map((entry) => {
                const otherVersion = entry.version !== item.version;
                const isDeleting = deleting === entry.key;
                const isRemoving = recordPending === `delete:${entry.key}`;
                return (
                  <li className="capability-panel-record" key={entry.key}>
                    <div className="capability-panel-record-title">
                      <strong title={entry.name}>{entry.name}</strong>
                      <span>v{entry.version}</span>
                    </div>
                    <p className="capability-panel-record-preview">{clip(entry.preview, 180)}</p>
                    <p className="capability-panel-record-date">
                      {new Date(entry.at).toLocaleString('zh-CN', { hour12: false })}
                    </p>
                    {otherVersion ? (
                      <p className="capability-panel-record-version">
                        此记录属于 v{entry.version}，当前为 v{item.version}。仅展示摘要，不会填入当前版本。
                      </p>
                    ) : null}
                    {isDeleting ? (
                      <div className="capability-panel-record-confirm" role="group" aria-label="删除确认">
                        <p>确定删除“{entry.name}”？此操作无法撤销。</p>
                        <div className="capability-panel-actions">
                          <button
                            type="button"
                            className="capability-panel-btn is-danger"
                            disabled={Boolean(recordPending)}
                            onClick={() => void remove(entry)}
                          >
                            {isRemoving ? '删除中…' : '确认删除'}
                          </button>
                          <button
                            type="button"
                            className="capability-panel-btn"
                            disabled={Boolean(recordPending)}
                            onClick={() => setDeleting(undefined)}
                          >
                            取消
                          </button>
                        </div>
                      </div>
                    ) : (
                      <div className="capability-panel-actions capability-panel-record-actions">
                        {!otherVersion ? (
                          <button
                            type="button"
                            className="capability-panel-btn"
                            disabled={pending || Boolean(recordPending)}
                            onClick={() => load(entry)}
                          >
                            载入
                          </button>
                        ) : null}
                        <button
                          type="button"
                          className="capability-panel-btn"
                          disabled={Boolean(recordPending)}
                          onClick={() => {
                            setDeleting(entry.key);
                            setRecordError(undefined);
                            setRecordNotice(undefined);
                          }}
                        >
                          删除
                        </button>
                      </div>
                    )}
                  </li>
                );
              })}
            </ul>
          ) : null}
        </div>
      </details>
      {recordError ? (
        <p className="capability-panel-error" role="alert">
          {recordError}
        </p>
      ) : null}
      {recordNotice ? (
        <p className="capability-panel-note" role="status">
          {recordNotice}
        </p>
      ) : null}
    </section>
  );
}
