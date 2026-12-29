import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { DesktopPreferences } from '../preferences';
import {
  bindingConflict,
  bindingLabel,
  effectiveBindings,
  eventBinding,
  maxShortcutBindings,
  reservedBinding,
  shortcutActions,
  type ShortcutBindings,
  type ShortcutId,
} from '../shortcuts';
import { wakeBinding } from '../shortcut-conflicts';
import './shortcut-settings.css';
import './shortcut-browse.css';

type Props = {
  prefs: DesktopPreferences;
  disabled?: boolean;
  change: (patch: Partial<DesktopPreferences>) => Promise<boolean>;
  searchSerial?: number;
  searchAnchor?: string;
  inputFields?: ReactNode;
  wakeKey?: string;
  wakeControl?: ReactNode;
};
type Recording = { id: ShortcutId; index: number; binding?: string };

const normalizeShortcutQuery = (value: string) => value.toLowerCase().replace(/[\s+＋]/g, '');

const clearedShortcutBindings = () =>
  Object.fromEntries(shortcutActions.map((action) => [action.id, [] as string[]])) as ShortcutBindings;

const cloneShortcutBindings = (overrides: ShortcutBindings): ShortcutBindings =>
  Object.fromEntries(
    Object.entries(overrides).map(([id, bindings]) => [id, bindings ? [...bindings] : []]),
  ) as ShortcutBindings;

const sameShortcutBindings = (a: ShortcutBindings, b: ShortcutBindings) =>
  shortcutActions.every(
    (action) => JSON.stringify(a[action.id] ?? null) === JSON.stringify(b[action.id] ?? null),
  );

const modifierOrder = ['⌘', '⌥', '⇧'];
const modifierNames: Record<string, string> = {
  '⌘': '⌘',
  cmd: '⌘',
  command: '⌘',
  ctrl: '⌘',
  control: '⌘',
  mod: '⌘',
  meta: '⌘',
  '⌥': '⌥',
  alt: '⌥',
  option: '⌥',
  opt: '⌥',
  '⇧': '⇧',
  shift: '⇧',
};
type ShortcutQuery = { mods: string[]; key: string };

function parseShortcut(value: string): ShortcutQuery {
  const mods = new Set<string>();
  const rest = value.toLowerCase().replace(/[⌘⌥⇧]/g, (symbol) => {
    mods.add(symbol);
    return ' ';
  });
  let key = '';
  for (const part of rest.split(/[\s+＋]+/).filter(Boolean)) {
    const mod = modifierNames[part];
    if (mod) mods.add(mod);
    else key += /^key[a-z]$/.test(part) ? part.slice(3) : /^digit\d$/.test(part) ? part.slice(5) : part;
  }
  return { mods: modifierOrder.filter((mod) => mods.has(mod)), key };
}

function matchesBinding(binding: string, query: ShortcutQuery): boolean {
  const actual = parseShortcut(binding);
  const label = parseShortcut(bindingLabel(binding));
  if (!query.mods.length) return !!query.key && (query.key === actual.key || query.key === label.key);
  if (!query.key) return query.mods.every((mod) => actual.mods.includes(mod));
  return (
    query.mods.length === actual.mods.length &&
    query.mods.every((mod, index) => mod === actual.mods[index]) &&
    (query.key === actual.key || query.key === label.key)
  );
}

function Group({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="pref-block">
      <h2>{title}</h2>
      <div className="pref-block-rows">{children}</div>
    </section>
  );
}

export function shortcutPanel(anchor?: string) {
  if (anchor === '重置所有快捷键' || anchor === '清除所有快捷键') return 'more';
  if (!anchor || anchor === '搜索快捷键' || shortcutActions.some((action) => action.label === anchor)) return 'list';
  return 'input';
}

