import { InteractiveCard } from './GeneratedUI';
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import type { AgentMode } from '../mode-types';
import './mode-picker.css';

/* 内置只保留三项：标准 / PTC（默认）/ 创造。 */
const BUILTIN_IDS = ['standard', 'ptc', 'create'] as const;
type BuiltinId = (typeof BUILTIN_IDS)[number];

/* 旧会话沿用的模式 id：能力等同标准模式，但权限受限。 */
const LEGACY_IDS = ['retired:web', 'retired:shell'] as const;

const BUILTIN_USAGE: Record<BuiltinId, string[]> = {
  standard: [
    '帮我把这份会议纪要整理成三条待办，并标出负责人。',
    '读一下 src 目录，说明登录流程从哪个文件开始。',
  ],
  ptc: [
    '统计 logs 目录最近七天的错误行，按类型分组并给出表格。',
    '把这份 CSV 按月份汇总，并把结果写成文件。',
  ],
  create: ['做一个把会议纪要整理成待办清单的能力。', '把刚才那个能力改成先给表格，再写结论。'],
};

const CREATE_EXAMPLE = '做一个报价计算器，输入数量和单价后显示总价';

const LIMITED_NAME = '标准模式 · 受限';
const LIMITED_NOTE = '此会话沿用创建时的原有权限，部分新能力受限。主动切换到其他模式后取消限制。';

function isBuiltin(id: string): id is BuiltinId {
  return (BUILTIN_IDS as readonly string[]).includes(id);
}

function isLegacy(id: string): boolean {
  return (LEGACY_IDS as readonly string[]).includes(id);
}

/* 自定义能力：既不是内置，也不是已下线项或旧会话项。 */
function customModes(modes: AgentMode[]): AgentMode[] {
  return modes.filter((mode) => !isBuiltin(mode.id) && !isLegacy(mode.id));
}

function errorText(error: unknown, fallback: string): string {
  if (error instanceof Error) {
    const text = error.message.replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/, '').trim();
    if (text) return text;
  }
  return fallback;
}

function Glyph({ children }: { children: ReactNode }) {
  return (
    <svg
      className="mp-icon"
      viewBox="0 0 16 16"
      width={16}
      height={16}
      aria-hidden="true"
      focusable="false"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.4}
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      {children}
    </svg>
  );
}

function ModeIcon({ id }: { id: string }) {
  switch (id) {
    case 'standard':
      return (
        <Glyph>
          <path d="M8 2.3 9.5 6.5 13.7 8 9.5 9.5 8 13.7 6.5 9.5 2.3 8 6.5 6.5Z" />
        </Glyph>
      );
    case 'ptc':
      return (
        <Glyph>
          <rect x="2" y="3" width="12" height="10" rx="2" />
          <path d="M5 6.4 7 8 5 9.6M8.8 10h2.4" />
        </Glyph>
      );
    case 'create':
      return (
        <Glyph>
          <rect x="2.4" y="2.4" width="11.2" height="11.2" rx="3" />
          <path d="M8 5.7v4.6M5.7 8h4.6" />
        </Glyph>
      );
    default:
      return (
        <Glyph>
          <path d="M8 2.6 13.4 8 8 13.4 2.6 8Z" />
        </Glyph>
      );
  }
}

function Caret() {
  return (
    <svg
      className="mp-caret"
      viewBox="0 0 10 10"
      width={10}
      height={10}
      aria-hidden="true"
      focusable="false"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.5}
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M2.5 4 5 6.5 7.5 4" />
    </svg>
  );
}

function Check() {
  return (
    <svg
      className="mp-check"
      viewBox="0 0 14 14"
      width={14}
      height={14}
      aria-hidden="true"
      focusable="false"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.6}
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M3 7.4 5.8 10 11 4.2" />
    </svg>
  );
}

type ModePickerProps = {
  modes: AgentMode[];
  current: string;
  disabled: boolean;
  onSwitch: (id: string) => Promise<void>;
};

