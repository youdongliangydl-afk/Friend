import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import { Icon } from '../../renderer/Icons';
import type { DesktopPreferences } from '../preferences';
import { shortcutLabel } from '../shortcuts';
import './session-copy.css';

type CopyKind = 'workspace' | 'id' | 'export';

export function SessionCopyMenu({
  prefs,
  copy,
}: {
  prefs: DesktopPreferences;
  copy: (kind: CopyKind) => void;
}) {
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const submenu = useRef<HTMLDivElement>(null);
  const focusFirst = useRef(false);
  const openedByHover = useRef(false);
  const openTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const closeTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const [open, setOpen] = useState(false);

  const items: readonly { kind: CopyKind; label: string; shortcut: string }[] = [
    { kind: 'workspace', label: '复制工作目录', shortcut: shortcutLabel('copyPath', prefs) },
    { kind: 'id', label: '复制会话 ID', shortcut: shortcutLabel('copyId', prefs) },
    { kind: 'export', label: '导出会话为 Markdown…', shortcut: '' },
  ];

  function clearOpenTimer() {
    if (openTimer.current !== undefined) clearTimeout(openTimer.current);
    openTimer.current = undefined;
  }
  function clearCloseTimer() {
    if (closeTimer.current !== undefined) clearTimeout(closeTimer.current);
    closeTimer.current = undefined;
  }
  function clearTimers() {
    clearOpenTimer();
    clearCloseTimer();
  }
  function close(restoreFocus = false) {
    clearTimers();
    focusFirst.current = false;
    openedByHover.current = false;
    setOpen(false);
    if (restoreFocus) trigger.current?.focus({ preventScroll: true });
  }
  function openNow(shouldFocusFirst: boolean) {
    clearTimers();
    focusFirst.current = shouldFocusFirst;
    openedByHover.current = false;
    if (shouldFocusFirst) trigger.current?.focus({ preventScroll: true });
    setOpen(true);
  }
  function focusItem(index: number) {
    const buttons = submenu.current?.querySelectorAll<HTMLButtonElement>('button');
    if (!buttons?.length) return;
    buttons[(index + buttons.length) % buttons.length]?.focus({ preventScroll: true });
  }
  function scheduleHoverOpen() {
    if (open) return;
    clearCloseTimer();
    clearOpenTimer();
    focusFirst.current = false;
    openTimer.current = setTimeout(() => {
      openTimer.current = undefined;
      openedByHover.current = true;
      setOpen(true);
    }, 160);
  }
  function scheduleHoverClose(delay: number) {
    clearOpenTimer();
    clearCloseTimer();
    closeTimer.current = setTimeout(() => {
      closeTimer.current = undefined;
      focusFirst.current = false;
      openedByHover.current = false;
      setOpen(false);
    }, delay);
  }

  useEffect(() => () => clearTimers(), []);

  useLayoutEffect(() => {
    if (!open) return;
    function onKey(event: globalThis.KeyboardEvent) {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopImmediatePropagation();
      close(true);
    }
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [open]);

  useLayoutEffect(() => {
    if (!open) return;
    const button = trigger.current;
    const menu = submenu.current;
    if (!button || !menu) return;

    const rect = button.getBoundingClientRect();
    const margin = 8;
    const gap = 6;
    const width = menu.offsetWidth;
    const height = menu.offsetHeight;
    const spaceRight = innerWidth - rect.right - gap - margin;
    const spaceLeft = rect.left - gap - margin;
    let left: number;
    if (spaceRight >= width) left = rect.right + gap;
    else if (spaceLeft >= width) left = rect.left - gap - width;
    else if (spaceRight >= spaceLeft) left = innerWidth - margin - width;
    else left = margin;
    left = Math.max(margin, Math.min(left, Math.max(margin, innerWidth - width - margin)));
    const top = Math.max(margin, Math.min(rect.top - 5, Math.max(margin, innerHeight - height - margin)));
    menu.style.left = Math.round(left) + 'px';
    menu.style.top = Math.round(top) + 'px';
    menu.style.visibility = 'visible';

    if (focusFirst.current) {
      focusFirst.current = false;
      menu.querySelector<HTMLButtonElement>('button')?.focus({ preventScroll: true });
    }

    const outside = (event: Event) => {
      if (event.target instanceof Node && root.current?.contains(event.target)) return;
      close();
    };
    const onScroll = (event: Event) => {
      if (event.target instanceof Node && menu.contains(event.target)) return;
      close();
    };
    const dismiss = () => close();
    window.addEventListener('pointerdown', outside, true);
    window.addEventListener('focusin', outside, true);
    window.addEventListener('scroll', onScroll, true);
    window.addEventListener('resize', dismiss);
    window.addEventListener('blur', dismiss);
    return () => {
      window.removeEventListener('pointerdown', outside, true);
      window.removeEventListener('focusin', outside, true);
      window.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('resize', dismiss);
      window.removeEventListener('blur', dismiss);
    };
  }, [open]);

  function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    const target = event.target as HTMLElement;
    const inSubmenu = !!submenu.current?.contains(target);
    const key = event.key;

    if (inSubmenu) {
      if (key === 'ArrowDown' || key === 'ArrowUp') {
        const buttons = Array.from(submenu.current?.querySelectorAll<HTMLButtonElement>('button') ?? []);
        const index = buttons.indexOf(target as HTMLButtonElement);
        const next = key === 'ArrowDown' ? index + 1 : index - 1;
        focusItem(next);
        event.preventDefault();
        event.stopPropagation();
      } else if (key === 'Home') {
        focusItem(0);
        event.preventDefault();
        event.stopPropagation();
      } else if (key === 'End') {
        focusItem(-1);
        event.preventDefault();
        event.stopPropagation();
      } else if (key === 'ArrowLeft' || key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        close(true);
      } else if (key === 'ArrowRight') {
        event.preventDefault();
        event.stopPropagation();
      } else if (key === 'Tab') {
        close();
      }
      return;
    }

    if (key === 'ArrowRight') {
      event.preventDefault();
      event.stopPropagation();
      if (open) {
        focusItem(0);
      } else {
        openNow(true);
      }
    } else if (key === 'ArrowDown' || key === 'ArrowUp') {
      if (!open) return;
      event.preventDefault();
      event.stopPropagation();
      focusItem(key === 'ArrowDown' ? 0 : -1);
    } else if (key === 'ArrowLeft' || key === 'Escape') {
      if (!open) return;
      event.preventDefault();
      event.stopPropagation();
      close(true);
    } else if (key === 'Tab' && open) {
      close();
    }
  }

  function onTriggerPointerEnter(event: ReactPointerEvent<HTMLButtonElement>) {
    if (event.pointerType && event.pointerType !== 'mouse') return;
    scheduleHoverOpen();
  }
  function onPointerEnter(event: ReactPointerEvent<HTMLDivElement>) {
    if (event.pointerType && event.pointerType !== 'mouse') return;
    clearCloseTimer();
  }
  function onPointerLeave(event: ReactPointerEvent<HTMLDivElement>) {
    if (event.pointerType && event.pointerType !== 'mouse') return;
    scheduleHoverClose(220);
  }

  return (
    <div
      className="pi-copy-menu"
      ref={root}
      onKeyDown={onKeyDown}
      onPointerEnter={onPointerEnter}
      onPointerLeave={onPointerLeave}
    >
      <button
        type="button"
        ref={trigger}
        className="pi-copy-trigger"
        aria-label="复制"
        aria-expanded={open}
        onClick={() => {
          if (!open) openNow(false);
          else if (openedByHover.current) openedByHover.current = false;
          else close();
        }}
        onPointerEnter={onTriggerPointerEnter}
        onPointerLeave={(event) => {
          if (event.pointerType && event.pointerType !== 'mouse') return;
          clearOpenTimer();
          scheduleHoverClose(260);
        }}
      >
        <span className="pi-copy-glyph" aria-hidden="true">
          <Icon name="copy" size={15} />
        </span>
        <span className="pi-copy-label">复制</span>
        <svg className="pi-copy-chevron" width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
          <path
            d="m4.5 2.5 3.5 3.5-3.5 3.5"
            stroke="currentColor"
            fill="none"
            strokeWidth="1.25"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      </button>
      {open && (
        <div
          className="pi-copy-submenu"
          ref={submenu}
          role="group"
          aria-label="复制"
          onPointerEnter={onPointerEnter}
          onPointerLeave={onPointerLeave}
        >
          {items.map((item, index) => (
            <button
              type="button"
              key={item.kind}
              className="pi-copy-item"
              aria-label={item.label}
              onClick={() => {
                close();
                copy(item.kind);
              }}
              onPointerEnter={() => focusItem(index)}
            >
              <span className="pi-copy-item-label">{item.label}</span>
              <span className="pi-copy-shortcut" aria-hidden="true">
                {item.shortcut}
              </span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