export function ShortcutSettings({ prefs, disabled: busy, change, searchSerial, searchAnchor, inputFields, wakeKey, wakeControl }: Props) {
  const [inputOpen, setInputOpen] = useState(() => shortcutPanel(searchAnchor) === 'input');
  const [editingRow, setEditingRow] = useState<ShortcutId>();
  const more = useRef<HTMLDetailsElement>(null);
  useLayoutEffect(() => {
    const menu = more.current;
    if (!menu) return;
    const panel = shortcutPanel(searchAnchor);
    menu.open = panel === 'more';
    setInputOpen(panel === 'input');
    setEditingRow(undefined);
    setRecording(undefined);
    setNotice(undefined);
  }, [searchAnchor, searchSerial]);
  useEffect(() => {
    const closeOutside = (event: Event) => {
      const menu = more.current;
      if (menu?.open && event.target instanceof Node && !menu.contains(event.target)) menu.open = false;
    };
    document.addEventListener('pointerdown', closeOutside);
    document.addEventListener('focusin', closeOutside);
    return () => {
      document.removeEventListener('pointerdown', closeOutside);
      document.removeEventListener('focusin', closeOutside);
    };
  }, []);
  const [recording, setRecording] = useState<Recording>();
  const [notice, setNotice] = useState<{ id: ShortcutId; text: string }>();
  const [reset, setReset] = useState(false);
  const [clear, setClear] = useState(false);
  const [clearError, setClearError] = useState<string>();
  const [undo, setUndo] = useState<{ overrides: ShortcutBindings; enabled: boolean }>();
  const [undoError, setUndoError] = useState<string>();
  const [unboundOnly, setUnboundOnly] = useState(false);
  const [pending, setPending] = useState<Partial<DesktopPreferences>>();
  const [query, setQuery] = useState('');
  const [customOnly, setCustomOnly] = useState(false);
  const disabled = busy || !!pending;
  const locked = !!recording;
  const overrides = prefs.shortcuts;
  const serialRef = useRef(searchSerial);
  const serialChanged = serialRef.current !== searchSerial;
  const clearEntryRef = useRef<HTMLButtonElement>(null);
  const restoreClearFocus = useRef(false);
  const undoSeen = useRef(false);
  const undoInFlight = useRef(false);
  useLayoutEffect(() => {
    if (serialChanged) {
      serialRef.current = searchSerial;
      setQuery('');
      setCustomOnly(false);
      setUnboundOnly(false);
    }
  }, [serialChanged, searchSerial]);
  const queryValue = serialChanged ? '' : query;
  const customValue = serialChanged ? false : customOnly;
  const unboundValue = serialChanged ? false : unboundOnly;
  const entries = useMemo(
    () =>
      shortcutActions.map((action) => {
        const bindings = effectiveBindings(action.id, overrides);
        const custom = Object.hasOwn(overrides, action.id);
        const text = normalizeShortcutQuery(
          `${action.label} ${action.group} ${action.hint}${bindings.length ? '' : ' 未设置 未绑定'}`,
        );
        return { action, bindings, custom, text };
      }),
    [overrides],
  );
  const parsedQuery = parseShortcut(queryValue);
  const needle = normalizeShortcutQuery(queryValue);
  const visible = entries.filter(
    (entry) =>
      (!customValue || entry.custom) &&
      (!unboundValue || entry.bindings.length === 0) &&
      (!needle ||
        entry.text.includes(needle) ||
        entry.bindings.some((binding) => matchesBinding(binding, parsedQuery))),
  );
  const clearedBindings = useMemo(() => clearedShortcutBindings(), []);
  const clearActionCount = entries.filter((entry) => entry.bindings.length > 0).length;
  const clearBindingCount = entries.reduce((total, entry) => total + entry.bindings.length, 0);
  const undoMatches =
    undo !== undefined &&
    sameShortcutBindings(overrides, clearedBindings) &&
    prefs.shortcutsEnabled === undo.enabled;
  const showUndo = !!undo && undoMatches;
  useEffect(() => {
    if (!undo) {
      undoSeen.current = false;
      return;
    }
    if (undoMatches) {
      undoSeen.current = true;
      return;
    }
    if (disabled || undoInFlight.current) return;
    if (sameShortcutBindings(overrides, undo.overrides) && prefs.shortcutsEnabled === undo.enabled) return;
    if (undoSeen.current) {
      undoSeen.current = false;
      setUndo(undefined);
      setUndoError(undefined);
    }
  }, [undo, undoMatches, disabled, overrides, prefs.shortcutsEnabled]);
  useLayoutEffect(() => {
    if (clear || !restoreClearFocus.current) return;
    restoreClearFocus.current = false;
    clearEntryRef.current?.focus();
  }, [clear]);
  function browseBindings() {
    setInputOpen(false);
    setEditingRow(undefined);
    setNotice(undefined);
  }
  const resetFilters = () => {
    setQuery('');
    setCustomOnly(false);
    setUnboundOnly(false);
  };
  useEffect(() => {
    if (
      pending &&
      Object.entries(pending).every(
        ([key, value]) => JSON.stringify(prefs[key as keyof DesktopPreferences]) === JSON.stringify(value),
      )
    )
      setPending(undefined);
  }, [pending, prefs]);
  function save(patch: Partial<DesktopPreferences>, onSaved?: () => void, onFailed?: () => void) {
    setPending(patch);
    void change(patch).then((ok) => {
      if (ok) onSaved?.();
      else {
        setPending(undefined);
        onFailed?.();
      }
    });
  }
  function invalidateUndo() {
    undoSeen.current = false;
    undoInFlight.current = false;
    setUndo(undefined);
    setUndoError(undefined);
  }
  const groups = Array.from(new Set(shortcutActions.map((action) => action.group)));
  const update = (id: ShortcutId, bindings: string[]) => {
    setNotice(undefined);
    setClear(false);
    setClearError(undefined);
    invalidateUndo();
    save({ shortcuts: { ...overrides, [id]: bindings } });
  };
  const cancel = () => {
    setRecording(undefined);
    setNotice(undefined);
  };
  function cancelClear(restoreFocus = false) {
    setClear(false);
    setClearError(undefined);
    if (restoreFocus) restoreClearFocus.current = true;
  }
  function openClear() {
    if (disabled || locked || !clearBindingCount) return;
    cancel();
    setReset(false);
    setNotice(undefined);
    setClearError(undefined);
    setUndoError(undefined);
    setClear(true);
  }
  function confirmClear() {
    if (disabled || locked || !clearBindingCount) return;
    const snapshot = { overrides: cloneShortcutBindings(overrides), enabled: prefs.shortcutsEnabled };
    setClearError(undefined);
    setUndoError(undefined);
    undoSeen.current = false;
    save(
      { shortcuts: clearedBindings },
      () => {
        setClear(false);
        setUndo(snapshot);
      },
      () => setClearError('清除失败，请重试。'),
    );
  }
  function undoClear() {
    if (!undo || !showUndo || disabled || locked) return;
    const snapshot = undo;
    setUndoError(undefined);
    undoInFlight.current = true;
    save(
      { shortcuts: cloneShortcutBindings(snapshot.overrides) },
      () => {
        undoInFlight.current = false;
        undoSeen.current = false;
        setUndo(undefined);
        setUndoError(undefined);
      },
      () => {
        undoInFlight.current = false;
        setUndoError('撤销失败，请重试。');
      },
    );
  }

  useLayoutEffect(() => {
    if (!recording) return;
    function capture(event: KeyboardEvent) {
      if (event.key === 'Tab' && !(event.ctrlKey || event.metaKey || event.altKey)) return;
      if (event.key === 'Enter' && !event.ctrlKey && !event.metaKey && !event.altKey && recording?.binding) {
        if (event.target instanceof HTMLButtonElement && !event.target.classList.contains('pi-shortcut-recording')) return;
        event.preventDefault();
        event.stopImmediatePropagation();
        if (!disabled && !event.isComposing) commit(recording);
        return;
      }
      event.preventDefault();
      event.stopImmediatePropagation();
      if (disabled || event.isComposing || event.keyCode === 229 || event.repeat) return;
      if (event.key === 'Escape' && !event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey) {
        cancel();
        return;
      }
      if (['Meta', 'Control', 'Shift', 'Alt', 'AltGraph'].includes(event.key)) return;
      const binding = eventBinding(event);
      const fail = (text: string) => {
        setRecording({ id: recording!.id, index: recording!.index });
        setNotice({ id: recording!.id, text });
      };
      if (!binding) return fail('请同时按下 ⌘（或 Ctrl）和一个有效按键。');
      if (reservedBinding(binding))
        return fail(`${bindingLabel(binding)} 是系统、文本编辑或输入保留快捷键，请使用其他组合。`);
      if (wakeKey && wakeBinding(wakeKey) === binding)
        return fail(bindingLabel(binding) + ' 已用于「唤起悬浮窗」。请选择其他组合键。');
      const conflict = bindingConflict(binding, recording!.id, overrides);
      if (conflict) return fail(`${bindingLabel(binding)} 已被「${conflict.label}」使用。`);
      const current = [...effectiveBindings(recording!.id, overrides)];
      if (current.some((item, index) => item === binding && index !== recording!.index))
        return fail('该操作已设置相同快捷键。');
      setNotice(undefined);
      setRecording({ ...recording!, binding });
    }
    function blur() {
      cancel();
    }
    window.addEventListener('keydown', capture, true);
    window.addEventListener('blur', blur);
    return () => {
      window.removeEventListener('keydown', capture, true);
      window.removeEventListener('blur', blur);
    };
  }, [recording, overrides, change, disabled, wakeKey]);

  function commit({ id, index, binding }: Recording) {
    if (disabled || !binding) return;
    const current = [...effectiveBindings(id, overrides)];
    if (index > current.length || bindingConflict(binding, id, overrides) ||
        current.some((item, i) => item === binding && index !== i) || (wakeKey && wakeBinding(wakeKey) === binding)) {
      setRecording({ id, index });
      setNotice({ id, text: '快捷键已更改，请重新录入。' });
      return;
    }
    current[index] = binding;
    update(id, current);
    setRecording(undefined);
  }

  function start(id: ShortcutId, index: number) {
    if (disabled) return;
    setReset(false);
    setClear(false);
    setClearError(undefined);
    setNotice(undefined);
    setRecording({ id, index });
  }

  function restore(id: ShortcutId) {
    cancel();
    setClear(false);
    setClearError(undefined);
    const next = { ...overrides };
    delete next[id];
    for (const binding of effectiveBindings(id, next)) {
      if (wakeKey && wakeBinding(wakeKey) === binding) {
        setNotice({ id, text: '默认快捷键已用于「唤起悬浮窗」，请先更改全局快捷键。' });
        return;
      }
      const conflict = bindingConflict(binding, id, next);
      if (conflict) {
        setNotice({
          id,
          text: `默认快捷键 ${bindingLabel(binding)} 已被「${conflict.label}」使用，请先调整该项。`,
        });
        return;
      }
    }
    invalidateUndo();
    save({ shortcuts: next });
  }

  return (
    <div
      className="pi-shortcut-settings"
      onKeyDown={(event) => {
        if (
          event.key !== 'Escape' ||
          event.metaKey ||
          event.ctrlKey ||
          event.altKey ||
          event.shiftKey ||
          event.nativeEvent.isComposing ||
          event.keyCode === 229
        )
          return;
        if (clear) {
          event.preventDefault();
          event.stopPropagation();
          if (!disabled && !locked) cancelClear(true);
          return;
        }
        if (!locked && (more.current?.open || editingRow)) {
          event.preventDefault();
          event.stopPropagation();
          if (more.current?.open) {
            more.current.open = false;
            more.current.querySelector('summary')?.focus();
          } else {
            document.getElementById('shortcut-' + editingRow)?.focus();
            setEditingRow(undefined);
          }
          return;
        }
        if (inputOpen && !locked) {
          event.preventDefault();
          event.stopPropagation();
          setInputOpen(false);
          return;
        }
        if (locked || (!queryValue && !customValue && !unboundValue)) return;
        event.preventDefault();
        event.stopPropagation();
        if (queryValue) setQuery('');
        else if (customValue) setCustomOnly(false);
        else setUnboundOnly(false);
      }}
    >
      <p className="pref-intro">点击已有快捷键后按下新的组合键。保存前，原绑定仍然有效。</p>
      {wakeControl && !queryValue && !customValue && !unboundValue && !inputOpen && wakeControl}
      <div className="shortcut-browser-top">
        <div className="shortcut-browser-heading">
          <h1>输入与快捷键</h1>
          <span className="pi-shortcut-count" role="status" aria-live="polite">
            {visible.length} 项{!prefs.shortcutsEnabled && ' · 已停用'}
          </span>
          <button type="button" className="shortcut-input-toggle" aria-expanded={inputOpen}
            aria-controls="shortcut-input-fields" disabled={locked}
            onClick={() => {
              if (!inputOpen) {
                resetFilters();
                setEditingRow(undefined);
              }
              setInputOpen(!inputOpen);
            }}>
            {inputOpen ? '收起输入偏好' : '输入偏好'}
          </button>
          <details
            ref={more}
            className="shortcut-more"
            onToggle={(event) => {
              if (!event.currentTarget.open && !disabled) {
                setReset(false);
                cancelClear();
              }
            }}
          >
            <summary>更多</summary>
            <div className="shortcut-more-list">
              <div className="pref-row" data-pref-anchor="重置所有快捷键">
                <span>
                  重置所有快捷键<small>恢复全部默认组合，并重新启用应用快捷键。</small>
                </span>
                {reset ? (
                  <div className="pi-shortcut-reset-actions">
                    <button type="button" className="pi-button" onClick={() => setReset(false)}>
                      取消
                    </button>
                    <button
                      type="button"
                      className="pi-button pi-shortcut-confirm"
                      disabled={disabled}
                      onClick={() => {
                        setReset(false);
                        cancel();
                        setClear(false);
                        setClearError(undefined);
                        invalidateUndo();
                        save({ shortcuts: {}, shortcutsEnabled: true });
                      }}
                    >
                      确认重置
                    </button>
                  </div>
                ) : (
                  <button
                    type="button"
                    className="pi-button"
                    disabled={disabled}
                    onClick={() => {
                      cancel();
                      setClear(false);
                      setClearError(undefined);
                      setUndoError(undefined);
                      setReset(true);
                    }}
                  >
                    重置所有快捷键…
                  </button>
                )}
              </div>
              <div className="pref-row pi-shortcut-clear-row" data-pref-anchor="清除所有快捷键">
                <span>
                  清除所有快捷键
                  <small>清空全部可编辑动作的键位，保留启用状态、Enter、Esc 与系统按键；不会自动恢复默认。</small>
                </span>
                <div className="pi-shortcut-clear-panel">
                  {clear ? (
                    <>
                      <span className="pi-shortcut-clear-summary">
                        将清除 {clearActionCount} 个可编辑动作的 {clearBindingCount}{' '}
                        个键位（包括搜索隐藏的项目）。
                      </span>
                      {clearError && (
                        <div className="pi-shortcut-notice" role="alert">
                          {clearError}
                        </div>
                      )}
                      <div className="pi-shortcut-reset-actions">
                        <button
                          type="button"
                          className="pi-button"
                          aria-label="取消清除"
                          autoFocus
                          disabled={disabled}
                          onClick={() => cancelClear(true)}
                        >
                          取消
                        </button>
                        <button
                          type="button"
                          className="pi-button pi-shortcut-confirm"
                          aria-label="确认清除"
                          disabled={disabled || !clearBindingCount}
                          onClick={confirmClear}
                        >
                          确认清除
                        </button>
                      </div>
                    </>
                  ) : (
                    <>
                      {undoError && (
                        <div className="pi-shortcut-notice" role="alert">
                          {undoError}
                        </div>
                      )}
                      <div className="pi-shortcut-reset-actions">
                        {showUndo && (
                          <button
                            type="button"
                            className="pi-button"
                            aria-label="撤销清除"
                            disabled={disabled || locked}
                            onClick={undoClear}
                          >
                            撤销清除
                          </button>
                        )}
                        <button
                          ref={clearEntryRef}
                          type="button"
                          className="pi-button"
                          aria-label="清除所有快捷键"
                          disabled={disabled || locked || !clearBindingCount}
                          onClick={openClear}
                        >
                          清除所有快捷键…
                        </button>
                      </div>
                    </>
                  )}
                </div>
              </div>
            </div>
          </details>
        </div>
        <div className="pi-shortcut-filters" role="search" aria-label="搜索快捷键" data-pref-anchor="搜索快捷键">
          <div className="pi-shortcut-search">
            <svg
              className="pi-shortcut-search-icon"
              viewBox="0 0 16 16"
              width="14"
              height="14"
              aria-hidden="true"
              focusable="false"
            >
              <path
                d="M7 2.5a4.5 4.5 0 1 0 2.8 8.02l2.84 2.84a.75.75 0 1 0 1.06-1.06l-2.84-2.84A4.5 4.5 0 0 0 7 2.5Zm0 1.5a3 3 0 1 1 0 6 3 3 0 0 1 0-6Z"
                fill="currentColor"
              />
            </svg>
            <input
              type="search"
              className="pi-shortcut-search-input"
              aria-label="搜索快捷键"
              placeholder="搜索快捷键"
              autoComplete="off"
              spellCheck={false}
              value={queryValue}
              disabled={locked}
              onFocus={browseBindings}
              onChange={(event) => { browseBindings(); setQuery(event.target.value); }}
            />
            {queryValue && (
              <button
                type="button"
                className="pi-shortcut-search-clear"
                disabled={locked}
                onClick={() => setQuery('')}
              >
                清空搜索
              </button>
            )}
          </div>
          <button
            type="button"
            className="pi-shortcut-custom-toggle"
            aria-pressed={customValue}
            disabled={locked}
            onClick={() => { browseBindings(); setCustomOnly((value) => !value); }}
          >
            仅看自定义
          </button>
          <button
            type="button"
            className="pi-shortcut-custom-toggle"
            aria-label="仅显示未绑定"
            aria-pressed={unboundValue}
            disabled={locked}
            onClick={() => { browseBindings(); setUnboundOnly((value) => !value); }}
          >
            仅看未绑定
          </button>
        </div>
      </div>
      <div id="shortcut-input-fields" hidden={!inputOpen}>
        <Group title="输入偏好">
          <label className="pref-row" data-pref-anchor="启用应用快捷键">
            <span>
              启用应用快捷键<small>仅在 Friend 窗口内生效，可随时停用并保留自定义设置。</small>
            </span>
            <input
              type="checkbox"
              role="switch"
              aria-label="启用应用快捷键"
              className="pref-switch"
              disabled={disabled}
              checked={prefs.shortcutsEnabled}
              onChange={(e) => {
                cancel();
                setClear(false);
                setClearError(undefined);
                invalidateUndo();
                save({ shortcutsEnabled: e.target.checked });
              }}
            />
          </label>
          {inputFields}
        </Group>
      </div>
      {visible.length ? (
        groups.map((group) => {
          const actions = visible.filter((entry) => entry.action.group === group);
          if (!actions.length) return null;
          return (
            <Group title={group} key={group}>
              {actions.map(({ action, bindings, custom }) => {
                const active = recording?.id === action.id;
                const editing = editingRow === action.id;
                return (
                  <div key={action.id} className="pref-row pi-shortcut-row" data-pref-anchor={action.label}>
                    <button
                      type="button"
                      id={'shortcut-' + action.id}
                      className="shortcut-overview"
                      aria-expanded={editing}
                      disabled={locked && !active}
                      onClick={(event) => {
                        cancel();
                        setInputOpen(false);
                        setEditingRow(editing ? undefined : action.id);
                        const key = event.target instanceof Element && event.target.closest('kbd');
                        if (key) start(action.id, Number(key.dataset.index));
                        if (more.current) more.current.open = false;
                      }}
                    >
                      <span className="shortcut-name">
                        {action.label}
                        <small>{action.hint}</small>
                      </span>
                      <span className="shortcut-edit">{editing ? '完成' : '编辑 ↵'}</span>
                      {!editing && (
                        <span className="shortcut-overview-keys">
                          {bindings.length
                            ? bindings.map((binding, index) => <kbd key={binding} data-index={index}>{bindingLabel(binding)}</kbd>)
                            : '未绑定'}
                        </span>
                      )}
                    </button>
                    {editing && (
                      <div className="pi-shortcut-controls">
                        <div className="pi-shortcut-bindings" data-enabled={prefs.shortcutsEnabled}>
                          {bindings.map((binding, index) => {
                            const editing = active && recording.index === index;
                            return (
                              <div key={index} className="pi-shortcut-chip">
                                <button
                                  type="button"
                                  className={`pi-shortcut-key${editing ? ' pi-shortcut-recording' : ''}`}
                                  title={editing ? '按下组合键，Esc 取消' : '点击修改此快捷键'}
                                  aria-label={`录制${action.label}第 ${index + 1} 个快捷键`}
                                  aria-pressed={editing}
                                  disabled={disabled}
                                  onClick={() => (editing ? cancel() : start(action.id, index))}
                                >
                                  {editing ? recording.binding ? bindingLabel(recording.binding) : '请按键…' : bindingLabel(binding)}
                                </button>
                                <button
                                  type="button"
                                  className="pi-shortcut-delete"
                                  title="清除这个快捷键"
                                  aria-label={`清除${action.label}第 ${index + 1} 个快捷键`}
                                  disabled={disabled}
                                  onClick={() => {
                                    cancel();
                                    update(
                                      action.id,
                                      bindings.filter((_, i) => index !== i),
                                    );
                                  }}
                                >
                                  ×
                                </button>
                              </div>
                            );
                          })}
                          {!bindings.length && !active && <span className="pi-shortcut-empty">未设置</span>}
                          {bindings.length < maxShortcutBindings && (
                            <button
                              type="button"
                              className={`pi-shortcut-add${active && recording.index === bindings.length ? ' pi-shortcut-recording' : ''}`}
                              title="添加快捷键"
                              aria-label={`添加${action.label}快捷键`}
                              disabled={disabled}
                              onClick={() =>
                                active && recording.index === bindings.length
                                  ? cancel()
                                  : start(action.id, bindings.length)
                              }
                            >
                              {active && recording.index === bindings.length ? recording.binding ? bindingLabel(recording.binding) : '请按键…' : '+'}
                            </button>
                          )}
                          {custom && (
                            <button
                              type="button"
                              className="pi-shortcut-restore"
                              disabled={disabled}
                              aria-label={`恢复${action.label}默认快捷键`}
                              title="恢复此项默认快捷键"
                              onClick={() => restore(action.id)}
                            >
                              恢复
                            </button>
                          )}
                        </div>
                        {notice?.id === action.id && (
                          <div className="pi-shortcut-notice pref-key-conflict" role="alert">{notice.text}</div>
                        )}
                        {active && (
                          <div className="shortcut-record-actions">
                            {!notice && <small>{recording.binding ? '保存后替换当前快捷键。' : '按 ⌘ / Ctrl + 组合键，Esc 取消'}</small>}
                            <button type="button" className="pi-button" onClick={cancel}>取消</button>
                            {notice ? <button type="button" className="pi-button pi-primary"
                              onClick={() => start(action.id, recording.index)}>重新录入</button> :
                              <button type="button" className="pi-button pi-primary" aria-label="保存快捷键"
                                disabled={!recording.binding || disabled} onClick={() => commit(recording)}>保存</button>}
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                );
              })}
            </Group>
          );
        })
      ) : (
        <div className="pi-shortcut-no-results" role="status">
          <span>没有符合条件的快捷键</span>
          <button type="button" className="pi-button" disabled={locked} onClick={resetFilters}>
            重置筛选
          </button>
        </div>
      )}
    </div>
  );
}