export function ModePicker({ modes, current, disabled, onSwitch }: ModePickerProps) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [pos, setPos] = useState<{ top: number; left: number }>();
  /* 用户主动切换成功后，记住已解除限制的旧会话 id。 */
  const triggerRef = useRef<HTMLButtonElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const listId = useId();

  const limited = isLegacy(current);
  const active = modes.find((mode) => mode.id === current);
  const builtins = BUILTIN_IDS.map((id) => modes.find((mode) => mode.id === id)).filter(
    (mode): mode is AgentMode => Boolean(mode),
  );
  const customs = customModes(modes);
  const groups = [
    { key: 'builtin', label: '内置', items: builtins },
    { key: 'custom', label: '自定义', items: customs },
  ].filter((group) => group.items.length > 0);

  const close = useCallback(() => {
    setOpen(false);
    setError(undefined);
  }, []);

  const place = useCallback(() => {
    const trigger = triggerRef.current;
    if (!trigger) return;
    const rect = trigger.getBoundingClientRect();
    const menu = listRef.current;
    const width = menu?.offsetWidth ?? 280;
    const height = menu?.offsetHeight ?? 0;
    const left = Math.max(8, Math.min(rect.left, window.innerWidth - width - 8));
    const below = rect.bottom + 6;
    const above = rect.top - 6 - height;
    const flip = height > 0 && below + height > window.innerHeight - 8 && above >= 8;
    setPos({ top: flip ? above : below, left });
  }, []);

  useLayoutEffect(() => {
    if (open) place();
  }, [open, place]);

  useEffect(() => {
    if (!open) return;
    const selected = listRef.current?.querySelector<HTMLButtonElement>('button[aria-selected="true"]');
    (selected ?? listRef.current)?.focus();
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const reposition = () => place();
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (listRef.current?.contains(target) || triggerRef.current?.contains(target)) return;
      close();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      close();
      triggerRef.current?.focus();
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    window.addEventListener('resize', reposition);
    window.addEventListener('scroll', reposition, true);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('resize', reposition);
      window.removeEventListener('scroll', reposition, true);
    };
  }, [open, place, close]);

  async function pick(id: string) {
    if (busy) return;
    if (id === current && BUILTIN_IDS.some((key) => key === id)) {
      close();
      triggerRef.current?.focus();
      return;
    }
    setBusy(true);
    setError(undefined);
    try {
      await onSwitch(id);
      close();
      triggerRef.current?.focus();
    } catch (cause) {
      setError(errorText(cause, '切换失败，请重试'));
    } finally {
      setBusy(false);
    }
  }

  function onListKeyDown(event: ReactKeyboardEvent<HTMLDivElement>) {
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
    const items = Array.from(listRef.current?.querySelectorAll<HTMLButtonElement>('button[data-mode]') ?? []);
    if (items.length === 0) return;
    event.preventDefault();
    const index = items.indexOf(document.activeElement as HTMLButtonElement);
    let next = 0;
    if (index < 0) next = event.key === 'ArrowUp' || event.key === 'End' ? items.length - 1 : 0;
    else if (event.key === 'ArrowDown') next = (index + 1) % items.length;
    else if (event.key === 'ArrowUp') next = (index - 1 + items.length) % items.length;
    else if (event.key === 'Home') next = 0;
    else next = items.length - 1;
    items[next]?.focus();
  }

  return (
    <div className="mp-picker">
      <button
        ref={triggerRef}
        type="button"
        className={limited ? 'mp-trigger is-limited' : 'mp-trigger'}
        aria-label="切换会话模式"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        aria-busy={busy || undefined}
        disabled={disabled}
        onClick={() => {
          setError(undefined);
          setOpen((value) => !value);
        }}
      >
        <ModeIcon id={limited ? 'standard' : (active?.id ?? current)} />
        <span className="mp-trigger-name">{limited ? LIMITED_NAME : (active?.name ?? '选择模式')}</span>
        <Caret />
      </button>
      {open && typeof document !== 'undefined'
        ? createPortal(
            <div className="mp-pop" style={{ top: pos?.top ?? -9999, left: pos?.left ?? -9999 }}>
              <div
                ref={listRef}
                id={listId}
                className="mp-list"
                role="listbox"
                aria-label="会话模式"
                tabIndex={-1}
                onKeyDown={onListKeyDown}
              >
                {groups.length === 0 ? (
                  <p className="mp-pop-empty">暂无可用模式</p>
                ) : (
                  groups.map((group) => (
                    <div className="mp-group" role="group" aria-label={group.label} key={group.key}>
                      <div className="mp-group-label">{group.label}</div>
                      {group.items.map((mode) => (
                        <button
                          key={mode.id}
                          type="button"
                          role="option"
                          className="mp-option"
                          data-mode={mode.id}
                          aria-selected={mode.id === current}
                          disabled={busy}
                          onClick={() => {
                            void pick(mode.id);
                          }}
                        >
                          <ModeIcon id={mode.id} />
                          <span className="mp-option-text">
                            <strong>{mode.name}</strong>
                            <small>{mode.description}</small>
                          </span>
                          <Check />
                        </button>
                      ))}
                    </div>
                  ))
                )}
              </div>
              {limited && (
                <p className="mp-pop-note" role="status">
                  {LIMITED_NOTE}
                </p>
              )}
              {error && (
                <p className="mp-pop-error" role="alert">
                  {error}
                </p>
              )}
            </div>,
            document.body,
          )
        : null}
    </div>
  );
}

