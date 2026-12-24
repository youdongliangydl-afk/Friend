import { useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react';
import { reactionGroups, quickReactions, reactionLabel, matchesReaction } from '../reactions';
import { Icon } from '../../renderer/Icons';
import './message-reactions.css';

const recentKey = 'pi.recent-message-reactions';
const maxRecent = 16;
const validReactions = new Set(reactionGroups.flatMap(({ entries }) => entries.map(({ emoji }) => emoji)));

function recentReactions(): string[] {
  try {
    const values: unknown = JSON.parse(localStorage.getItem(recentKey) ?? '[]');
    return Array.isArray(values)
      ? [
          ...new Set(
            values.filter((emoji): emoji is string => typeof emoji === 'string' && validReactions.has(emoji)),
          ),
        ].slice(0, maxRecent)
      : [];
  } catch {
    return [];
  }
}

function rememberReaction(emoji: string) {
  const recent = [emoji, ...recentReactions().filter((value) => value !== emoji)].slice(0, maxRecent);
  try {
    localStorage.setItem(recentKey, JSON.stringify(recent));
  } catch {
    // Recent choices are optional; the actual message response is saved by the host.
  }
}

function SmilePlus() {
  return (
    <svg
      aria-hidden="true"
      width="17"
      height="17"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinejoin="round"
      strokeLinecap="round"
    >
      <path d="M20 12.5a8.5 8.5 0 1 1-8.5-8.5h1M8.1 13.6a4 4 0 0 0 6.8 1M8.4 9.4h.1m6 0h.1M19 2v6m-3-3h6" />
    </svg>
  );
}

type FeedbackProps = { selected: readonly string[]; busy: boolean; onReact: (emoji: string) => void };

export function FeedbackButtons({ selected, busy, onReact }: FeedbackProps) {
  return (
    <>
      {(['👍', '👎'] as const).map((emoji) => {
        const label = reactionLabel(emoji);
        return (
          <button
            key={emoji}
            type="button"
            className="pi-feedback-button"
            aria-label={label}
            title={label}
            aria-pressed={selected.includes(emoji)}
            aria-disabled={busy}
            onClick={() => {
              if (!busy) onReact(emoji);
            }}
          >
            <span aria-hidden="true">{emoji}</span>
          </button>
        );
      })}
    </>
  );
}

export function ReactionBadges({ selected, busy, onReact }: FeedbackProps) {
  if (!selected.length) return null;
  return (
    <div className="pi-reaction-badges" aria-label="消息表情回应">
      {selected.map((emoji) => (
        <button
          key={emoji}
          type="button"
          aria-label={'取消' + reactionLabel(emoji) + '回应'}
          aria-pressed={true}
          title={'取消' + reactionLabel(emoji) + '回应'}
          aria-disabled={busy}
          onClick={() => {
            if (!busy) onReact(emoji);
          }}
        >
          <span aria-hidden="true">{emoji}</span>
          <small aria-hidden="true">1</small>
        </button>
      ))}
    </div>
  );
}

export function ReactionPicker({ selected, busy, onReact }: FeedbackProps) {
  const trigger = useRef<HTMLButtonElement>(null);
  const popover = useRef<HTMLDivElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const [open, setOpen] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [query, setQuery] = useState('');
  const [category, setCategory] = useState('全部');
  const [recent, setRecent] = useState<string[]>([]);

  function close() {
    popover.current?.hidePopover();
    trigger.current?.focus({ preventScroll: true });
  }

  function position() {
    const anchor = trigger.current;
    const panel = popover.current;
    if (!anchor || !panel?.matches(':popover-open')) return;
    const rect = anchor.getBoundingClientRect();
    const width = panel.offsetWidth;
    const height = panel.offsetHeight;
    const left = Math.max(8, Math.min(rect.left, window.innerWidth - width - 8));
    // Prefer below the trigger if it fits, otherwise place the picker above it.
    const below = rect.bottom + 6;
    const top = below + height <= window.innerHeight - 8 ? below : rect.top - height - 6;
    panel.style.left = `${left}px`;
    panel.style.top = `${Math.max(8, Math.min(top, window.innerHeight - height - 8))}px`;
  }

  function toggle() {
    const panel = popover.current;
    if (!panel || busy) return;
    if (panel.matches(':popover-open')) {
      close();
      return;
    }
    setOpen(true);
    panel.showPopover();
    position();
    panel.querySelector<HTMLButtonElement>('.pi-emoji-choice')?.focus({ preventScroll: true });
  }

  useLayoutEffect(() => {
    if (!open) return;
    position();
    if (expanded) search.current?.focus({ preventScroll: true });
    const scroll = trigger.current?.closest('.pi-chat-scroll');
    const dismiss = () => {
      if (popover.current?.matches(':popover-open')) popover.current.hidePopover();
    };
    const resize = () => position();
    const observer = new ResizeObserver(resize);
    if (popover.current) observer.observe(popover.current);
    scroll?.addEventListener('scroll', dismiss, { passive: true });
    window.addEventListener('resize', resize);
    return () => {
      observer.disconnect();
      scroll?.removeEventListener('scroll', dismiss);
      window.removeEventListener('resize', resize);
    };
  }, [open, expanded]);

  function choose(emoji: string) {
    if (!selected.includes(emoji)) rememberReaction(emoji);
    close();
    onReact(emoji);
  }

  function showAll() {
    setRecent(recentReactions());
    setExpanded(true);
  }

  function navigate(event: KeyboardEvent<HTMLDivElement>) {
    if (event.nativeEvent.isComposing) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      close();
      return;
    }
    if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) return;
    const target = document.activeElement;
    const buttons = Array.from(
      event.currentTarget.querySelectorAll<HTMLButtonElement>('.pi-emoji-choice, .pi-emoji-more'),
    );
    if (target === search.current) {
      if (event.key === 'ArrowDown' && buttons.length) {
        event.preventDefault();
        buttons[0].focus({ preventScroll: true });
      }
      return;
    }
    const index = buttons.indexOf(target as HTMLButtonElement);
    if (index < 0 || !buttons.length) return;
    event.preventDefault();
    const focus = (button: HTMLButtonElement) => {
      button.focus({ preventScroll: true });
      const viewport = button.closest<HTMLElement>('.pi-emoji-scroll');
      if (!viewport) return;
      const option = button.getBoundingClientRect();
      const bounds = viewport.getBoundingClientRect();
      if (option.top < bounds.top) viewport.scrollTop -= bounds.top - option.top;
      if (option.bottom > bounds.bottom) viewport.scrollTop += option.bottom - bounds.bottom;
    };
    if (event.key === 'Home' || event.key === 'End') {
      focus(buttons[event.key === 'Home' ? 0 : buttons.length - 1]);
      return;
    }
    const button = buttons[index];
    const grid = button.closest('.pi-emoji-grid');
    const columns = grid ? getComputedStyle(grid).gridTemplateColumns.split(' ').length : buttons.length;
    const offset =
      event.key === 'ArrowLeft'
        ? -1
        : event.key === 'ArrowRight'
          ? 1
          : event.key === 'ArrowUp'
            ? -columns
            : columns;
    focus(buttons[(index + offset + buttons.length) % buttons.length]);
  }

  function choice(emoji: string) {
    const label = reactionLabel(emoji);
    return (
      <button
        type="button"
        key={emoji}
        className="pi-emoji-choice"
        aria-label={label + ' ' + emoji}
        title={label}
        aria-pressed={selected.includes(emoji)}
        onClick={() => choose(emoji)}
      >
        {emoji}
      </button>
    );
  }

  const groups =
    category === '全部' ? reactionGroups : reactionGroups.filter((group) => group.name === category);
  const visibleGroups = !expanded
    ? []
    : groups
        .map(({ name, entries }) => ({
          name,
          entries: entries.filter(({ emoji }) => matchesReaction(emoji, query)),
        }))
        .filter(({ entries }) => entries.length);
  const showRecent = !!recent.length && !query.trim() && (category === '全部' || category === '最近使用');
  return (
    <>
      <button
        ref={trigger}
        type="button"
        className="pi-add-reaction"
        aria-label="添加表情"
        title="添加表情"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-disabled={busy}
        onClick={toggle}
      >
        <SmilePlus />
      </button>
      <div
        ref={popover}
        className={'pi-reaction-picker' + (expanded ? ' is-expanded' : '')}
        role="dialog"
        aria-label={expanded ? '更多表情' : '快捷表情回应'}
        popover="auto"
        onToggle={(event) => {
          if (event.currentTarget.matches(':popover-open')) return;
          setOpen(false);
          setExpanded(false);
          setCategory('全部');
          setQuery('');
        }}
        onKeyDown={navigate}
      >
        {!expanded ? (
          <div className="pi-emoji-quick">
            {quickReactions.map(choice)}
            <button
              type="button"
              className="pi-emoji-more"
              title="更多表情"
              aria-label="更多表情"
              onClick={showAll}
            >
              <Icon name="plus" size={17} />
            </button>
          </div>
        ) : (
          <>
            <label className="pi-emoji-search">
              <Icon name="search" size={15} />
              <input
                ref={search}
                type="search"
                aria-label="搜索表情"
                placeholder="搜索表情"
                value={query}
                onChange={(event) => {
                  setQuery(event.target.value);
                  setCategory('全部');
                }}
              />
            </label>
            {!query.trim() && (
              <div className="pi-emoji-categories" role="group" aria-label="表情分类">
                {[
                  '全部',
                  ...(recent.length ? ['最近使用'] : []),
                  ...reactionGroups.map((group) => group.name),
                ].map((name) => (
                  <button
                    key={name}
                    type="button"
                    aria-pressed={name === category}
                    onClick={() => setCategory(name)}
                  >
                    {name}
                  </button>
                ))}
              </div>
            )}
            <div className="pi-emoji-scroll" key={category + ':' + query}>
              {showRecent && (
                <section>
                  <h4>最近使用</h4>
                  <div className="pi-emoji-grid">{recent.map(choice)}</div>
                </section>
              )}
              {visibleGroups.map(({ name, entries }) => (
                <section key={name}>
                  <h4>{name}</h4>
                  <div className="pi-emoji-grid">{entries.map(({ emoji }) => choice(emoji))}</div>
                </section>
              ))}
              {!visibleGroups.length && !showRecent && (
                <p className="pi-emoji-empty" role="status">
                  没有找到表情
                </p>
              )}
            </div>
          </>
        )}
      </div>
    </>
  );
}
