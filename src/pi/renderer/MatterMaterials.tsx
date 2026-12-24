import { useEffect, useRef, useState } from 'react';
import { Icon } from '../../renderer/Icons';
import type { DesktopPreferences } from '../preferences';
import type { MatterRecord, Task } from '../shared';
import type { TaskFile } from './assistant-desk';
import { deliveryFileOpenable } from '../delivery-document';
import { FilePreview } from './FilePreview';
import {
  filterMaterials,
  groupMaterials,
  libraryMaterialRows,
  materialCategories,
  materialCategory,
  materialCategoryCounts,
  materialCategoryLabel,
  materialCategoryOrder,
  materialTypes,
  matterMaterialRows,
  type LibraryMaterialSource,
  type MatterMaterialRow,
  type MaterialCategory,
  type MaterialView,
} from './matter-materials';
import './matter-materials.css';

type Row = MatterMaterialRow;
type Reference = Extract<Row, { kind: 'reference' }>;
const reason = (error: unknown) =>
  (error instanceof Error ? error.message : String(error)).replace(
    /^Error invoking remote method '[^']+': Error: /,
    '',
  );
const dateFormat = new Intl.DateTimeFormat('zh-CN', {
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
});

function ReferencePreview({
  row,
  matterId,
  owner,
  prefs,
  onClose,
}: {
  row: Reference;
  matterId: string;
  owner: string;
  prefs: DesktopPreferences;
  onClose: () => void;
}) {
  const [file, setFile] = useState<Awaited<ReturnType<typeof window.friendPi.matterPreview>>>();
  const [error, setError] = useState('');
  const panel = useRef<HTMLElement>(null);
  useEffect(() => {
    let active = true;
    void window.friendPi
      .matterPreview(matterId, row.index)
      .then((result) => {
        if (active) setFile(result);
      })
      .catch((error) => {
        if (active) setError(reason(error));
      });
    panel.current?.focus({ preventScroll: true });
    panel.current?.scrollIntoView({ block: 'nearest' });
    return () => {
      active = false;
    };
  }, [matterId, row.index]);
  return (
    <section
      ref={panel}
      className="pia-ref-preview"
      aria-label="参考资料预览"
      tabIndex={-1}
      onKeyDown={(event) => {
        if (event.key === 'Escape') {
          event.preventDefault();
          event.stopPropagation();
          onClose();
        }
      }}
    >
      <header>
        <strong>{row.name}</strong>
        <button className="pi-icon-button" aria-label="关闭参考资料预览" onClick={onClose}>
          ×
        </button>
      </header>
      {file?.image ? (
        <img src={file.image} alt={file.name} />
      ) : file ? (
        <FilePreview prefs={prefs} sessionId={owner} path={file.name} text={file.text ?? ''} />
      ) : error ? (
        <p role="alert">{error}</p>
      ) : (
        <p role="status">正在读取资料副本…</p>
      )}
    </section>
  );
}