type Notice = { id?: string; text: string; error?: boolean };

function NoticeLine({ notice }: { notice: Notice }) {
  return (
    <p className={notice.error ? 'mp-notice is-error' : 'mp-notice'} role={notice.error ? 'alert' : 'status'}>
      {notice.text}
    </p>
  );
}

type BuiltinCardProps = {
  mode: AgentMode;
  isDefault: boolean;
  busy: boolean;
  expanded: boolean;
  panelId: string;
  notice?: Notice;
  onToggle: () => void;
  onDefault: () => void;
};

function BuiltinCard({
  mode,
  isDefault,
  busy,
  expanded,
  panelId,
  notice,
  onToggle,
  onDefault,
}: BuiltinCardProps) {
  const usage = isBuiltin(mode.id) ? BUILTIN_USAGE[mode.id] : [];
  return (
    <li className={isDefault ? 'mp-card is-default' : 'mp-card'}>
      <div className="mp-card-head">
        <div className="mp-card-title">
          <ModeIcon id={mode.id} />
          <strong>{mode.name}</strong>
          {isDefault && <span className="mp-pill">新任务默认</span>}
        </div>
        <code className="mp-id">{mode.id}</code>
      </div>
      <p className="mp-card-desc">{mode.description}</p>
      {expanded && (
        <div className="mp-usage" id={panelId}>
          <p>在会话里这样说：</p>
          <ul>
            {usage.map((line) => (
              <li key={line}>{`「${line}」`}</li>
            ))}
          </ul>
        </div>
      )}
      {notice && <NoticeLine notice={notice} />}
      <div className="mp-card-foot">
        <button
          type="button"
          className="mp-link"
          aria-label={`设为默认 ${mode.name}`}
          disabled={isDefault || busy}
          onClick={onDefault}
        >
          {isDefault ? '已为默认' : '设为默认'}
        </button>
        <button
          type="button"
          className="mp-link"
          aria-label={`如何使用 ${mode.name}`}
          aria-expanded={expanded}
          aria-controls={panelId}
          onClick={onToggle}
        >
          {expanded ? '收起说明' : '如何使用'}
        </button>
      </div>
    </li>
  );
}

type CustomRowProps = {
  mode: AgentMode;
  isDefault: boolean;
  busy: boolean;
  confirming: boolean;
  notice?: Notice;
  onDefault: () => void;
  onAskRemove: () => void;
  onCancelRemove: () => void;
  onRemove: () => void;
};

