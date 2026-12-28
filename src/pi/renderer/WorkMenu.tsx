import { useEffect, useId, useRef, type ReactNode } from 'react';

// Native popovers stay above the file frame and outside the scroll containers.
// Size and place only after opening so keyboard zoom and short windows are respected.
export function WorkMenu({ name, label, children, choice }: { name: string; label: string; children: ReactNode; choice?: boolean }) {
  const id = useId();
  const cleanup = useRef<() => void>(undefined);
  useEffect(() => () => cleanup.current?.(), []);
  const trigger = useRef<HTMLButtonElement>(null);
  return (
    <>
      <button
        className="work-menu-trigger"
        ref={trigger}
        aria-label={name}
        title={name}
        popoverTarget={id}
        aria-haspopup={choice ? 'listbox' : 'dialog'}
        aria-description={choice ? label : undefined}
        onKeyDown={e => {
          if (!choice || !['ArrowUp','ArrowDown'].includes(e.key)) return;
          e.preventDefault();
          document.getElementById(id)?.showPopover();
        }}
      >
        {label} <span aria-hidden="true">⌄</span>
      </button>
      <div
        id={id}
        popover="auto"
        role={choice ? 'listbox' : 'dialog'}
        aria-label={name}
        className="work-popup"
        onToggle={(e) => {
          const popup = e.currentTarget;
          cleanup.current?.();
          const place = () => {
            const anchor = trigger.current?.getBoundingClientRect();
            if (!anchor || !popup.matches(':popover-open')) return;
            popup.style.left =
              Math.max(10, Math.min(innerWidth - popup.offsetWidth - 10, anchor.right - popup.offsetWidth)) +
              'px';
            popup.style.top =
              Math.max(10, Math.min(innerHeight - popup.offsetHeight - 10, anchor.bottom + 6)) + 'px';
          };
          if (popup.matches(':popover-open')) {
            place();
            window.addEventListener('resize', place);
            const observer = new ResizeObserver(place);
            observer.observe(popup);
            cleanup.current = () => { observer.disconnect(); window.removeEventListener('resize', place); };
            (popup.querySelector<HTMLButtonElement>('button[aria-selected=true]') ??
              popup.querySelector<HTMLButtonElement>('button:not([disabled])'))?.focus({ preventScroll: true });
          }
        }}
        onClick={(e) => {
          const b = e.target instanceof Element ? e.target.closest('button') : null;
          if (b && !b.closest('#friend-file-tab-menu') && !b.hasAttribute('data-tab-close') && !b.hasAttribute('data-keep-open')) {
            e.currentTarget.hidePopover();
            if (choice) trigger.current?.focus();
          }
        }}
        onKeyDown={(e) => {
          if (choice && e.key === 'Escape') {
            e.preventDefault();
            e.currentTarget.hidePopover();
            trigger.current?.focus();
            return;
          }
          if (!['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(e.key)) return;
          const options = Array.from(
            e.currentTarget.querySelectorAll<HTMLButtonElement>('button:not([disabled])'),
          ).filter((b) => b.getClientRects().length);
          const i = options.indexOf(document.activeElement as HTMLButtonElement);
          e.preventDefault();
          const next = e.key === 'Home' ? 0 : e.key === 'End' ? options.length - 1 :
            (i + (e.key === 'ArrowDown' ? 1 : -1) + options.length) % options.length;
          options[next]?.focus();
        }}
      >
        {children}
      </div>
    </>
  );
}