function MaterialRow({
  row,
  matterId,
  owner,
  prefs,
  byTime,
  starred,
  onStar,
  selected,
  onSelect,
  onOpenFile,
  onQuoteFile,
  onLocateDelivery,
  open,
  onReference,
}: {
  row: Row;
  byTime: boolean;
  matterId: string;
  owner: string;
  prefs: DesktopPreferences;
  starred: boolean;
  onStar: () => void;
  selected: boolean;
  onSelect: (checked: boolean) => void;
  onOpenFile: (task: Task, file: TaskFile) => void;
  onQuoteFile: (task: Task, file: TaskFile) => void;
  onLocateDelivery?: (sessionId: string, version: string) => void;
  open: boolean;
  onReference: (open: boolean) => void;
}) {
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const menu = useRef<HTMLDetailsElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!menuOpen) return;
    const close = (event: Event) => {
      if (event.target instanceof Node && !menu.current?.contains(event.target)) setMenuOpen(false);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        setMenuOpen(false);
        menu.current?.querySelector('summary')?.focus();
      }
    };
    document.addEventListener('pointerdown', close, true);
    document.addEventListener('focusin', close);
    document.addEventListener('keydown', escape, true);
    return () => {
      document.removeEventListener('pointerdown', close, true);
      document.removeEventListener('focusin', close);
      document.removeEventListener('keydown', escape, true);
    };
  }, [menuOpen]);
  const canReveal = row.kind === 'reference' || (!!row.file.version && row.file.snapshotAvailable !== false);
  const canLocate = row.kind === 'delivery' && !!row.file.version && !!onLocateDelivery;
  const previewName =
    row.kind === 'reference' ? `预览参考资料 ${row.name}` : `预览资料 ${row.task.title} ${row.name}`;
  const preview = () => (row.kind === 'reference' ? onReference(!open) : onOpenFile(row.task, row.file));
  function closeReference() {
    onReference(false);
    trigger.current?.focus({ preventScroll: true });
  }
  async function reveal() {
    setError('');
    setBusy(true);
    try {
      if (row.kind === 'reference')
        await window.friendPi.act({ type: 'revealMatterFile', matterId, index: row.index });
      else if (row.file.version) await window.friendPi.revealDelivery(row.file.sessionId, row.file.version);
    } catch (error) {
      setError(reason(error));
    } finally {
      setBusy(false);
    }
  }
  function locate() {
    if (row.kind === 'delivery' && row.file.version) onLocateDelivery?.(row.file.sessionId, row.file.version);
  }
  async function openWithDefault() {
    if (row.kind !== 'delivery' || !row.file.version) return;
    setError('');
    setBusy(true);
    try {
      await window.friendPi.openDelivery(row.file.sessionId, row.file.version);
    } catch (error) {
      setError(reason(error));
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="pim-row-wrap" data-material-key={row.key}>
      <div className="pim-row" data-starred={starred} data-selected={selected || undefined}>
        <input
          type="checkbox"
          className="pim-check"
          aria-label={`选择 ${row.groupLabel} ${row.name}`}
          checked={selected}
          onChange={(event) => onSelect(event.target.checked)}
        />
        <button
          ref={trigger}
          className="pim-name"
          aria-label={previewName}
          title={row.path}
          aria-expanded={row.kind === 'reference' ? open : undefined}
          onClick={preview}
        >
          <span className="pim-file-icon">
            <Icon name="file" size={20} />
          </span>
          <span className="pim-name-text">
            <strong>{row.name}</strong>
            <small title={row.groupLabel}>
              {row.sourceLabel && (
                <span className="pim-source" title={row.sourceLabel}>
                  {row.sourceLabel}
                </span>
              )}
              {byTime && <>{row.groupLabel} · </>}
              <span>
                {row.kind === 'reference'
                  ? `${row.bytes.toLocaleString()} 字节`
                  : `第 ${row.ordinal} 版${row.latest ? '' : ' · 历史交付'}${!row.file.version || row.file.snapshotAvailable === false ? ' · 未存快照' : ''}`}
              </span>
            </small>
          </span>
        </button>
        <span className="pim-kind">{row.type}</span>
        {row.at ? (
          <time title={dateFormat.format(row.at)} dateTime={new Date(row.at).toISOString()}>
            {dateFormat.format(row.at)}
          </time>
        ) : (
          <span className="pim-time-unknown">时间未记录</span>
        )}
        <div className="pim-actions">
          <button
            className="pi-icon-button pim-star"
            aria-label={`${starred ? '取消星标' : '添加星标'} ${row.name}`}
            title={starred ? '取消星标' : '添加星标'}
            aria-pressed={starred}
            onClick={onStar}
          >
            <span aria-hidden="true">{starred ? '★' : '☆'}</span>
          </button>
          {row.kind === 'delivery' && (
            <button
              className="pi-icon-button"
              aria-label={`跳到会话中的位置 ${row.name}`}
              title="跳到会话中的位置"
              disabled={!canLocate}
              onClick={locate}
            >
              <Icon name="chat" size={15} />
            </button>
          )}
          <button
            className="pi-icon-button"
            aria-label={
              row.kind === 'reference' ? `在 Finder 中显示 ${row.name}` : `在文件夹中显示 ${row.name}`
            }
            title={row.kind === 'delivery' ? '在文件夹中显示原文件' : '在文件夹中显示'}
            disabled={busy || !canReveal}
            onClick={() => void reveal()}
          >
            <Icon name="folder" size={16} />
          </button>
          <details
            className="pim-menu"
            ref={menu}
            open={menuOpen}
            onToggle={(event) => setMenuOpen(event.currentTarget.open)}
          >
            <summary aria-label={`更多操作 ${row.name}`} title="更多操作">
              •••
            </summary>
            {menuOpen && (
              <div className="pim-menu-content">
                <button
                  onClick={() => {
                    setMenuOpen(false);
                    preview();
                  }}
                >
                  <Icon name="eye" size={15} /> 预览
                </button>
                {row.kind === 'delivery' && (
                  <button
                    disabled={!row.file.version || row.file.snapshotAvailable === false}
                    onClick={() => {
                      setMenuOpen(false);
                      onQuoteFile(row.task, row.file);
                    }}
                  >
                    <Icon name="reply" size={15} /> 引用到对话框
                  </button>
                )}
                {row.kind === 'delivery' && (
                  <button
                    disabled={!canLocate}
                    onClick={() => {
                      setMenuOpen(false);
                      locate();
                    }}
                  >
                    <Icon name="chat" size={15} /> 跳到会话中的位置
                  </button>
                )}
                <button
                  disabled={busy || !canReveal}
                  onClick={() => {
                    setMenuOpen(false);
                    void reveal();
                  }}
                >
                  <Icon name="folder" size={15} /> 在文件夹中显示
                </button>
                {row.kind === 'delivery' && deliveryFileOpenable(row.file) && (
                  <button
                    disabled={busy}
                    onClick={() => {
                      setMenuOpen(false);
                      void openWithDefault();
                    }}
                  >
                    <Icon name="file" size={15} /> 使用默认应用打开
                  </button>
                )}
              </div>
            )}
          </details>
        </div>
      </div>
      {error && (
        <p className="pia-error pim-action-error" role="alert">
          {error}
        </p>
      )}
      {row.kind === 'reference' && open && (
        <ReferencePreview
          key={row.key}
          row={row}
          matterId={matterId}
          owner={owner}
          prefs={prefs}
          onClose={closeReference}
        />
      )}
    </div>
  );
}