function CustomRow({
  mode,
  isDefault,
  busy,
  confirming,
  notice,
  onDefault,
  onAskRemove,
  onCancelRemove,
  onRemove,
}: CustomRowProps) {
  return (
    <li className={isDefault ? 'mp-custom is-default' : 'mp-custom'}>
      <div className="mp-custom-head">
        <ModeIcon id={mode.id} />
        <strong>{mode.name}</strong>
        {isDefault && <span className="mp-pill">新任务默认</span>}
        <code className="mp-id">{mode.id}</code>
        <span className="mp-ver">{`v${mode.version}`}</span>
      </div>
      <p className="mp-card-desc">{mode.description}</p>
      <p className="mp-prompt">{mode.prompt}</p>
      {mode.actions && mode.actions.length > 0 && (
        <ul className="mp-chips" aria-label="快捷动作">
          {mode.actions.map((action, index) => (
            <li key={`${index}-${action.label}`}>{action.label}</li>
          ))}
        </ul>
      )}
      {notice && <NoticeLine notice={notice} />}
      {confirming ? (
        <div className="mp-confirm" role="group" aria-label={`确认删除 ${mode.name}`}>
          <span>{`删除后无法恢复，确定删除「${mode.name}」吗？`}</span>
          <button
            type="button"
            className="mp-btn"
            aria-label={`取消删除 ${mode.name}`}
            onClick={onCancelRemove}
          >
            取消
          </button>
          <button
            type="button"
            className="mp-btn is-danger"
            aria-label={`确认删除 ${mode.name}`}
            disabled={busy}
            onClick={onRemove}
          >
            {busy ? '删除中…' : '删除'}
          </button>
        </div>
      ) : (
        <div className="mp-card-foot">
          <button
            type="button"
            className="mp-link"
            aria-label={`设为默认 ${mode.name}`}
            disabled={isDefault || busy}
            onClick={onDefault}
          >
            {isDefault ? '已为默认' : '设为默认'}
          </button>
          <button
            type="button"
            className="mp-link is-danger"
            aria-label={`删除 ${mode.name}`}
            disabled={busy}
            onClick={onAskRemove}
          >
            删除
          </button>
        </div>
      )}
    </li>
  );
}

type ModeSettingsProps = {
  modes: AgentMode[];
  defaultId: string;
  onDefault: (id: string) => Promise<void>;
  onRemove: (id: string) => Promise<void>;
};

export function ModeSettings({ modes, defaultId, onDefault, onRemove }: ModeSettingsProps) {
  const [busyId, setBusyId] = useState<string>();
  const [notice, setNotice] = useState<Notice>();
  const [expanded, setExpanded] = useState<string>();
  const [confirmId, setConfirmId] = useState<string>();
  const uid = useId().replace(/[^a-zA-Z0-9_-]/g, '');

  const builtins = BUILTIN_IDS.map((id) => modes.find((mode) => mode.id === id)).filter(
    (mode): mode is AgentMode => Boolean(mode),
  );
  const customs = customModes(modes);
  const noticeFor = (id: string) => (notice?.id === id ? notice : undefined);

  async function setDefault(mode: AgentMode) {
    if (busyId || mode.id === defaultId) return;
    setBusyId(mode.id);
    setNotice(undefined);
    try {
      await onDefault(mode.id);
      setNotice({ id: mode.id, text: `已将「${mode.name}」设为新任务默认模式` });
    } catch (cause) {
      setNotice({ id: mode.id, text: errorText(cause, '设置失败，请重试'), error: true });
    } finally {
      setBusyId(undefined);
    }
  }

  async function remove(mode: AgentMode) {
    if (busyId) return;
    if (isBuiltin(mode.id)) {
      setNotice({ id: mode.id, text: '内置模式不可删除', error: true });
      return;
    }
    setBusyId(mode.id);
    setNotice(undefined);
    try {
      await onRemove(mode.id);
      setConfirmId(undefined);
      setNotice({ text: `已删除「${mode.name}」` });
    } catch (cause) {
      setNotice({ id: mode.id, text: errorText(cause, '删除失败，请重试'), error: true });
    } finally {
      setBusyId(undefined);
    }
  }

  return (
    <section className="mp-settings" aria-label="会话模式">
      <div className="mp-head">
        <h3>内置</h3>
        <p>新任务启动时使用的模式。</p>
      </div>
      <ul className="mp-grid">
        {builtins.map((mode) => (
          <BuiltinCard
            key={mode.id}
            mode={mode}
            isDefault={mode.id === defaultId}
            busy={busyId === mode.id}
            expanded={expanded === mode.id}
            panelId={`${uid}-usage-${mode.id}`}
            notice={noticeFor(mode.id)}
            onToggle={() => setExpanded((value) => (value === mode.id ? undefined : mode.id))}
            onDefault={() => {
              void setDefault(mode);
            }}
          />
        ))}
      </ul>
      {customs.length > 0 && (
        <>
          <div className="mp-head">
            <h3>自定义能力</h3>
            <p>由创造模式创建，可随时删除。</p>
          </div>
          <ul className="mp-customs">
            {customs.map((mode) => (
              <CustomRow
                key={mode.id}
                mode={mode}
                isDefault={mode.id === defaultId}
                busy={busyId === mode.id}
                confirming={confirmId === mode.id}
                notice={noticeFor(mode.id)}
                onDefault={() => {
                  void setDefault(mode);
                }}
                onAskRemove={() => {
                  setNotice(undefined);
                  setConfirmId(mode.id);
                }}
                onCancelRemove={() => setConfirmId(undefined)}
                onRemove={() => {
                  void remove(mode);
                }}
              />
            ))}
          </ul>
        </>
      )}
      {notice && !modes.some((mode) => mode.id === notice.id) && <NoticeLine notice={notice} />}
    </section>
  );
}

