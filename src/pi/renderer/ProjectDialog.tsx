import { useEffect, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent as ReactKeyboardEvent } from 'react';
import type { Session } from '../shared';
import { Icon } from '../../renderer/Icons';
import { loadOrganization, projectName } from './sidebar-organization';
import './project-dialog.css';

interface Props {
  session: Session;
  sessions: Session[];
  onClose: () => void;
  onChange: (target: string | null) => Promise<void>;
}

type Entry = {
  path: string;
  name: string;
  subtitle: string;
  search: string;
  updated: number;
  current: boolean;
  temporary: boolean;
};

const TEMP_NAME = '临时会话';
const TEMP_SUBTITLE = '本机独立工作区';

function isStandaloneChat(item: Session): boolean {
  return (
    item.kind === 'chat' &&
    !item.archived &&
    !item.temporary &&
    !item.isChild &&
    !item.managed &&
    !item.taskId &&
    !item.delegationRoot &&
    !item.takeover
  );
}

export function ProjectDialog(props: Props) {
  return <ProjectEditor key={props.session.id} {...props} />;
}
export default ProjectDialog;

function ProjectEditor({ session, sessions, onClose, onChange }: Props) {
  const [{ state: organization }] = useState(loadOrganization);
  const [query, setQuery] = useState('');
  const [target, setTarget] = useState<string | null>(session.workspace);
  const [extra, setExtra] = useState<string[]>([]);
  const [activePath, setActivePath] = useState(session.workspace);
  const [picking, setPicking] = useState(false);
  const [switching, setSwitching] = useState(false);
  const [error, setError] = useState('');
  const [retry, setRetry] = useState<'switch' | 'pick' | ''>('');
  const searchRef = useRef<HTMLInputElement>(null);
  const itemsRef = useRef(new Map<string, HTMLButtonElement>());
  const previousFocus = useRef<HTMLElement | null>(
    typeof document !== 'undefined' && document.activeElement instanceof HTMLElement
      ? document.activeElement
      : null,
  );
  const pickSequence = useRef(0);
  const switchSequence = useRef(0);
  const mounted = useRef(true);
  const busy = picking || switching;

  useEffect(() => {
    mounted.current = true;
    searchRef.current?.focus();
    return () => {
      mounted.current = false;
      pickSequence.current++;
      switchSequence.current++;
      const previous = previousFocus.current;
      if (previous && previous.isConnected) previous.focus();
    };
  }, []);

  const entries = useMemo<Entry[]>(() => {
    const map = new Map<string, number>();
    for (const item of sessions) {
      if (!item || !isStandaloneChat(item)) continue;
      const path = item.workspace;
      if (typeof path !== 'string' || !path) continue;
      const time = Math.max(item.updated || 0, item.created || 0) || 0;
      const known = map.get(path);
      if (known === undefined || time > known) map.set(path, time);
    }
    const currentPath = session.workspace;
    if (typeof currentPath === 'string' && currentPath) {
      const time = Math.max(session.updated || 0, session.created || 0) || 0;
      const known = map.get(currentPath);
      if (known === undefined || time > known) map.set(currentPath, time);
    }
    for (let index = 0; index < extra.length; index++) {
      const path = extra[index];
      if (!path || map.has(path)) continue;
      map.set(path, Number.MAX_SAFE_INTEGER - index);
    }
    const temporaryPath =
      session.temporary && typeof currentPath === 'string' && currentPath ? currentPath : undefined;
    return Array.from(map, ([path, updated]) => {
      const temporary = path === temporaryPath;
      const name = temporary ? TEMP_NAME : projectName(organization, path) || path;
      const subtitle = temporary ? TEMP_SUBTITLE : path;
      return {
        path,
        name,
        subtitle,
        search: (temporary ? `${name}\n${subtitle}` : `${path}\n${name}`).toLowerCase(),
        updated,
        current: path === currentPath,
        temporary,
      };
    }).sort((a, b) => b.updated - a.updated || a.name.localeCompare(b.name) || a.path.localeCompare(b.path));
  }, [sessions, session.workspace, session.updated, session.created, extra, organization]);

  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase();
    if (!needle) return entries;
    return entries.filter((entry) => entry.search.includes(needle));
  }, [entries, query]);

  const foundIndex = filtered.findIndex((entry) => entry.path === activePath);
  const activeIndex = foundIndex >= 0 ? foundIndex : 0;
  const activeEntry = filtered[activeIndex];

  useEffect(() => {
    if (!activeEntry) return;
    const element = itemsRef.current.get(activeEntry.path);
    element?.scrollIntoView?.({ block: 'nearest' });
  }, [activeEntry?.path]);

  const removal = target === null;
  const same = removal ? !!session.temporary : target === session.workspace;
  const canConfirm =
    !busy && !same && (removal ? !session.temporary : typeof target === 'string' && target.trim().length > 0);
  const targetName = removal
    ? ''
    : (entries.find((entry) => entry.path === target)?.name ??
      (typeof target === 'string'
        ? session.temporary && target === session.workspace
          ? TEMP_NAME
          : projectName(organization, target)
        : ''));

  const note = removal
    ? session.temporary
      ? '当前已是独立临时工作区，无需移出。'
      : '移出后会话将在独立临时工作区继续。会话历史和草稿保留，旧目录中的文件不会搬运。后续工具将在新目录运行，权限重置为逐项审批。'
    : same
      ? '当前已在该项目，无需切换。'
      : `将切换到「${targetName}」。会话历史和草稿保留，旧目录中的文件不会搬运。后续工具将在新目录运行，权限重置为逐项审批。`;

  function choose(path: string) {
    if (busy) return;
    setTarget(path);
    setActivePath(path);
    setError('');
    setRetry('');
  }

  function removeFromProject() {
    if (busy || session.temporary) return;
    setTarget(null);
    setError('');
    setRetry('');
  }

  function close() {
    if (switching) return;
    pickSequence.current++;
    setPicking(false);
    onClose();
  }

  async function pickFolder() {
    if (busy) return;
    const turn = ++pickSequence.current;
    setPicking(true);
    setError('');
    setRetry('pick');
    try {
      const selected = await window.friendPi.pickHandoffProject();
      if (pickSequence.current !== turn || !mounted.current) return;
      if (!selected) {
        setRetry('');
        return;
      }
      setExtra((previous) => (previous.includes(selected) ? previous : [...previous, selected]));
      setTarget(selected);
      setActivePath(selected);
      setQuery('');
      setRetry('');
    } catch (reason) {
      if (pickSequence.current === turn && mounted.current) {
        setError(reason instanceof Error ? reason.message : '无法选择文件夹，请重试');
        setRetry('pick');
      }
    } finally {
      if (pickSequence.current === turn && mounted.current) setPicking(false);
    }
  }

  async function confirmSwitch() {
    if (busy || !canConfirm) return;
    const next = target;
    const turn = ++switchSequence.current;
    setSwitching(true);
    setError('');
    setRetry('switch');
    try {
      await onChange(next);
      if (switchSequence.current !== turn) return;
      if (!mounted.current) return;
      setRetry('');
      onClose();
    } catch (reason) {
      if (switchSequence.current === turn && mounted.current) {
        setError(reason instanceof Error ? reason.message : '切换项目失败，请重试');
        setRetry('switch');
      }
    } finally {
      if (switchSequence.current === turn && mounted.current) setSwitching(false);
    }
  }

  function handleKeyDown(event: ReactKeyboardEvent<HTMLElement>) {
    if (event.key === 'Escape') {
      event.stopPropagation();
      if (switching) return;
      event.preventDefault();
      close();
      return;
    }
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      if (!filtered.length || event.altKey || event.ctrlKey || event.metaKey) return;
      event.preventDefault();
      const step = event.key === 'ArrowDown' ? 1 : -1;
      const next = filtered[(activeIndex + step + filtered.length) % filtered.length];
      if (next) setActivePath(next.path);
      return;
    }
    if (event.key === 'Enter' && event.target === searchRef.current) {
      const entry = filtered[activeIndex];
      if (!entry) return;
      event.preventDefault();
      choose(entry.path);
    }
  }

  return (
    <div
      className="pi-modal-backdrop pi-project-backdrop"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) close();
      }}
    >
      <section
        className="pi-project-dialog"
        role="dialog"
        aria-modal="true"
        aria-label="切换项目"
        aria-busy={busy || undefined}
        onKeyDown={handleKeyDown}
      >
        <header className="pi-project-heading">
          <button
            type="button"
            className="pi-button pi-project-back"
            aria-label="返回"
            disabled={switching}
            onClick={close}
          >
            <Icon name="back" size={15} />
            <span>返回</span>
          </button>
          <h2>切换项目</h2>
          <button
            type="button"
            className="pi-icon-button"
            aria-label="关闭"
            disabled={switching}
            onClick={close}
          >
            ×
          </button>
        </header>

        <div className="pi-project-search">
          <Icon name="search" size={16} />
          <input
            ref={searchRef}
            type="search"
            aria-label="搜索项目"
            placeholder="搜索项目"
            value={query}
            autoFocus
            disabled={busy}
            aria-controls="pi-switch-project-list"
            aria-activedescendant={activeEntry ? `pi-project-option-${activeIndex}` : undefined}
            onChange={(event) => {
              setQuery(event.target.value);
              setActivePath('');
            }}
          />
        </div>

        <div
          className="pi-switch-project-list"
          id="pi-switch-project-list"
          role="listbox"
          aria-label="项目列表"
        >
          {filtered.length === 0 && <p className="pi-project-empty">没有匹配的项目</p>}
          {filtered.map((entry, index) => {
            const selected = target === entry.path;
            const active = index === activeIndex;
            return (
              <button
                key={entry.path}
                ref={(element) => {
                  if (element) itemsRef.current.set(entry.path, element);
                  else itemsRef.current.delete(entry.path);
                }}
                type="button"
                role="option"
                id={`pi-project-option-${index}`}
                aria-selected={selected}
                className={`pi-project-option${selected ? ' is-selected' : ''}${active ? ' is-active' : ''}`}
                title={entry.temporary ? undefined : entry.path}
                disabled={busy}
                tabIndex={-1}
                onClick={() => choose(entry.path)}
                onMouseEnter={() => {
                  if (!busy) setActivePath(entry.path);
                }}
              >
                <span className="pi-project-icon">
                  <Icon name="folder" size={16} />
                </span>
                <span className="pi-project-text">
                  <strong title={entry.name}>{entry.name}</strong>
                  <small title={entry.temporary ? undefined : entry.path}>{entry.subtitle}</small>
                </span>
                {entry.current && <span className="pi-project-badge">当前</span>}
                <span className="pi-project-check" aria-hidden="true">
                  {selected && <Icon name="check" size={15} />}
                </span>
              </button>
            );
          })}
        </div>

        <div className="pi-project-messages">
          {switching && (
            <span className="pi-project-status" role="status">
              正在切换项目…
            </span>
          )}
          {picking && (
            <span className="pi-project-status" role="status">
              正在打开文件夹选择器…
            </span>
          )}
          {error && (
            <div className="pi-project-error" role="alert">
              <span>{error}</span>
              {retry && (
                <button
                  type="button"
                  className="pi-button"
                  disabled={busy}
                  onClick={() => (retry === 'pick' ? void pickFolder() : void confirmSwitch())}
                >
                  重试
                </button>
              )}
            </div>
          )}
        </div>

        <footer className="pi-project-footer">
          <p className="pi-project-note" role="note">
            {note}
          </p>
          <div className="pi-project-actions" role="group" aria-label="切换确认">
            <button
              type="button"
              className="pi-button pi-project-pick"
              disabled={busy}
              aria-busy={picking || undefined}
              onClick={() => void pickFolder()}
            >
              <Icon name="folder" size={15} />
              <span>选择文件夹</span>
            </button>
            {!session.temporary && (
              <button
                type="button"
                className="pi-button"
                disabled={busy || removal}
                aria-pressed={removal}
                onClick={removeFromProject}
              >
                从项目移除
              </button>
            )}
            <button
              type="button"
              className="pi-button pi-primary"
              disabled={!canConfirm}
              aria-busy={switching || undefined}
              onClick={() => void confirmSwitch()}
            >
              {switching ? '正在切换…' : removal ? '确认移出' : '确认切换'}
            </button>
          </div>
        </footer>
      </section>
    </div>
  );
}
