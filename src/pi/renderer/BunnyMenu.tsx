import { useEffect, useRef, useState } from 'react';
import { Icon, type IconName } from '../../renderer/Icons';
import type { TaskFile } from './assistant-desk';
import { deliveryFileOpenable } from '../delivery-document';

interface MenuAction {
  label: string;
  icon: IconName;
  run: () => void | Promise<void>;
  disabled?: boolean;
  success?: string;
}

export function BunnyMenu({
  label,
  title,
  actions,
}: {
  label: string;
  title: string;
  actions: MenuAction[];
}) {
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [feedback, setFeedback] = useState<{ text: string; error?: boolean }>();
  useEffect(() => {
    if (!feedback) return;
    const timer = window.setTimeout(() => setFeedback(undefined), 3500);
    return () => window.clearTimeout(timer);
  }, [feedback]);
  function close() {
    menu.current?.hidePopover();
    trigger.current?.focus({ preventScroll: true });
  }
  function toggle() {
    const element = menu.current;
    const button = trigger.current;
    if (!element || !button) return;
    if (element.matches(':popover-open')) {
      close();
      return;
    }
    setFeedback(undefined);
    const rect = button.getBoundingClientRect();
    const height = actions.length * 33 + 14;
    element.style.left = Math.max(8, Math.min(rect.right - 188, window.innerWidth - 196)) + 'px';
    element.style.top =
      (rect.bottom + height > window.innerHeight ? Math.max(8, rect.top - height - 4) : rect.bottom + 4) +
      'px';
    element.showPopover();
    element.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus({ preventScroll: true });
  }
  async function select(action: MenuAction) {
    close();
    try {
      await action.run();
      if (action.success) setFeedback({ text: action.success });
    } catch (error) {
      const text = (error instanceof Error ? error.message : String(error)).replace(
        /^Error invoking remote method '[^']+': Error: /,
        '',
      );
      setFeedback({ text, error: true });
    }
  }
  return (
    <div className="pia-bunny-menu-anchor">
      <button
        type="button"
        ref={trigger}
        className="pia-bunny-icon pia-bunny-more"
        aria-label={label}
        title={title}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={toggle}
      >
        <span aria-hidden="true">⋯</span>
      </button>
      <div
        className="pia-bunny-menu"
        ref={menu}
        role="menu"
        aria-label={label}
        popover="auto"
        onToggle={(event) => setOpen(event.currentTarget.matches(':popover-open'))}
        onKeyDown={(event) => {
          if (event.key === 'Escape') {
            event.preventDefault();
            event.stopPropagation();
            close();
          } else if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
            event.preventDefault();
            const buttons = Array.from(
              event.currentTarget.querySelectorAll<HTMLButtonElement>('button:not(:disabled)'),
            );
            const current = buttons.indexOf(document.activeElement as HTMLButtonElement);
            const next =
              event.key === 'Home'
                ? 0
                : event.key === 'End'
                  ? buttons.length - 1
                  : (current + (event.key === 'ArrowDown' ? 1 : buttons.length - 1)) % buttons.length;
            buttons[next]?.focus();
          }
        }}
      >
        {actions.map((action) => (
          <button
            key={action.label}
            role="menuitem"
            type="button"
            disabled={action.disabled}
            onClick={() => void select(action)}
          >
            <Icon name={action.icon} size={15} /> {action.label}
          </button>
        ))}
      </div>
      {feedback && (
        <span className="pia-bunny-feedback" role={feedback.error ? 'alert' : 'status'}>
          {feedback.text}
        </span>
      )}
    </div>
  );
}

export function DeliveryMenu({
  label,
  file,
  preview,
  quote,
}: {
  label: string;
  file: TaskFile;
  preview: () => void;
  quote?: () => void;
}) {
  return (
    <BunnyMenu
      label={label}
      title="更多文件操作"
      actions={[
        { label: '预览', icon: 'eye', run: preview },
        ...(quote
          ? [
              {
                label: '引用到对话框',
                icon: 'reply' as const,
                disabled: !file.version || file.snapshotAvailable === false,
                run: quote,
              },
            ]
          : []),
        {
          label: '在文件夹中显示',
          icon: 'folder',
          disabled: !file.version,
          run: async () => {
            if (file.version) await window.friendPi.revealDelivery(file.sessionId, file.version);
          },
        },
        ...(deliveryFileOpenable(file)
          ? [
              {
                label: '使用默认应用打开',
                icon: 'file' as const,
                run: async () => {
                  if (file.version) await window.friendPi.openDelivery(file.sessionId, file.version);
                },
              },
            ]
          : []),
      ]}
    />
  );
}
