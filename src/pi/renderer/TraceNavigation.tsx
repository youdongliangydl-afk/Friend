import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type MouseEvent } from 'react';
import { Icon } from '../../renderer/Icons';
import type { Message, Pending } from '../shared';
import { toolName, toolStatus } from './progress';
import { traceTarget } from './trace-summary';
import './trace-navigation.css';

export function TraceNavigation({
  messages,
  onLocate,
  pending,
  onClose,
}: {
  messages: readonly Message[];
  pending: Pending[];
  onClose: () => void;
  onLocate: (id: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [currentId, setCurrentId] = useState<string>();
  const inputRef = useRef<HTMLInputElement>(null);
  const openButtonRef = useRef<HTMLButtonElement>(null);
  const wasOpen = useRef(false);

  useEffect(() => {
    if (open) inputRef.current?.focus({ preventScroll: true });
    else if (wasOpen.current) openButtonRef.current?.focus();
    wasOpen.current = open;
  }, [open]);

  const steps = useMemo(
    () =>
      !open
        ? []
        : messages
            .filter((message) => message.role === 'tool')
            .map((message) => ({
              id: message.id,
              // Public receipt labels only: never search assistant text, tool output, or thinking.
              searchText: [
                toolName(message.tool),
                message.tool,
                traceTarget(
                  message,
                  pending.find((p) => !!p.callId && p.callId === message.callId),
                ),
                toolStatus(message, pending),
              ]
                .filter((value): value is string => !!value)
                .join('\n')
                .toLowerCase(),
            })),
    [messages, pending, open],
  );
  const normalizedQuery = query.trim().toLowerCase();
  const matches = normalizedQuery ? steps.filter((step) => step.searchText.includes(normalizedQuery)) : steps;
  const currentIndex = matches.findIndex((step) => step.id === currentId);
  function close() {
    setOpen(false);
    setQuery('');
    setCurrentId(undefined);
    onClose();
  }

  function locate(direction: 1 | -1) {
    if (!matches.length) return;
    const index =
      currentIndex < 0
        ? direction === 1
          ? 0
          : matches.length - 1
        : (currentIndex + direction + matches.length) % matches.length;
    const match = matches[index];
    if (!match) return;
    setCurrentId(match.id);
    onLocate(match.id);
    // Pointer navigation must not move focus away from the query field.
    inputRef.current?.focus({ preventScroll: true });
  }

  function onSearchKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.nativeEvent.isComposing) return;
    if (event.key === 'Enter') {
      event.preventDefault();
      locate(event.shiftKey ? -1 : 1);
    } else if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      close();
    }
  }

  function keepInputFocus(event: MouseEvent<HTMLButtonElement>) {
    event.preventDefault();
  }

  if (!open) {
    return (
      <button
        ref={openButtonRef}
        type="button"
        className="pi-trace-navigation-open"
        aria-label="查找步骤"
        title="查找并定位执行步骤"
        disabled={!messages.length}
        onClick={() => setOpen(true)}
      >
        <Icon name="search" size={13} />
        查找步骤
      </button>
    );
  }

  return (
    <div className="pi-trace-navigation" role="search" aria-label="定位执行步骤">
      <label className="pi-trace-navigation-query">
        <Icon name="search" size={13} />
        <input
          ref={inputRef}
          type="search"
          value={query}
          aria-label="查找步骤"
          placeholder="查找步骤"
          autoComplete="off"
          autoCapitalize="none"
          spellCheck={false}
          onChange={(event) => {
            setQuery(event.target.value);
            setCurrentId(undefined);
          }}
          onKeyDown={onSearchKeyDown}
        />
      </label>
      <output className="pi-trace-navigation-count" aria-label="步骤匹配位置" aria-live="polite">
        {currentIndex < 0 ? matches.length + ' 项' : currentIndex + 1 + '/' + matches.length}
      </output>
      <button
        type="button"
        aria-label="定位上一个匹配步骤"
        title="上一步（Shift+Enter）"
        disabled={!matches.length}
        onMouseDown={keepInputFocus}
        onClick={() => locate(-1)}
      >
        ↑
      </button>
      <button
        type="button"
        aria-label="定位下一个匹配步骤"
        title="下一步（Enter）"
        disabled={!matches.length}
        onMouseDown={keepInputFocus}
        onClick={() => locate(1)}
      >
        ↓
      </button>
      <button
        type="button"
        className="pi-trace-navigation-close"
        aria-label="关闭查找步骤"
        title="关闭（Esc）"
        onClick={close}
      >
        ×
      </button>
    </div>
  );
}