interface MaterialBrowserProps {
  mode: 'matter' | 'library';
  sources: LibraryMaterialSource[];
  /** Distinguishes group collapse and filter state between matters or matters filters. */
  scopeKey: string;
  /** Only a single matter resets its filters when the displayed record changes. */
  resetKey?: string;
  owner: string;
  prefs: DesktopPreferences;
  stars: Set<string>;
  onToggleStar: (keys: string[]) => void;
  onOpenFile: (task: Task, file: TaskFile) => void;
  onQuoteFile: (task: Task, file: TaskFile) => void;
  onLocateDelivery?: (sessionId: string, version: string) => void;
  onAdd?: () => void;
  busy?: boolean;
  initialView: MaterialView;
  matterFilter?: string;
  onMatterFilterChange?: (id: string) => void;
  matterOptions?: { id: string; label: string }[];
}

function MaterialBrowser({
  mode,
  sources,
  scopeKey,
  resetKey,
  owner,
  prefs,
  stars,
  onToggleStar,
  onOpenFile,
  onQuoteFile,
  onLocateDelivery,
  onAdd,
  busy,
  initialView,
  matterFilter,
  onMatterFilterChange,
  matterOptions,
}: MaterialBrowserProps) {
  const [query, setQuery] = useState('');
  const [type, setType] = useState('');
  const [starredOnly, setStarredOnly] = useState(false);
  const [category, setCategory] = useState<MaterialCategory | ''>('');
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  // A search reveals matching rows without modifying the user's normal group state.
  const [collapsedResults, setCollapsedResults] = useState<Set<string>>(new Set());
  useEffect(() => setCollapsedResults(new Set()), [scopeKey, query]);
  const [view, setView] = useState<MaterialView>(initialView);
  const [showAll, setShowAll] = useState(false);
  const [settings, setSettings] = useState(false);
  const viewPicker = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (resetKey === undefined) return;
    setQuery('');
    setType('');
    setStarredOnly(false);
    setCategory('');
    setCollapsed(new Set());
    setSelected(new Set());
    setCollapsedResults(new Set());
  }, [resetKey]);
  useEffect(() => {
    if (!settings) return;
    const dismiss = (event: Event) => {
      if (!viewPicker.current?.contains(event.target as Node)) setSettings(false);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        setSettings(false);
        viewPicker.current?.querySelector('button')?.focus();
      }
    };
    document.addEventListener('pointerdown', dismiss, true);
    document.addEventListener('focusin', dismiss, true);
    document.addEventListener('keydown', escape, true);
    return () => {
      document.removeEventListener('pointerdown', dismiss, true);
      document.removeEventListener('focusin', dismiss, true);
      document.removeEventListener('keydown', escape, true);
    };
  }, [settings]);
  const [openReference, setOpenReference] = useState<string>();
  const singleSource = sources[0];
  const rows =
    mode === 'library'
      ? libraryMaterialRows(sources, showAll)
      : singleSource
        ? matterMaterialRows(singleSource.record, singleSource.tasks, showAll)
        : [];
  const radioName =
    mode === 'library' ? 'material-view-library' : `material-view-${singleSource?.record.id ?? scopeKey}`;
  const types = materialTypes(rows);
  const selectedType = types.includes(type) ? type : '';
  const matching = filterMaterials(rows, query, selectedType, starredOnly, stars);
  const counts = materialCategoryCounts(matching);
  const presentCategories = materialCategories(rows);
  const categories = materialCategoryOrder.filter(
    (candidate) => presentCategories.includes(candidate) || candidate === category,
  );
  const visibleRows = category ? matching.filter((row) => materialCategory(row.name) === category) : matching;
  const groups = groupMaterials(visibleRows, view);
  const collapsedKeys = query.trim() ? collapsedResults : collapsed;
  const visibleKeys = new Set<string>();
  for (const group of groups) {
    if (collapsedKeys.has(`${scopeKey}:${group.key}`)) continue;
    for (const row of group.rows) visibleKeys.add(row.key);
  }
  const visibleSignature = JSON.stringify([...visibleKeys]);
  const selectedKeys = new Set([...selected].filter((key) => visibleKeys.has(key)));
  useEffect(() => {
    setSelected((previous) => {
      const next = new Set([...previous].filter((key) => visibleKeys.has(key)));
      return next.size === previous.size ? previous : next;
    });
  }, [visibleSignature]);
  // Sources may be removed, filtered or collapsed while a reference preview is open.
  useEffect(() => {
    if (openReference && !visibleKeys.has(openReference)) setOpenReference(undefined);
  }, [openReference, visibleSignature]);
  useEffect(() => {
    setCategory((current) => (current && !presentCategories.includes(current) ? '' : current));
    setType((current) => (current && !types.includes(current) ? '' : current));
  }, [presentCategories.join(','), types.join(',')]);
  function toggleSelected(key: string, checked: boolean) {
    setSelected((previous) => {
      const next = new Set(previous);
      if (checked) next.add(key);
      else next.delete(key);
      return next;
    });
  }
  function batchStar(starred: boolean) {
    const changed = [...selectedKeys].filter((key) => stars.has(key) !== starred);
    if (changed.length) onToggleStar(changed);
    setSelected(new Set());
  }
  const hasFilters = !!query.trim() || !!selectedType || starredOnly || !!category || !!matterFilter;
  function clearFilters() {
    setQuery('');
    setType('');
    setStarredOnly(false);
    setCategory('');
    if (matterFilter) onMatterFilterChange?.('');
  }
  function toggleGroup(key: string) {
    const toggle = query.trim() ? setCollapsedResults : setCollapsed;
    toggle((previous) => {
      const next = new Set(previous);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }
  return (
    <>
      <div className="pim-toolbar">
        {mode === 'library' && (
          <select
            className="pim-matter-filter"
            aria-label="按事项筛选资料"
            title="按事项筛选资料"
            value={matterFilter ?? ''}
            onChange={(event) => onMatterFilterChange?.(event.target.value)}
          >
            <option value="">全部事项</option>
            {(matterOptions ?? []).map((option) => (
              <option key={option.id} value={option.id}>
                {option.label}
              </option>
            ))}
          </select>
        )}
        <label className="pim-search">
          <Icon name="search" size={16} />
          <input
            type="search"
            aria-label="搜索资料"
            placeholder="搜索资料"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key !== 'Escape') return;
              if (!query && !selectedType && !starredOnly && !category && !matterFilter) return;
              event.preventDefault();
              event.stopPropagation();
              if (query) {
                setQuery('');
                return;
              }
              setType('');
              setStarredOnly(false);
              setCategory('');
              if (matterFilter) onMatterFilterChange?.('');
            }}
          />
        </label>
        <select
          aria-label="资料类型"
          title="资料类型"
          value={selectedType}
          onChange={(event) => setType(event.target.value)}
        >
          <option value="">所有类型</option>
          {types.map((type) => (
            <option key={type} value={type}>
              {type}
            </option>
          ))}
        </select>
        <button
          className="pi-button pim-filter-star"
          aria-label="仅显示星标资料"
          aria-pressed={starredOnly}
          onClick={() => setStarredOnly(!starredOnly)}
        >
          {' '}
          <span aria-hidden="true">{starredOnly ? '★' : '☆'}</span> 星标
        </button>
        <div className="pim-view" ref={viewPicker}>
          <button className="pi-button" aria-expanded={settings} onClick={() => setSettings(!settings)}>
            <Icon name="settings" size={15} /> 视图 <span aria-hidden="true">⌄</span>
          </button>
          {settings && (
            <div
              className="pim-view-options"
              onKeyDown={(event) => {
                if (event.key === 'Escape') setSettings(false);
              }}
            >
              <fieldset>
                <legend>分组方式</legend>
                <label>
                  <input
                    type="radio"
                    name={radioName}
                    checked={view === 'task'}
                    onChange={() => setView('task')}
                  />{' '}
                  按任务分组
                </label>
                <label>
                  <input
                    type="radio"
                    name={radioName}
                    checked={view === 'time'}
                    onChange={() => setView('time')}
                  />{' '}
                  按时间分组
                </label>
              </fieldset>
              <label className="pim-show-all">
                <input
                  type="checkbox"
                  checked={showAll}
                  onChange={(event) => setShowAll(event.target.checked)}
                />{' '}
                显示全部文件
              </label>
              <small>包括历史交付版本</small>
            </div>
          )}
        </div>
        <button
          className="pi-button pim-clear"
          aria-label="清除资料筛选"
          title="清除资料筛选"
          data-active={hasFilters}
          onClick={clearFilters}
        >
          清除资料筛选
        </button>
        {onAdd && (
          <button className="pi-button pim-add" onClick={onAdd} disabled={busy}>
            <Icon name="plus" size={15} /> 添加资料
          </button>
        )}
      </div>
      <div className="pim-categories" role="group" aria-label="资料分类">
        <button
          className="pim-category"
          aria-label="全部"
          aria-pressed={!category}
          onClick={() => setCategory('')}
        >
          全部<span className="pim-category-count">{matching.length}</span>
        </button>
        {categories.map((candidate) => (
          <button
            key={candidate}
            className="pim-category"
            aria-label={materialCategoryLabel(candidate)}
            aria-pressed={category === candidate}
            onClick={() => setCategory(category === candidate ? '' : candidate)}
          >
            {materialCategoryLabel(candidate)}
            <span className="pim-category-count">{counts[candidate]}</span>
          </button>
        ))}
      </div>
      {selectedKeys.size > 0 && (
        <div className="pim-selection" role="group" aria-label="批量选择操作">
          <span className="pim-selection-count" role="status">
            已选 {selectedKeys.size} 项
          </span>
          <button className="pi-button" onClick={() => setSelected(new Set(visibleKeys))}>
            全选可见
          </button>
          <button className="pi-button" onClick={() => setSelected(new Set())}>
            取消选择
          </button>
          <button className="pi-button" onClick={() => batchStar(true)}>
            批量添加星标
          </button>
          <button className="pi-button" onClick={() => batchStar(false)}>
            批量取消星标
          </button>
        </div>
      )}
      <div className="pim-list-header" aria-hidden="true">
        <span />
        <span>文件名</span>
        <span>类型</span>
        <span>时间</span>
        <span />
      </div>
      <section aria-label="事项交付资料" className="pim-groups">
        {groups.map((group) => {
          const collapseKey = `${scopeKey}:${group.key}`;
          const isCollapsed = collapsedKeys.has(collapseKey);
          return (
            <section
              className="pim-group"
              key={group.key}
              aria-label={group.label}
              data-collapsed={isCollapsed || undefined}
            >
              <h3>
                <button
                  className="pim-group-toggle"
                  aria-expanded={!isCollapsed}
                  aria-label={`${isCollapsed ? '展开资料组' : '收起资料组'} ${group.label}`}
                  onClick={() => toggleGroup(collapseKey)}
                >
                  <span aria-hidden="true">{isCollapsed ? '▸' : '▾'}</span>
                  {group.label}
                </button>
                <small>{group.rows.length} 份</small>
              </h3>
              {!isCollapsed &&
                group.rows.map((row) => (
                  <MaterialRow
                    key={row.key}
                    byTime={view === 'time'}
                    row={row}
                    matterId={row.matterId}
                    owner={owner}
                    prefs={prefs}
                    starred={stars.has(row.key)}
                    onStar={() => onToggleStar([row.key])}
                    selected={selectedKeys.has(row.key)}
                    onSelect={(checked) => toggleSelected(row.key, checked)}
                    onOpenFile={onOpenFile}
                    onQuoteFile={onQuoteFile}
                    onLocateDelivery={onLocateDelivery}
                    open={openReference === row.key}
                    onReference={(open) => setOpenReference(open ? row.key : undefined)}
                  />
                ))}
            </section>
          );
        })}
        {!groups.length && <p className="pia-empty">{rows.length ? '没有匹配的资料' : '暂无资料'}</p>}
      </section>
    </>
  );
}

