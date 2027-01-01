import { useEffect, useMemo, useRef } from 'react';
import { Icon, type IconName } from '../../renderer/Icons';
import type { MentionOption } from './mention-options';
import './mention-picker.css';

type MentionRow = { item: MentionOption; index: number };

function iconFor(item: MentionOption): IconName {
  switch (item.kind) {
    case 'file':
      return item.value.endsWith('/') ? 'folder' : 'file';
    case 'local':
      return 'file';
    case 'agent':
    case 'bot':
      return 'agent';
    case 'skill':
      return 'skills';
    case 'matter':
      return 'context';
    case 'task':
      return 'rounds';
    case 'delivery':
      return 'archive';
    case 'wholeConversation':
    case 'conversation':
      return 'chat';
  }
}

function isDirectory(item: MentionOption) {
  return item.kind === 'file' && item.value.endsWith('/');
}

export function MentionPicker({
  options,
  index,
  select,
  loading,
  filesOnly,
  id,
}: {
  options: MentionOption[];
  index: number;
  select: (item: MentionOption) => void;
  loading: boolean;
  filesOnly: boolean;
  id: string;
}) {
  const listRef = useRef<HTMLDivElement>(null);
  const groups = useMemo(() => {
    const map = new Map<string, MentionRow[]>();
    options.forEach((item, rowIndex) => {
      const rows = map.get(item.group);
      if (rows) rows.push({ item, index: rowIndex });
      else map.set(item.group, [{ item, index: rowIndex }]);
    });
    return [...map.entries()];
  }, [options]);

  useEffect(() => {
    if (index < 0) return;
    const list = listRef.current;
    if (!list) return;
    const row = list.querySelector<HTMLElement>(`[data-mention-row="${index}"]`);
    if (!row) return;
    const rowRect = row.getBoundingClientRect();
    const listRect = list.getBoundingClientRect();
    if (rowRect.top < listRect.top) {
      list.scrollTop -= listRect.top - rowRect.top + 4;
    } else if (rowRect.bottom > listRect.bottom) {
      list.scrollTop += rowRect.bottom - listRect.bottom + 4;
    }
  }, [index, options]);

  const empty = options.length === 0;

  return (
    <div
      className="pi-popover pi-mention-picker"
      role="listbox"
      id={id}
      aria-label={filesOnly ? '项目文件' : '选择引用'}
      aria-busy={loading || undefined}
    >
      <div className="pi-mention-picker__list" ref={listRef}>
        {empty && loading && (
          <div className="pi-mention-picker__empty" role="status" aria-live="polite">
            {filesOnly ? '正在查找项目文件…' : '正在查找可引用内容…'}
          </div>
        )}
        {empty && !loading && (
          <div className="pi-mention-picker__empty" role="status" aria-live="polite">
            {filesOnly ? '没有匹配的项目文件' : '没有匹配的引用'}
          </div>
        )}
        {groups.map(([group, rows]) => (
          <div className="pi-mention-picker__group" role="group" aria-label={group} key={group}>
            <div className="pi-mention-picker__group-title" aria-hidden="true">
              {group}
            </div>
            {rows.map(({ item, index: rowIndex }) => {
              const selected = rowIndex === index;
              const directory = isDirectory(item);
              const title = item.detail ? `${item.label} · ${item.detail}` : item.label;
              return (
                <button
                  type="button"
                  key={item.key}
                  className="pi-mention-picker__row"
                  role="option"
                  aria-label={item.kind === 'conversation' ? '摘录答复 ' + item.label : item.label}
                  aria-selected={selected}
                  id={`${id}-${rowIndex}`}
                  data-mention-row={rowIndex}
                  title={title}
                  onMouseDown={(event) => {
                    event.preventDefault();
                    event.stopPropagation();
                  }}
                  onClick={(event) => {
                    // Keep the window click handlers of an opened reference panel from closing it at once.
                    event.stopPropagation();
                    select(item);
                  }}
                >
                  <span className="pi-mention-picker__icon" aria-hidden="true">
                    <Icon name={iconFor(item)} size={15} />
                  </span>
                  <span className="pi-mention-picker__label">{item.label}</span>
                  {item.detail && (
                    <span className="pi-mention-picker__detail" aria-hidden="true">
                      {item.detail}
                    </span>
                  )}
                  {directory && (
                    <span className="pi-mention-picker__chevron" aria-hidden="true">
                      &gt;
                    </span>
                  )}
                </button>
              );
            })}
          </div>
        ))}
      </div>
      {!empty && (
        <div className="pi-mention-picker__foot" aria-hidden="true">
          {loading && <span className="pi-mention-picker__loading">正在查找…</span>}
          <span>
            <kbd>↑↓</kbd>选择
          </span>
          <span>
            <kbd>↵</kbd>确认
          </span>
          <span>
            <kbd>Esc</kbd>关闭
          </span>
        </div>
      )}
    </div>
  );
}
