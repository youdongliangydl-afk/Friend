import { CapabilityPanel } from './CapabilityPanel';
import { useEffect, type ReactNode, useId, useRef, useState, type KeyboardEvent } from 'react';
import type { CapabilitySummary, CapabilityDetail } from '../capability-types';
import './capability-library.css';

type Props = {
  sources?: ReactNode;
  items: CapabilitySummary[];
  inspect: (id: string) => Promise<CapabilityDetail>;
  manage: (arg: {
    id: string;
    action: 'enable' | 'disable' | 'rollback' | 'delete';
    expectedVersion: number;
    version?: number;
  }) => Promise<unknown>;
  run: (arg: { id: string; version: number; input: unknown }) => Promise<{ output: unknown }>;
};

type Tab = 'detail' | 'test' | 'versions';
type Action = 'enable' | 'disable' | 'rollback' | 'delete';
type Confirm = { kind: 'delete' } | { kind: 'rollback'; version: number };

interface RowState {
  open: boolean;
  tab: Tab;
  detail: CapabilityDetail | undefined;
  loading: boolean;
  loadError: string | undefined;
  showCode: boolean;
  showTests: boolean;
  draft: string;
  running: boolean;
  runError: string | undefined;
  result: { output: unknown } | undefined;
  pending: Action | undefined;
  actionError: string | undefined;
  confirm: Confirm | undefined;
}

const DEFAULT_ROW: RowState = {
  open: false,
  tab: 'detail',
  detail: undefined,
  loading: false,
  loadError: undefined,
  showCode: false,
  showTests: false,
  draft: '',
  running: false,
  runError: undefined,
  result: undefined,
  pending: undefined,
  actionError: undefined,
  confirm: undefined,
};

const TABS: { id: Tab; label: string }[] = [
  { id: 'detail', label: '详情' },
  { id: 'test', label: '测试' },
  { id: 'versions', label: '版本' },
];

function message(error: unknown, fallback: string): string {
  if (!(error instanceof Error)) return fallback;
  return error.message.replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/, '') || fallback;
}