export function MatterMaterials({
  record,
  tasks,
  owner,
  prefs,
  stars,
  onToggleStar,
  onOpenFile,
  onQuoteFile,
  onLocateDelivery,
  onAdd,
  busy,
}: {
  record: MatterRecord;
  tasks: Task[];
  owner: string;
  prefs: DesktopPreferences;
  stars: Set<string>;
  onToggleStar: (keys: string[]) => void;
  onOpenFile: (task: Task, file: TaskFile) => void;
  onQuoteFile: (task: Task, file: TaskFile) => void;
  onLocateDelivery?: (sessionId: string, version: string) => void;
  onAdd: () => void;
  busy: boolean;
}) {
  return (
    <section className="pim-materials" aria-label="全量资料">
      <MaterialBrowser
        mode="matter"
        sources={[{ record, tasks, label: '' }]}
        scopeKey={record.id}
        resetKey={record.id}
        owner={owner}
        prefs={prefs}
        stars={stars}
        onToggleStar={onToggleStar}
        onOpenFile={onOpenFile}
        onQuoteFile={onQuoteFile}
        onLocateDelivery={onLocateDelivery}
        onAdd={onAdd}
        busy={busy}
        initialView="task"
      />
    </section>
  );
}

export function BunnyLibrary({
  sources,
  owner,
  prefs,
  stars,
  onToggleStar,
  onOpenFile,
  onQuoteFile,
  onLocateDelivery,
  onBack,
}: {
  sources: LibraryMaterialSource[];
  owner: string;
  prefs: DesktopPreferences;
  stars: Set<string>;
  onToggleStar: (keys: string[]) => void;
  onOpenFile: (task: Task, file: TaskFile) => void;
  onQuoteFile: (task: Task, file: TaskFile) => void;
  onLocateDelivery?: (sessionId: string, version: string) => void;
  onBack: () => void;
}) {
  const [matterFilter, setMatterFilter] = useState('');
  const sourceSignature = JSON.stringify(sources.map((source) => source.record.id));
  useEffect(() => {
    if (matterFilter && !sources.some((source) => source.record.id === matterFilter)) setMatterFilter('');
  }, [matterFilter, sourceSignature]);
  const selectedMatter =
    matterFilter && sources.some((source) => source.record.id === matterFilter) ? matterFilter : '';
  const visibleSources = selectedMatter
    ? sources.filter((source) => source.record.id === selectedMatter)
    : sources;
  const matterOptions = sources.map((source) => ({
    id: source.record.id,
    label: source.label.trim() || source.record.title,
  }));
  return (
    <section role="region" aria-label="资料库" className="pim-materials pim-library">
      <div className="pim-library-head">
        <button className="pi-button pim-library-back" aria-label="返回我的事项" onClick={onBack}>
          <Icon name="back" size={16} /> 返回我的事项
        </button>
        <h2 className="pim-library-title">资料库</h2>
      </div>
      <MaterialBrowser
        mode="library"
        sources={visibleSources}
        scopeKey={`library:${selectedMatter || 'all'}`}
        owner={owner}
        prefs={prefs}
        stars={stars}
        onToggleStar={onToggleStar}
        onOpenFile={onOpenFile}
        onQuoteFile={onQuoteFile}
        onLocateDelivery={onLocateDelivery}
        initialView="time"
        matterFilter={selectedMatter}
        onMatterFilterChange={setMatterFilter}
        matterOptions={matterOptions}
      />
    </section>
  );
}
