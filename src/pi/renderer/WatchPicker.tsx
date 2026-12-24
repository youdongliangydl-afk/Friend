import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent } from 'react';
import './watch-picker.css';

type Chat = { id: string; name: string; kind: 'group' | 'p2p' };
type ChatKind = Chat['kind'] | 'all';

export function WatchPicker({
  ownerId,
  onChoose,
  disabled,
}: {
  ownerId: string;
  onChoose: (id: string, label: string) => void;
  disabled: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [chats, setChats] = useState<Chat[]>([]);
  const [more, setMore] = useState(false);
  const [query, setQuery] = useState('');
  const [kind, setKind] = useState<ChatKind>('all');
  const [activeIndex, setActiveIndex] = useState(-1);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const requestVersion = useRef(0);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const listId = useId();

  const load = useCallback(async () => {
    const version = ++requestVersion.current;
    setChats([]);
    setMore(false);
    setActiveIndex(-1);
    setError('');
    setLoading(true);
    try {
      const result = await window.friendPi.inboxChats({ ownerId });
      if (requestVersion.current !== version) return;
      setChats(result.chats);
      setMore(result.more);
    } catch (cause: unknown) {
      if (requestVersion.current === version) {
        setError(cause instanceof Error && cause.message ? cause.message : '最近会话加载失败，请重试。');
      }
    } finally {
      if (requestVersion.current === version) setLoading(false);
    }
  }, [ownerId]);

  function close(restoreFocus = true) {
    requestVersion.current += 1;
    setOpen(false);
    setChats([]);
    setMore(false);
    setQuery('');
    setKind('all');
    setActiveIndex(-1);
    setLoading(false);
    setError('');
    if (restoreFocus) triggerRef.current?.focus();
  }

  useEffect(() => {
    requestVersion.current += 1;
    setOpen(false);
    setChats([]);
    setMore(false);
    setQuery('');
    setKind('all');
    setActiveIndex(-1);
    setLoading(false);
    setError('');
    return () => {
      // Invalidate responses after an owner switch or unmount.
      requestVersion.current += 1;
    };
  }, [ownerId]);

  const filteredChats = useMemo(() => {
    const filter = query.trim().toLocaleLowerCase();
    return chats.filter(
      (chat) =>
        (kind === 'all' || chat.kind === kind) &&
        (!filter ||
          chat.name.toLocaleLowerCase().includes(filter) ||
          chat.id.toLocaleLowerCase().includes(filter)),
    );
  }, [chats, kind, query]);

  const activeIndexInRange = activeIndex >= 0 && activeIndex < filteredChats.length;
  const activeId = activeIndexInRange ? `${listId}-${activeIndex}` : undefined;

  useEffect(() => {
    if (activeId) document.getElementById(activeId)?.scrollIntoView({ block: 'nearest' });
  }, [activeId]);

  function choose(chat: Chat) {
    if (disabled || loading) return;
    close();
    onChoose(chat.id, chat.name);
  }

  function handleKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.nativeEvent.isComposing) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      close();
      return;
    }
    if (event.key === 'Enter') {
      event.preventDefault();
      const activeChat = activeIndexInRange ? filteredChats[activeIndex] : undefined;
      if (activeChat) choose(activeChat);
      return;
    }
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    event.preventDefault();
    if (!filteredChats.length || disabled || loading) return;
    setActiveIndex((current) => {
      if (event.key === 'ArrowDown') return current < 0 ? 0 : (current + 1) % filteredChats.length;
      return current < 0
        ? filteredChats.length - 1
        : (current - 1 + filteredChats.length) % filteredChats.length;
    });
  }

  return (
    <div className="watch-picker">
      <button
        ref={triggerRef}
        className="watch-picker-trigger"
        type="button"
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        disabled={disabled && !open}
        onClick={() => {
          if (open) close();
          else {
            setOpen(true);
            void load();
          }
        }}
      >
        选择最近会话
      </button>
      <span className="watch-picker-privacy">只显示会话名称、类型和 ID，不读取消息正文</span>
      {open && (
        <section className="watch-picker-panel" aria-label="最近会话选择器">
          <div className="watch-picker-filters">
            <label className="watch-picker-search">
              <span>过滤会话</span>
              <input
                autoFocus
                type="search"
                role="combobox"
                aria-label="按名称或 ID 过滤"
                aria-expanded="true"
                aria-controls={listId}
                aria-activedescendant={activeId}
                aria-autocomplete="list"
                autoComplete="off"
                spellCheck={false}
                disabled={disabled}
                value={query}
                placeholder="名称或 ID"
                onKeyDown={handleKeyDown}
                onChange={(event) => {
                  setQuery(event.target.value);
                  setActiveIndex(-1);
                }}
              />
            </label>
            <label className="watch-picker-kind">
              <span>类型</span>
              <select
                aria-label="会话类型"
                disabled={disabled}
                value={kind}
                onChange={(event) => {
                  setKind(event.target.value as ChatKind);
                  setActiveIndex(-1);
                }}
              >
                <option value="all">全部</option>
                <option value="p2p">单聊</option>
                <option value="group">群聊</option>
              </select>
            </label>
            <div className="watch-picker-actions">
              <button type="button" disabled={disabled || loading} onClick={() => void load()}>
                {loading ? '加载中…' : '刷新'}
              </button>
              <button type="button" onClick={() => close()}>
                关闭
              </button>
            </div>
          </div>
          <p className="watch-picker-hint">↑↓ 移动，Enter 选择，Esc 关闭</p>
          {loading && (
            <p className="watch-picker-status" role="status">
              正在加载最近会话…
            </p>
          )}
          {!loading && error && (
            <div className="watch-picker-error" role="alert">
              <span>{error}</span>
              <button type="button" disabled={disabled} onClick={() => void load()}>
                重试
              </button>
            </div>
          )}
          {!loading && !error && (
            <ul
              id={listId}
              className="watch-picker-list"
              role="listbox"
              aria-label="最近会话"
              hidden={filteredChats.length === 0}
            >
              {filteredChats.map((chat, index) => (
                <li
                  id={`${listId}-${index}`}
                  key={chat.id}
                  className={index === activeIndex ? 'is-active' : ''}
                  role="option"
                  aria-selected={index === activeIndex}
                  aria-disabled={disabled || loading}
                  onMouseEnter={() => setActiveIndex(index)}
                  onClick={() => choose(chat)}
                >
                  <span className="watch-picker-chat-name">{chat.name || '未命名会话'}</span>
                  <span className="watch-picker-chat-kind">{chat.kind === 'group' ? '群聊' : '单聊'}</span>
                  <code className="watch-picker-chat-id" title={chat.id}>
                    {chat.id}
                  </code>
                </li>
              ))}
            </ul>
          )}
          {!loading && !error && chats.length === 0 && (
            <p className="watch-picker-status">暂无最近会话，可继续手动输入 ID。</p>
          )}
          {!loading && !error && chats.length > 0 && filteredChats.length === 0 && (
            <p className="watch-picker-status">没有匹配的会话，请调整名称、ID 或类型。</p>
          )}
          {!loading && !error && more && (
            <p className="watch-picker-more">仅显示部分最近会话，其他会话可手动输入 ID。</p>
          )}
        </section>
      )}
    </div>
  );
}