function relativeTime(at: number): string {
  const minutes = Math.round((Date.now() - at) / 60000);
  if (!Number.isFinite(minutes) || minutes < 1) return '刚刚';
  if (minutes < 60) return `${minutes} 分钟前`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} 小时前`;
  return `${Math.round(hours / 24)} 天前`;
}

function absoluteTime(at: number): string {
  const date = new Date(at);
  if (Number.isNaN(date.getTime())) return '—';
  return date.toLocaleString('zh-CN', { dateStyle: 'medium', timeStyle: 'short' });
}

function stringify(value: unknown): string {
  if (value === undefined) return '（无内容）';
  try {
    return JSON.stringify(value, null, 2) ?? String(value);
  } catch {
    return String(value);
  }
}

function firstInput(detail: CapabilityDetail): string {
  const first = detail.tests[0];
  if (!first) return '';
  return JSON.stringify(first.input, null, 2) ?? '';
}

export function CapabilityLibrary({ items, inspect, manage, run, sources }: Props) {
  const [rows, setRows] = useState<Record<string, RowState>>({});
  const mounted = useRef(true);
  const tokens = useRef(new Map<string, number>());
  const itemsRef = useRef(items);
  itemsRef.current = items;
  const baseId = useId();

  useEffect(() => {
    return () => {
      mounted.current = false;
    };
  }, []);

  // 列表变化后清掉已不存在的行，避免删除后残留展开态、确认态与旧详情。
  useEffect(() => {
    const alive = new Set(items.map((item) => item.id));
    setRows((prev) => {
      const stale = Object.keys(prev).filter((id) => !alive.has(id));
      if (stale.length === 0) return prev;
      const next = { ...prev };
      for (const id of stale) delete next[id];
      return next;
    });
    for (const id of Array.from(tokens.current.keys())) {
      if (!alive.has(id)) tokens.current.delete(id);
    }
  }, [items]);

  const patch = (id: string, next: Partial<RowState>) => {
    setRows((prev) => ({ ...prev, [id]: { ...(prev[id] ?? DEFAULT_ROW), ...next } }));
  };

  const nextToken = (id: string) => {
    const token = (tokens.current.get(id) ?? 0) + 1;
    tokens.current.set(id, token);
    return token;
  };

  const isCurrent = (id: string, token: number) => mounted.current && tokens.current.get(id) === token;

  const refresh = (id: string) => {
    const token = nextToken(id);
    patch(id, { loading: true, loadError: undefined });
    inspect(id)
      .then((detail) => {
        if (!isCurrent(id, token)) return;
        setRows((prev) => {
          const current = prev[id] ?? DEFAULT_ROW;
          return {
            ...prev,
            [id]: {
              ...current,
              detail,
              loading: false,
              loadError: undefined,
              draft: current.draft.trim() ? current.draft : firstInput(detail),
            },
          };
        });
      })
      .catch((error: unknown) => {
        if (!isCurrent(id, token)) return;
        patch(id, { loading: false, loadError: message(error, '详情读取失败，请稍后重试') });
      });
  };

  const toggle = (item: CapabilitySummary) => {
    const state = rows[item.id] ?? DEFAULT_ROW;
    const open = !state.open;
    patch(item.id, { open });
    if (open && !state.detail && !state.loading) refresh(item.id);
  };

  const act = async (item: CapabilitySummary, action: Action, version?: number) => {
    const state = rows[item.id] ?? DEFAULT_ROW;
    if (state.pending) return;
    patch(item.id, { pending: action, actionError: undefined, confirm: undefined });
    const arg =
      version === undefined
        ? { id: item.id, action, expectedVersion: item.version }
        : { id: item.id, action, expectedVersion: item.version, version };
    try {
      await manage(arg);
      if (!mounted.current) return;
      // 成功后丢弃旧详情与旧结果，展开中的行重新读取，状态只跟随最新的 items。
      nextToken(item.id);
      patch(item.id, {
        pending: undefined,
        detail: undefined,
        result: undefined,
        runError: undefined,
        loading: false,
        loadError: undefined,
        showCode: false,
      });
      if (state.open) refresh(item.id);
    } catch (error) {
      if (!mounted.current) return;
      patch(item.id, { pending: undefined, actionError: message(error, '操作失败，请重试') });
    }
  };

  const trial = async (item: CapabilitySummary) => {
    const state = rows[item.id] ?? DEFAULT_ROW;
    if (state.running || state.pending) return;
    const text = state.draft.trim();
    if (!text) {
      patch(item.id, { runError: '请输入 JSON，例如 {}', result: undefined });
      return;
    }
    let input: unknown;
    try {
      input = JSON.parse(text);
    } catch {
      patch(item.id, { runError: '输入不是合法 JSON，请检查后重试', result: undefined });
      return;
    }
    const version = item.version;
    patch(item.id, { running: true, runError: undefined, result: undefined });
    try {
      const result = await run({ id: item.id, version, input });
      if (!mounted.current) return;
      // 期间被回滚或删除时丢弃这次结果，避免展示旧版本的输出。
      const latest = itemsRef.current.find((entry) => entry.id === item.id);
      if (!latest || latest.version !== version) {
        patch(item.id, { running: false, result: undefined });
        return;
      }
      patch(item.id, { running: false, result });
    } catch (error) {
      if (!mounted.current) return;
      patch(item.id, { running: false, runError: message(error, '运行失败，请稍后重试') });
    }
  };

  return (
    <section className="capability-library" aria-label="我的能力">
      <header className="cap-head">
        <h2 className="cap-title">我的能力</h2>
        {items.length > 0 && <span className="cap-count">{items.length}</span>}
      </header>

      {sources}
      {items.length === 0 ? sources ? null : (
        <p className="cap-empty" role="status">
          在普通 Work 对话中制作、试跑并保存的工具会出现在这里。
        </p>
      ) : (
        <div className="cap-list">
          {items.map((item, index) => {
            const state = rows[item.id] ?? DEFAULT_ROW;
            const panelId = `${baseId}-panel-${index}`;
            const busy = state.pending !== undefined;
            const detail = state.detail;
            const versions = detail ? [...detail.versions].sort((a, b) => b.version - a.version) : [];

            return (
              <article
                className={item.enabled ? 'cap-row' : 'cap-row is-off'}
                key={item.id}
                onKeyDown={(event: KeyboardEvent<HTMLElement>) => {
                  if (event.key === 'Escape' && state.confirm) {
                    event.preventDefault();
                    patch(item.id, { confirm: undefined });
                  }
                }}
              >
                <div className="cap-row-head">
                  <button
                    type="button"
                    className="cap-row-main"
                    aria-expanded={state.open}
                    aria-controls={panelId}
                    onClick={() => toggle(item)}
                  >
                    <span className="cap-row-title">
                      <span className="cap-row-name">{item.name}</span>
                      {!item.enabled && <span className="cap-tag">已停用</span>}
                    </span>
                    {item.description && <span className="cap-row-desc">{item.description}</span>}
                    <span className="cap-row-meta">
                      v{item.version} · {item.testCount} 个用例 · {relativeTime(item.updatedAt)}
                    </span>
                  </button>

                  <label className="cap-switch">
                    <input
                      type="checkbox"
                      role="switch"
                      checked={item.enabled}
                      disabled={busy}
                      aria-label={`启用 ${item.name}`}
                      onChange={() => void act(item, item.enabled ? 'disable' : 'enable')}
                    />
                    <span className="cap-switch-track" aria-hidden="true" />
                  </label>
                </div>

                {state.open && (
                  <div className="cap-panel" id={panelId}>
                    <div className="cap-tabs" role="group" aria-label={`${item.name} 的分区`}>
                      {TABS.map((tab) => (
                        <button
                          key={tab.id}
                          type="button"
                          className="cap-tab"
                          aria-pressed={state.tab === tab.id}
                          onClick={() => patch(item.id, { tab: tab.id })}
                        >
                          {tab.label}
                        </button>
                      ))}
                    </div>

                    {state.actionError && (
                      <p className="cap-error" role="status">
                        {state.actionError}
                      </p>
                    )}

                    {state.tab === 'detail' && (
                      <div className="cap-section">
                        {detail ? (
                          <>
                            {detail.description && <p className="cap-desc">{detail.description}</p>}
                            <dl className="cap-facts">
                              <div>
                                <dt>版本</dt>
                                <dd>v{item.version}</dd>
                              </div>
                              <div>
                                <dt>用例</dt>
                                <dd>{item.testCount} 个</dd>
                              </div>
                              <div>
                                <dt>更新</dt>
                                <dd>{absoluteTime(item.updatedAt)}</dd>
                              </div>
                            </dl>

                            <button
                              type="button"
                              className="cap-link"
                              aria-expanded={state.showCode}
                              onClick={() => patch(item.id, { showCode: !state.showCode })}
                            >
                              {state.showCode ? '收起代码' : '查看代码'}
                            </button>
                            {state.showCode && (
                              <pre className="cap-code">{detail.code || '（这个能力还没有代码）'}</pre>
                            )}

                            <div className="cap-slot" data-capability-panel={item.id}>
                              {item.enabled && detail.panel && detail.version === item.version && (
                                <CapabilityPanel
                                  key={item.id + item.version}
                                  item={item}
                                  panel={detail.panel}
                                  run={(arg) => run({ ...arg, version: item.version })}
                                />
                              )}
                            </div>

                            <div className="cap-danger-zone">
                              {state.confirm?.kind === 'delete' ? (
                                <div className="cap-confirm">
                                  <span>删除后无法恢复，确定删除「{item.name}」吗？</span>
                                  <button
                                    type="button"
                                    className="cap-btn"
                                    autoFocus
                                    onClick={() => patch(item.id, { confirm: undefined })}
                                  >
                                    取消
                                  </button>
                                  <button
                                    type="button"
                                    className="cap-btn is-danger"
                                    disabled={busy}
                                    onClick={() => void act(item, 'delete')}
                                  >
                                    {state.pending === 'delete' ? '删除中…' : '删除'}
                                  </button>
                                </div>
                              ) : (
                                <button
                                  type="button"
                                  className="cap-link is-danger"
                                  onClick={() =>
                                    patch(item.id, { confirm: { kind: 'delete' }, actionError: undefined })
                                  }
                                >
                                  删除能力
                                </button>
                              )}
                            </div>
                          </>
                        ) : (
                          <DetailGate state={state} onRetry={() => refresh(item.id)} />
                        )}
                      </div>
                    )}

                    {state.tab === 'test' && (
                      <div className="cap-section">
                        {detail ? (
                          <>
                            <label className="cap-field">
                              <span className="cap-field-label">输入（JSON）</span>
                              <textarea
                                value={state.draft}
                                rows={3}
                                spellCheck={false}
                                placeholder="{}"
                                disabled={state.running}
                                onChange={(event) =>
                                  patch(item.id, {
                                    draft: event.target.value,
                                    runError: undefined,
                                    result: undefined,
                                  })
                                }
                              />
                            </label>
                            <div className="cap-trial-actions">
                              {state.runError && (
                                <span className="cap-error-text" role="status">
                                  {state.runError}
                                </span>
                              )}
                              <button
                                type="button"
                                className="cap-btn is-primary"
                                disabled={state.running || busy}
                                onClick={() => void trial(item)}
                              >
                                {state.running ? '运行中…' : '运行'}
                              </button>
                            </div>
                            {state.result && (
                              <div className="cap-result">
                                <span className="cap-field-label">结果</span>
                                <pre className="cap-output">{stringify(state.result.output)}</pre>
                              </div>
                            )}

                            {detail.tests.length > 0 && (
                              <>
                                <button
                                  type="button"
                                  className="cap-link"
                                  aria-expanded={state.showTests}
                                  onClick={() => patch(item.id, { showTests: !state.showTests })}
                                >
                                  {state.showTests ? '收起用例' : `查看 ${detail.tests.length} 个内置用例`}
                                </button>
                                {state.showTests && (
                                  <ul className="cap-tests">
                                    {detail.tests.map((test, testIndex) => (
                                      <li key={testIndex}>
                                        <div className="cap-test-head">
                                          <span className="cap-test-index">用例 {testIndex + 1}</span>
                                          <button
                                            type="button"
                                            className="cap-link"
                                            onClick={() =>
                                              patch(item.id, {
                                                draft: JSON.stringify(test.input, null, 2) ?? '',
                                                runError: undefined,
                                                result: undefined,
                                              })
                                            }
                                          >
                                            填入输入
                                          </button>
                                        </div>
                                        <pre className="cap-io">输入 {stringify(test.input)}</pre>
                                        <pre className="cap-io">期望 {stringify(test.expected)}</pre>
                                      </li>
                                    ))}
                                  </ul>
                                )}
                              </>
                            )}
                          </>
                        ) : (
                          <DetailGate state={state} onRetry={() => refresh(item.id)} />
                        )}
                      </div>
                    )}

                    {state.tab === 'versions' && (
                      <div className="cap-section">
                        {detail ? (
                          <ul className="cap-versions">
                            {versions.map((entry) => {
                              const current = entry.version === item.version;
                              const confirming =
                                state.confirm?.kind === 'rollback' && state.confirm.version === entry.version;
                              return (
                                <li className="cap-version" key={entry.version}>
                                  <span className="cap-version-no">v{entry.version}</span>
                                  <span className="cap-version-meta">
                                    {relativeTime(entry.updatedAt)} · {entry.testCount} 个用例
                                  </span>
                                  {current ? (
                                    <span className="cap-tag">当前</span>
                                  ) : confirming ? (
                                    <span className="cap-confirm">
                                      <span>回滚到 v{entry.version}？</span>
                                      <button
                                        type="button"
                                        className="cap-btn"
                                        autoFocus
                                        onClick={() => patch(item.id, { confirm: undefined })}
                                      >
                                        取消
                                      </button>
                                      <button
                                        type="button"
                                        className="cap-btn is-primary"
                                        disabled={busy}
                                        onClick={() => void act(item, 'rollback', entry.version)}
                                      >
                                        {state.pending === 'rollback' ? '回滚中…' : '确认回滚'}
                                      </button>
                                    </span>
                                  ) : (
                                    <button
                                      type="button"
                                      className="cap-link"
                                      disabled={busy}
                                      onClick={() =>
                                        patch(item.id, {
                                          confirm: { kind: 'rollback', version: entry.version },
                                          actionError: undefined,
                                        })
                                      }
                                    >
                                      回滚
                                    </button>
                                  )}
                                </li>
                              );
                            })}
                          </ul>
                        ) : (
                          <DetailGate state={state} onRetry={() => refresh(item.id)} />
                        )}
                      </div>
                    )}
                  </div>
                )}
              </article>
            );
          })}
        </div>
      )}
    </section>
  );
}

function DetailGate({ state, onRetry }: { state: RowState; onRetry: () => void }) {
  if (state.loading) {
    return (
      <p className="cap-state" role="status">
        正在读取详情…
      </p>
    );
  }
  if (state.loadError) {
    return (
      <p className="cap-state" role="status">
        <span className="cap-error-text">{state.loadError}</span>
        <button type="button" className="cap-btn" onClick={onRetry}>
          重试
        </button>
      </p>
    );
  }
  return null;
}
