import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { FocusEvent, KeyboardEvent } from 'react';
import type { Message, View } from '../shared';
import { Icon } from '../../renderer/Icons';
import { loadTurnMarks, previewTurn, saveTurnMarks, TURN_MARKS } from './turn-preview';
import './turn-rail.css';

const timeFormat = new Intl.DateTimeFormat('zh-CN', {
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
});

function fileName(path: string): string {
  return path.split(/[\\/]/).filter(Boolean).at(-1) || path;
}

function revealTick(rail: HTMLElement, button: HTMLElement) {
  const top = button.offsetTop;
  const bottom = top + button.offsetHeight;
  if (top < rail.scrollTop) rail.scrollTop = top;
  else if (bottom > rail.scrollTop + rail.clientHeight) rail.scrollTop = bottom - rail.clientHeight;
}

export function TurnRail({
  view,
  questions,
  currentTurn,
  onJump,
}: {
  view: View;
  questions: readonly Message[];
  currentTurn: number;
  onJump: (id: string) => void;
}) {
  const { session } = view;
  const rail = useRef<HTMLElement>(null);
  const card = useRef<HTMLElement>(null);
  const closeTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const hoveredTick = useRef<string | undefined>(undefined);
  const hoveringCard = useRef(false);
  const focusOpened = useRef(false);
  const suppressFocus = useRef(false);
  const [openId, setOpenId] = useState<string>();
  const [focusedId, setFocusedId] = useState<string>();
  const [marks, setMarks] = useState(() => loadTurnMarks(localStorage, session.id));
  const cardId = useId();
  const preview = useMemo(() => (openId ? previewTurn(view, openId) : undefined), [view, openId]);
  const previewIndex = openId ? questions.findIndex((message) => message.id === openId) : -1;
  const visibleId = preview && previewIndex >= 0 ? openId : undefined;
  const currentId = questions[currentTurn]?.id ?? questions[0]?.id;
  const tabId = focusedId && questions.some((message) => message.id === focusedId) ? focusedId : currentId;

  const tick = useCallback(
    (id: string) => rail.current?.querySelector<HTMLButtonElement>(`[data-turn-id="${CSS.escape(id)}"]`),
    [],
  );
  const contains = useCallback(
    (target: EventTarget | null) =>
      target instanceof Node && (!!rail.current?.contains(target) || !!card.current?.contains(target)),
    [],
  );
  const close = useCallback(() => {
    clearTimeout(closeTimer.current);
    hoveredTick.current = undefined;
    hoveringCard.current = false;
    focusOpened.current = false;
    setOpenId(undefined);
  }, []);

  function show(id: string) {
    clearTimeout(closeTimer.current);
    setOpenId(id);
  }
  function closeAfterLeave() {
    clearTimeout(closeTimer.current);
    closeTimer.current = setTimeout(() => {
      if (
        !hoveredTick.current &&
        !hoveringCard.current &&
        !(focusOpened.current && contains(document.activeElement))
      )
        close();
    }, 180);
  }
  function blur(event: FocusEvent<HTMLElement>) {
    if (contains(event.relatedTarget)) return;
    focusOpened.current = false;
    setFocusedId(undefined);
    closeAfterLeave();
  }

  useEffect(() => () => clearTimeout(closeTimer.current), []);
  useEffect(() => {
    function changed(event: StorageEvent) {
      if (event.key === TURN_MARKS || event.key === null) setMarks(loadTurnMarks(localStorage, session.id));
    }
    window.addEventListener('storage', changed);
    return () => window.removeEventListener('storage', changed);
  }, [session.id]);

  // In a long transcript keep the reading position reachable, scrolling only the rail.
  // Hovering or keyboard browsing the rail leaves that selection alone.
  useLayoutEffect(() => {
    const nav = rail.current;
    const button = currentId && tick(currentId);
    if (nav && button && !openId && !nav.matches(':hover') && !contains(document.activeElement))
      revealTick(nav, button);
  }, [currentId, tick, contains]);

  useLayoutEffect(() => {
    if (!openId) return;
    if (!visibleId) {
      close();
      return;
    }
    const nav = rail.current;
    const panel = card.current;
    const button = tick(openId);
    const shell = nav?.parentElement;
    if (!nav || !panel || !button || !shell) {
      close();
      return;
    }
    function position() {
      if (!nav || !panel || !button || !shell) return;
      const bounds = shell.getBoundingClientRect();
      const railBounds = nav.getBoundingClientRect();
      const anchor = button.getBoundingClientRect();
      if (
        !bounds.height ||
        !railBounds.height ||
        anchor.bottom <= railBounds.top ||
        anchor.top >= railBounds.bottom
      ) {
        close();
        return;
      }
      const center = Math.min(railBounds.bottom, Math.max(railBounds.top, (anchor.top + anchor.bottom) / 2));
      const bottom = Math.max(6, bounds.height - panel.offsetHeight - 6);
      panel.style.top = `${Math.max(6, Math.min(bottom, center - bounds.top - 24))}px`;
      panel.style.visibility = 'visible';
    }
    // Layout and popup height may change independently during zoom, resize and streaming.
    const resize = new ResizeObserver(position);
    resize.observe(shell);
    resize.observe(nav);
    resize.observe(panel);
    nav.addEventListener('scroll', position, { passive: true });
    window.addEventListener('resize', position);
    position();
    return () => {
      resize.disconnect();
      nav.removeEventListener('scroll', position);
      window.removeEventListener('resize', position);
    };
  }, [openId, visibleId, tick, close]);

  useEffect(() => {
    if (!openId) return;
    function outside(event: PointerEvent) {
      if (!contains(event.target)) close();
    }
    function escape(event: globalThis.KeyboardEvent) {
      if (event.key === 'Escape' && !contains(event.target)) close();
    }
    document.addEventListener('pointerdown', outside, true);
    document.addEventListener('keydown', escape, true);
    window.addEventListener('blur', close);
    return () => {
      document.removeEventListener('pointerdown', outside, true);
      document.removeEventListener('keydown', escape, true);
      window.removeEventListener('blur', close);
    };
  }, [openId, contains, close]);

  function escape(event: KeyboardEvent<HTMLElement>) {
    if (event.key !== 'Escape' || !openId) return false;
    event.preventDefault();
    event.stopPropagation();
    const returnFocus = !!card.current?.contains(document.activeElement);
    const anchor = tick(openId);
    close();
    if (returnFocus && anchor) {
      suppressFocus.current = true;
      anchor.focus({ preventScroll: true });
      suppressFocus.current = false;
    }
    return true;
  }
  function navigate(event: KeyboardEvent<HTMLElement>) {
    if (escape(event) || event.altKey || event.metaKey || event.ctrlKey || event.shiftKey) return;
    const target = event.target as HTMLElement;
    if (event.key === 'Tab' && openId && target.dataset.turnId && target.dataset.turnId !== openId) {
      show(target.dataset.turnId);
      return;
    }
    if (!['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) return;
    const index = questions.findIndex((message) => message.id === target.dataset.turnId);
    if (index < 0) return;
    const next =
      event.key === 'Home'
        ? 0
        : event.key === 'End'
          ? questions.length - 1
          : Math.max(0, Math.min(questions.length - 1, index + (event.key === 'ArrowUp' ? -1 : 1)));
    const button = tick(questions[next].id);
    if (!button || !rail.current) return;
    event.preventDefault();
    event.stopPropagation();
    revealTick(rail.current, button);
    if (button === document.activeElement) {
      focusOpened.current = true;
      show(questions[next].id);
    } else button.focus({ preventScroll: true });
  }
  function toggleMark(id: string) {
    const next = new Set(marks);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    setMarks(next);
    saveTurnMarks(localStorage, session.id, next);
  }

  const marked = openId !== undefined && marks.has(openId);
  const at = preview?.at ? new Date(preview.at) : undefined;
  const time = at && Number.isFinite(at.getTime()) ? timeFormat.format(at) : '';
  return (
    <>
      <nav
        className="pi-turns pi-turn-rail"
        aria-label="跳转到问题"
        aria-description="使用上下方向键浏览轮次，回车跳转，Tab 查看标记操作"
        ref={rail}
        onKeyDown={navigate}
        onBlur={blur}
      >
        {questions.map((message, index) => {
          const showing = openId === message.id && !!preview;
          return (
            <button
              type="button"
              key={message.id}
              data-turn-id={message.id}
              data-marked={marks.has(message.id) || undefined}
              aria-label={`跳转到第 ${index + 1} 条对话`}
              aria-current={currentTurn === index ? 'location' : undefined}
              aria-description={marks.has(message.id) ? '已标记' : undefined}
              aria-expanded={showing}
              aria-controls={showing ? cardId : undefined}
              aria-describedby={showing ? `${cardId}-question ${cardId}-reply` : undefined}
              tabIndex={tabId === message.id ? 0 : -1}
              onPointerEnter={(event) => {
                if (event.pointerType === 'touch') return;
                hoveredTick.current = message.id;
                // Keep a focused mark button bound to the turn its user is reviewing.
                if (!card.current?.contains(document.activeElement)) {
                  // A keyboard scroll (e.g. Home) can slide a tick under a resting pointer;
                  // don't let that pointer steal the preview the keyboard just opened.
                  if (
                    focusOpened.current &&
                    rail.current?.contains(document.activeElement) &&
                    event.currentTarget !== document.activeElement
                  ) {
                    return;
                  }
                  show(message.id);
                }
              }}
              onPointerMove={(event) => {
                if (event.pointerType === 'touch') return;
                if (!event.movementX && !event.movementY) return;
                if (openId === message.id) return;
                if (card.current?.contains(document.activeElement)) return;
                show(message.id);
              }}
              onPointerLeave={() => {
                if (hoveredTick.current === message.id) hoveredTick.current = undefined;
                closeAfterLeave();
              }}
              onFocus={(event) => {
                setFocusedId(message.id);
                if (suppressFocus.current) return;
                focusOpened.current = true;
                if (rail.current) revealTick(rail.current, event.currentTarget);
                show(message.id);
              }}
              onClick={() => {
                close();
                onJump(message.id);
              }}
            />
          );
        })}
      </nav>
      {openId && preview && previewIndex >= 0 && (
        <section
          ref={card}
          id={cardId}
          className="pi-turn-preview"
          data-turn-id={openId}
          aria-label={`第 ${previewIndex + 1} 轮对话预览`}
          onPointerEnter={() => {
            hoveringCard.current = true;
            clearTimeout(closeTimer.current);
          }}
          onPointerLeave={() => {
            hoveringCard.current = false;
            closeAfterLeave();
          }}
          onFocus={() => {
            focusOpened.current = true;
            clearTimeout(closeTimer.current);
          }}
          onBlur={blur}
          onKeyDown={escape}
        >
          <div className="pi-turn-preview-top">
            <div className="pi-turn-preview-meta">
              <strong>第 {previewIndex + 1} 轮</strong>
              {time && <time dateTime={at?.toISOString()}>{time}</time>}
            </div>
            {session.archived ? (
              marked && (
                <span className="pi-turn-preview-mark is-static">
                  <span aria-hidden="true">★</span> 已标记
                </span>
              )
            ) : (
              <button
                type="button"
                className="pi-turn-preview-mark"
                aria-label="标记本轮"
                aria-pressed={marked}
                title={marked ? '取消标记' : '标记本轮'}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => toggleMark(openId)}
              >
                <span aria-hidden="true">{marked ? '★' : '☆'}</span>
                {marked ? '已标记' : '标记'}
              </button>
            )}
          </div>
          <p id={`${cardId}-question`} className="pi-turn-preview-question">
            {preview.question}
          </p>
          <div className="pi-turn-preview-section">
            <div className="pi-turn-preview-label">
              回答摘要
              {preview.status && <span>{preview.status === 'replying' ? '回复中' : '回复中断'}</span>}
            </div>
            <p
              id={`${cardId}-reply`}
              className={'pi-turn-preview-answer' + (!preview.reply ? ' is-empty' : '')}
            >
              {preview.reply || (preview.status === 'replying' ? '正在等待文字回复…' : '本轮暂无文字回复')}
            </p>
          </div>
          {preview.files.length > 0 && (
            <div className="pi-turn-preview-section pi-turn-preview-files">
              <div className="pi-turn-preview-label">
                <Icon name="file" size={14} />
                已编辑 {preview.files.length} 个文件
              </div>
              <ul>
                {preview.files.slice(0, 4).map((path) => (
                  <li key={path} title={path}>
                    {fileName(path)}
                  </li>
                ))}
                {preview.files.length > 4 && (
                  <li className="pi-turn-preview-more">+{preview.files.length - 4}</li>
                )}
              </ul>
            </div>
          )}
        </section>
      )}
    </>
  );
}
