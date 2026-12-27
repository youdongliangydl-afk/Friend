import { useEffect, useId, useRef, type ReactNode } from 'react';

// Native popovers stay above the file frame and outside the scroll containers.
// Size and place only after opening so keyboard zoom and short windows are respected.
export function WorkMenu({ name, label, children }: { name: string; label: string; children: ReactNode }) {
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
        aria-haspopup="dialog"
      >
        {label} <span aria-hidden="true">⌄</span>
      </button>
      <div
        id={id}
        popover="auto"
        role="dialog"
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
            cleanup.current = () => window.removeEventListener('resize', place);
            popup.querySelector<HTMLButtonElement>('button:not([disabled])')?.focus({ preventScroll: true });
          }
        }}
        onClick={(e) => {
          const b = e.target instanceof Element ? e.target.closest('button') : null;
          if (b && !b.closest('#friend-file-tab-menu') && !b.hasAttribute('data-tab-close'))
            e.currentTarget.hidePopover();
        }}
        onKeyDown={(e) => {
          if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
          const options = Array.from(
            e.currentTarget.querySelectorAll<HTMLButtonElement>('button:not([disabled])'),
          ).filter((b) => b.getClientRects().length);
          const i = options.indexOf(document.activeElement as HTMLButtonElement);
          e.preventDefault();
          options[(i + (e.key === 'ArrowDown' ? 1 : -1) + options.length) % options.length]?.focus();
        }}
      >
        {children}
      </div>
    </>
  );
}