function WidgetButton({ mode, onPick, sessionId }: ModeActionsProps) {
  const ref = useRef<HTMLDialogElement>(null);
  const widget = mode.widget;
  if (!widget) return null;
  return (
    <>
      <button className="mp-action mp-widget-open" type="button" onClick={() => ref.current?.showModal()}>
        {widget.title}
      </button>
      <dialog
        ref={ref}
        className="mp-widget-panel"
        aria-label={widget.title}
        onKeyDown={(event) => event.stopPropagation()}
        onClick={(e) => {
          if (e.target === ref.current) ref.current?.close();
        }}
      >
        <div>
          <div className="mp-widget-head">
            <span>
              {mode.name} · v{mode.version}
            </span>
            <button type="button" className="mp-btn" onClick={() => ref.current?.close()}>
              关闭
            </button>
          </div>
          <InteractiveCard
            trialKey={sessionId + ':mode:' + mode.id + ':' + mode.version}
            card={widget}
            onDraft={(text) => {
              ref.current?.close();
              onPick(text);
            }}
          />
        </div>
      </dialog>
    </>
  );
}

type ModeActionsProps = {
  sessionId: string;
  mode: AgentMode;
  onPick: (text: string) => void;
};

export function ModeActions({ mode, onPick, sessionId }: ModeActionsProps) {
  const actions = mode.actions ?? [];
  if (actions.length > 0) {
    return (
      <div className="mp-actions" role="group" aria-label={`${mode.name}快捷操作`}>
        {mode.widget && <WidgetButton mode={mode} sessionId={sessionId} onPick={onPick} />}
        {actions.map((action, index) => (
          <button
            key={`${index}-${action.label}`}
            type="button"
            className="mp-action"
            aria-label={`${mode.name}：${action.label}`}
            onClick={() => onPick(action.prompt)}
          >
            {action.label}
          </button>
        ))}
      </div>
    );
  }
  if (mode.id === 'create') {
    return (
      <div className="mp-actions" role="group" aria-label="创建示例">
        <button
          type="button"
          className="mp-action is-example"
          aria-label={`创建示例：${CREATE_EXAMPLE}`}
          onClick={() => onPick(CREATE_EXAMPLE)}
        >
          <ModeIcon id="create" />
          {`示例：${CREATE_EXAMPLE}`}
        </button>
      </div>
    );
  }
  return null;
}
