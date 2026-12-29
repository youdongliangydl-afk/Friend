import { useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react';
import { validReasoningEffort } from '../session-thinking';
import { editReasoning, reasoningOptions, switchReasoning, type ReasoningForm, type ReasoningSelection } from './reasoning-levels';
import './reasoning-levels.css';

type Props = {
  value: ReasoningForm;
  disabled: boolean;
  invalid?: boolean;
  onChange: (patch: Partial<ReasoningSelection>) => void;
};

function place(menu: HTMLElement, anchor: HTMLElement, bounds: HTMLElement, opening = false) {
  const rect = anchor.getBoundingClientRect();
  const area = bounds.getBoundingClientRect();
  const top = Math.max(0, area.top) + 5;
  const bottom = Math.min(innerHeight, area.bottom) - 5;
  const above = rect.top - 5 - top;
  const below = bottom - rect.bottom - 5;
  const zoom = menu.currentCSSZoom || 1;
  const width = Math.min(innerWidth - 16, Math.max(330 * zoom, rect.width));
  menu.style.width = width / zoom + 'px';
  const height = (menu.scrollHeight + 2) * zoom;
  // If the trigger is centred in a short pane, use the pane's own scroll
  // range once on open. Subsequent positioning follows user scrolling.
  if (opening && Math.max(above, below) < Math.min(height, 220 * zoom)) {
    const roomAbove = above + bounds.scrollTop * zoom;
    const roomBelow = below + (bounds.scrollHeight - bounds.clientHeight - bounds.scrollTop) * zoom;
    bounds.scrollTop += (roomAbove >= roomBelow ? -below : above) / zoom;
    place(menu, anchor, bounds);
    return;
  }
  const down = below >= height || below > above;
  menu.style.maxHeight = Math.max(0, down ? below : above) / zoom + 'px';
  const y = down ? rect.bottom + 5 : rect.top - 5 - menu.getBoundingClientRect().height;
  menu.style.top = Math.max(top, y) / zoom + 'px';
  menu.style.left = Math.max(8, Math.min(rect.left, innerWidth - width - 8)) / zoom + 'px';
}

export function ReasoningLevels({ value, disabled, invalid, onChange }: Props) {
  const id = useId();
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const mode = value.thinkingMode;
  const binary = mode !== 'default' && mode !== 'reasoning-effort';
  const [switches, setSwitches] = useState(binary);
  const { options, selected, unknown, flags, flagType, canDisable, unsupported, allowCustom } = reasoningOptions(value);
  const active = open && !disabled && !unsupported;
  const showFlags = flags && ((open ? switches : binary) || !options.length);
  const effort = value.reasoningEffort;
  const custom = value.customEffort.trim();
  const addable = validReasoningEffort(value.api, custom) && !selected.includes(custom);
  const summary = unsupported ? '此模型不支持推理' : binary
    ? mode === 'thinking-enabled' || mode === 'enable-thinking' ? '开启推理' : '关闭推理'
    : '服务商默认';

  function close() {
    setOpen(false);
    trigger.current?.focus({ preventScroll: true });
  }
  function toggle() {
    setSwitches(binary);
    setOpen(!open);
  }

  useLayoutEffect(() => {
    const box = menu.current, host = root.current, button = trigger.current;
    if (!active || !box || !host || !button) {
      setOpen(false);
      return;
    }
    const anchor = host;
    const bounds = host.closest<HTMLElement>('.me-scroll') ?? document.documentElement;
    function fit() {
      if (box?.matches(':popover-open')) place(box, anchor, bounds);
    }
    function outside(event: Event) {
      if (!event.composedPath().includes(anchor)) setOpen(false);
    }
    box.showPopover();
    place(box, anchor, bounds, true);
    const current = box.querySelector<HTMLElement>('button[aria-pressed=true], button[data-current]');
    (current ?? box.querySelector('button'))?.focus();
    const observer = new ResizeObserver(fit);
    for (const el of [box, anchor, bounds]) observer.observe(el);
    document.addEventListener('pointerdown', outside, true);
    document.addEventListener('focusin', outside, true);
    document.addEventListener('scroll', fit, true);
    window.addEventListener('resize', fit);
    return () => {
      observer.disconnect();
      document.removeEventListener('pointerdown', outside, true);
      document.removeEventListener('focusin', outside, true);
      document.removeEventListener('scroll', fit, true);
      window.removeEventListener('resize', fit);
      if (box.matches(':popover-open')) box.hidePopover();
    };
  }, [active]);

  function navigate(event: KeyboardEvent<HTMLDivElement>) {
    if (event.nativeEvent.isComposing) return;
    if (event.key === 'Escape' && active) {
      event.preventDefault();
      event.stopPropagation();
      close();
      return;
    }
    if (event.target instanceof HTMLInputElement && event.key === 'Enter') {
      event.preventDefault();
      if (event.target.type === 'checkbox') event.target.click();
      else if (addable) onChange(editReasoning(value, custom, 'toggle'));
      return;
    }
    if (!['ArrowDown', 'ArrowUp'].includes(event.key)) return;
    event.preventDefault();
    if (!active) return toggle();
    const items = Array.from(menu.current!.querySelectorAll<HTMLElement>('button:enabled, input:enabled'));
    const index = items.indexOf(event.target as HTMLElement);
    items[(index + (event.key === 'ArrowUp' ? -1 : 1) + items.length) % items.length]?.focus();
  }

  return (
    <div className="rl-field" ref={root} onKeyDown={navigate}>
      <div className="rl-heading">
        <span>推理等级</span>
        {selected.length > 0 && <small title={effort} aria-live="polite">默认 {effort}</small>}
      </div>
      <div className="rl-control" data-open={active} data-invalid={invalid || undefined}>
        <button ref={trigger} type="button" className="rl-trigger" name="reasoningEffort" aria-label="推理等级"
          aria-expanded={active} aria-controls={id} aria-haspopup="dialog" aria-invalid={invalid || undefined}
          aria-description={selected.length ? '默认 ' + effort + '，可用等级 ' + selected.join('、') : summary}
          disabled={disabled || unsupported} onClick={toggle}>
          {!selected.length && <span>{summary}</span>}
        </button>
        {selected.length > 0 && <div className="rl-tags" data-dense={selected.length > 5 || undefined}>
          {selected.map(level => <span key={level} className="rl-tag" data-level={level} data-default={level === effort || undefined}>
            <span>{level}</span>
            <button type="button" aria-label={'移除 ' + level} disabled={disabled}
              onClick={() => {
                onChange(editReasoning(value, level, 'toggle'));
                trigger.current?.focus({ preventScroll: true });
              }}>×</button>
          </span>)}
        </div>}
      </div>
      <div className="rl-menu" role="dialog" aria-label="选择推理等级" id={id} ref={menu} popover="manual">
        <div className="rl-top">
          <button type="button" title="不指定推理等级，交给服务商决定" aria-pressed={mode === 'default'} onClick={() => {
            onChange(switchReasoning('default'));
            close();
          }}>服务商默认</button>
          {flags && options.length > 0 && <button type="button" onClick={() => setSwitches(!switches)}>
            {showFlags ? '切换到等级' : '切换到开关'}
          </button>}
        </div>
        {showFlags ? (['deepseek', 'qwen'] as const).map(type => {
          if (flagType && flagType !== type) return null;
          const enabled = type === 'qwen' ? 'enable-thinking' : 'thinking-enabled';
          const off = type === 'qwen' ? 'disable-thinking' : 'thinking-disabled';
          return <div className="rl-switch" key={type}>
            {!flagType && <span>{type === 'qwen' ? '通义千问兼容' : 'DeepSeek 兼容'}</span>}
            {([enabled, ...(canDisable ? [off] as const : [])] as const).map(choice =>
              <button type="button" key={choice} aria-pressed={mode === choice} onClick={() => {
                onChange(switchReasoning(choice));
                close();
              }}>{choice === enabled ? '开启推理' : '关闭推理'}</button>)}
          </div>;
        }) : !unsupported && <>
          <p>{unknown ? '请按服务商支持的等级勾选。' : '勾选可在对话中切换的等级。'}仅测试默认等级。</p>
          <div role="group" aria-label="可用推理档位">
            {options.map(level => {
              const current = level === effort;
              return <div className="rl-row" key={level}>
                <label className="me-level" data-default={current || undefined}>
                  <input type="checkbox" aria-label={level} disabled={disabled || current} checked={selected.includes(level)}
                    onChange={event => {
                      // The first checkbox becomes locked when it becomes the
                      // default. Keep keyboard focus in the same row.
                      if (!selected.length) event.currentTarget.closest('.rl-row')?.querySelector('button')?.focus();
                      onChange(editReasoning(value, level, 'toggle'));
                    }} />
                  <span>{level}</span>
                  {level === 'none' && <small>关闭推理</small>}
                </label>
                <button type="button" data-current={current || undefined}
                  aria-label={(current ? '默认 ' : '设为默认 ') + level}
                  onClick={() => onChange(editReasoning(value, level, 'default'))}>
                  {current ? '默认' : '设为默认'}
                </button>
              </div>;
            })}
          </div>
          {allowCustom && <>
            <div className="rl-custom">
              <input aria-label="自定义档位" placeholder="自定义档位" autoComplete="off" spellCheck={false}
                aria-invalid={!!custom && !addable || undefined}
                value={value.customEffort} maxLength={32} onChange={e => onChange({ customEffort: e.target.value })} />
              <button type="button" disabled={!addable} onClick={event => {
                event.currentTarget.parentElement?.querySelector('input')?.focus();
                onChange(editReasoning(value, custom, 'toggle'));
              }}>添加档位</button>
            </div>
            {custom && !addable && <p role="status">{selected.includes(custom)
              ? '已添加这个等级。' : '以字母开头，只能包含字母、数字、点、下划线和短横线。'}</p>}
          </>}
        </>}
      </div>
    </div>
  );
}
