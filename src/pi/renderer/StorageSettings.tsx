import { useEffect, useRef, useState } from 'react';
import { canArchiveStorageSession, type Session } from '../shared';
import type { StorageCategory, StorageReport } from '../storage';
import { Icon } from '../../renderer/Icons';
import { CaptureSettings } from './CaptureSettings';
import './storage-settings.css';

const categories: { id: StorageCategory; name: string; hint: string; effect: string; color: string }[] = [
  { id: 'conversations', name: '对话记录', hint: '历史消息、分支和会话资料', color: 'var(--pi-brand)',
    effect: '归档只整理列表，保留对话和附件。导出助理副本也会保留本机记录。' },
  { id: 'cache', name: '附件与图片缓存', hint: '附件暂存、历史截图与粘贴内容', color: '#b19bc9',
    effect: '暂存中可能有待发送内容。截图与粘贴缓存可单独管理，清理后无法找回未另存的副本。' },
  { id: 'files', name: '我的文件', hint: '临时工作区和事项资料副本', color: '#57a899',
    effect: '这里可能保存着唯一的成果副本。请先打开文件夹核对并另存，清理预览缓存不会移除这些文件。' },
  { id: 'browser', name: '浏览器与预览缓存', hint: '浏览偏好及应用网页数据', color: '#d3a25a',
    effect: '只清理应用的网页资源缓存。下次预览可能需要重新联网加载，登录信息、项目文件和历史消息保留。' },
  { id: 'other', name: '其他', hint: '应用设置、索引和数据库', color: '#a0a5ae',
    effect: '用于保存设置、会话状态和恢复进度。手动删除可能导致数据丢失，清理预览缓存会保留这些数据。' },
];
const day = 86_400_000;

function size(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const unit = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
  return `${(bytes / 1024 ** unit).toFixed(1)} ${units[unit]}`;
}

function date(at: number) {
  return new Date(at).toLocaleString('zh-CN', { dateStyle: 'medium', timeStyle: 'short', hour12: false });
}

type ConversationType = 'normal' | 'archived' | 'assistant' | 'task';
const conversationTypes = {
  normal: '普通对话',
  archived: '已归档',
  assistant: '助理',
  task: '协作与任务',
} satisfies Record<ConversationType, string>;

function conversationType(s: Session): ConversationType {
  if (s.archived) return 'archived';
  if (s.kind === 'assistant') return 'assistant';
  if (s.kind === 'task' || s.taskId || s.managed || s.isChild || s.parentId || s.agent) return 'task';
  return 'normal';
}

export function StorageSettings({
  sessions,
  onOpenSession,
  archiveSession,
  getStorage,
  openStorageFolder,
  onExport,
}: {
  sessions: Session[];
  onOpenSession: (id: string) => void;
  archiveSession: (id: string) => Promise<unknown>;
  getStorage: () => Promise<StorageReport>;
  openStorageFolder: () => Promise<unknown>;
  onExport?: () => void;
}) {
  const [report, setReport] = useState<StorageReport>();
  const [loading, setLoading] = useState(true);
  const [revision, setRevision] = useState(0);
  const [scanError, setScanError] = useState('');
  const [notice, setNotice] = useState('');
  const [expanded, setExpanded] = useState<StorageCategory>();
  const [confirmBytes, setConfirmBytes] = useState<number>();
  const [cleaning, setCleaning] = useState(false);
  const detail = useRef<HTMLDivElement>(null);
  const sorted = report
    ? [...categories].sort((a, b) => report.categories[b.id] - report.categories[a.id]) : categories;
  const previewBytes = report?.previewBytes;
  function toggle(id: StorageCategory) {
    setExpanded(previous => previous === id ? undefined : id);
    setConfirmBytes(undefined);
  }
  function rescan() {
    setConfirmBytes(undefined);
    setRevision(value => value + 1);
  }
  useEffect(() => {
    if (expanded) detail.current?.scrollIntoView({ block:'nearest' });
  }, [expanded]);
  async function clean() {
    if (cleaning || !confirmBytes || confirmBytes !== previewBytes || loading || scanError) return;
    setCleaning(true);
    setNotice('');
    try {
      await window.friendPi.clearPreviewCache(confirmBytes);
      setNotice('已清理网页预览缓存。正在使用的资源可能会重新缓存。');
    } catch (error) {
      setNotice(error instanceof Error ? error.message.replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/, '') : '清理失败，请重新统计。');
    } finally {
      setCleaning(false);
      rescan();
    }
  }
  const [scope, setScope] = useState<ConversationType | 'all'>('all');
  const [days, setDays] = useState(0);
  const [archiving, setArchiving] = useState<string>();
  const read = useRef(getStorage);
  read.current = getStorage;
  useEffect(() => {
    let canceled = false;
    setLoading(true);
    setScanError('');
    void read
      .current()
      .then((result) => {
        if (!canceled) setReport(result);
      })
      .catch(() => {
        if (!canceled) setScanError('无法读取应用存储，请重新统计。');
      })
      .finally(() => {
        if (!canceled) setLoading(false);
      });
    return () => {
      canceled = true;
    };
  }, [revision]);

  const rows = sessions
    .filter((s) => {
      if (scope !== 'all' && conversationType(s) !== scope) return false;
      return (
        !days ||
        (s.updated <= Date.now() - day * days && !['starting', 'running', 'waiting'].includes(s.status))
      );
    })
    .sort((a, b) => (report?.sessionBytes[b.id] ?? 0) - (report?.sessionBytes[a.id] ?? 0) || b.updated - a.updated);

  async function archive(s: Session) {
    if (archiving || !canArchiveStorageSession(s)) return;
    setArchiving(s.id);
    setNotice('');
    try {
      await archiveSession(s.id);
      setNotice(`已归档「${s.title}」，可在设置的归档会话中恢复。`);
    } catch (value) {
      setNotice(value instanceof Error ? value.message : '归档失败，请核对会话状态。');
    } finally {
      setArchiving(undefined);
    }
  }

  async function openFolder() {
    try {
      await openStorageFolder();
    } catch {
      setNotice('无法打开应用数据文件夹。');
    }
  }

  function storedSize(s: Session) {
    if (!report || s.created > report.calculatedAt) return '待统计';
    return size(report.sessionBytes[s.id] ?? 0);
  }

  return (
    <div className="pi-storage-settings">
      <section className="pi-storage-overview pref-block" data-pref-anchor="存储占用" aria-label="存储占用">
        <div className="pi-storage-summary">
          <div className="pi-storage-summary-value" aria-label="存储总占用">
            <span>本机占用 · 不含外部项目原文件</span>
            <strong title={report ? `${report.totalBytes} B` : undefined}>
              {report ? size(report.totalBytes) : '—'}
            </strong>
          </div>
          <button className="pi-button" disabled={loading || cleaning} onClick={rescan}>
            {loading ? '统计中…' : '重新统计'}
          </button>
        </div>
        <div className="pi-storage-bar" aria-label="存储占用比例">
          {report &&
            report.totalBytes > 0 &&
            sorted.map((item) => (
              <button type="button" aria-label={item.name + ' ' + size(report.categories[item.id])}
                aria-expanded={expanded === item.id} onClick={() => toggle(item.id)}
                disabled={!report.categories[item.id] || cleaning}
                key={item.id}
                data-storage-category={item.id}
                title={`${item.name} ${size(report.categories[item.id])}`}
                style={{
                  background: item.color,
                  width: `${(100 * report.categories[item.id]) / report.totalBytes}%`,
                }}
              />
            ))}
        </div>
        {report && <div className="pi-storage-legend">
          {sorted.filter(item => report.categories[item.id]).map(item => (
            <button type="button" key={item.id} disabled={cleaning}
              aria-pressed={expanded === item.id} onClick={() => toggle(item.id)}>
              <span className="pi-storage-dot" style={{ background: item.color }} />
              {item.name} {size(report.categories[item.id])}
            </button>
          ))}
        </div>}
        <div className="pi-storage-caption">
          <span>
            {report
              ? `计算时间 ${date(report.calculatedAt)}`
              : scanError
                ? '统计尚未完成'
                : '正在读取本地数据目录'}
          </span>
          <button className="pi-storage-text-button" onClick={() => void openFolder()}>
            <Icon name="folder" size={15} /> 打开文件夹
          </button>
        </div>
        <details className="pi-storage-note"><summary>统计范围与清理说明</summary>
          按应用数据目录内普通文件的逻辑字节统计（同一文件的硬链接分别计数），不包含外部项目目录、符号链接及目录自身开销。
          正在写入的文件可能变化。可重建的网页预览缓存按浏览环境单独估算，清理后以重新统计为准。
        </details>
        {scanError && (
          <p className="pi-storage-warning" role="alert">
            {scanError}
          </p>
        )}
        {report && (report.skippedLinks > 0 || report.skippedSpecial > 0 || report.errorCount > 0) && (
          <div className="pi-storage-warning">
            <p>
              已跳过 {report.skippedLinks} 个链接、{report.skippedSpecial} 个特殊文件或挂载目录；
              {report.errorCount} 项读取失败。
            </p>
            {report.errorCount > 0 && (
              <details>
                <summary>查看读取失败项（最多 5 项）</summary>
                <ul>
                  {report.errors.map((error, index) => (
                    <li key={index}>{error}</li>
                  ))}
                </ul>
              </details>
            )}
          </div>
        )}
      </section>
      <section className="pref-block" aria-label="存储详情" data-pref-anchor="存储详情">
        <h2>分类明细</h2>
        <div className="pref-block-rows pi-storage-details">
          {sorted.map(item => {
            const visible = expanded === item.id;
            const action = item.id === 'conversations' ? (visible ? '收起对话' : '查看对话')
              : (visible ? '收起' : '查看明细');
            return <div key={item.id} className="pi-storage-category">
              <button type="button" className="pi-storage-row" data-storage-category={item.id}
                aria-label={item.id === 'conversations' ? action : item.name + ' · ' + action}
                aria-expanded={visible} disabled={cleaning} onClick={() => toggle(item.id)}>
                <span aria-hidden="true" className="pi-storage-dot" style={{ background: item.color }} />
                <span className="pi-storage-row-name">
                  <strong>{item.name}</strong>
                  <small>{item.hint}</small>
                </span>
                <span className="pi-storage-size" title={report ? `${report.categories[item.id]} B` : undefined}>
                  {report ? size(report.categories[item.id]) : '—'}
                </span>
                <span className="pi-storage-action">{action}</span>
              </button>
              {visible && <div className="pi-storage-breakdown" ref={detail}>
                {report?.details[item.id].map(part =>
                  <div className="pi-storage-part" key={part.name}><span>{part.name} · {part.count} 个文件</span>
                    <span title={part.bytes + ' B'}>{size(part.bytes)}</span></div>)}
                {report && !report.details[item.id].length && <small>未统计到此类文件。</small>}
                <p>{item.effect}</p>
                {item.id === 'conversations' && onExport &&
                  <button type="button" className="pi-storage-text-button" onClick={onExport}>导出与迁移</button>}
                {item.id === 'files' &&
                  <button type="button" className="pi-storage-text-button" onClick={() => void openFolder()}>打开文件夹</button>}
                {item.id === 'cache' && <CaptureSettings onClean={rescan} />}
                {item.id === 'browser' && (
                  confirmBytes ? <div className="pi-storage-clean" role="group" aria-label="清理预览缓存">
                    <strong>清理约 {size(confirmBytes)} 网页预览缓存？</strong>
                    <button type="button" className="pi-button" disabled={cleaning}
                      onClick={() => setConfirmBytes(undefined)}>取消</button>
                    <button type="button" className="pi-button" disabled={cleaning}
                      onClick={() => void clean()}>{cleaning ? '清理中…' : '确认清理'}</button>
                  </div> : <div className="pi-storage-clean">
                    <span>{previewBytes === undefined ? '预览缓存容量暂不可用' : '可清理的网页预览缓存约 ' + size(previewBytes)}</span>
                    <button type="button" className="pi-button" disabled={loading || !!scanError || !previewBytes}
                      onClick={() => setConfirmBytes(previewBytes)}>清理预览缓存…</button>
                  </div>
                )}
              </div>}
            </div>;
          })}
        </div>
      </section>
      {notice && (
        <p className="pi-storage-notice" role="status">
          {notice}
        </p>
      )}
      {expanded === 'conversations' && (
        <section
          className="pref-block pi-storage-conversations"
          aria-label="对话记录"
          data-pref-anchor="查看对话"
        >
          <h2>对话记录</h2>
          <div className="pref-block-rows">
            <div className="pi-storage-filter">
              <select
                value={scope}
                onChange={(e) => setScope(e.target.value as typeof scope)}
                aria-label="筛选对话类型"
              >
                <option value="all">全部对话</option>
                {Object.entries(conversationTypes).map(([key, title]) => (
                  <option value={key} key={key}>
                    {title}
                  </option>
                ))}
              </select>
              <select
                value={days}
                onChange={(e) => setDays(Number(e.target.value))}
                aria-label="筛选未活动时间"
              >
                <option value="0">全部时间</option>
                {[30, 90, 180].map((value) => (
                  <option value={value} key={value}>
                    {value} 天未活动
                  </option>
                ))}
              </select>
              <small>{rows.length} 个对话</small>
            </div>
            <p className="pi-storage-conversation-hint">
              归档空闲的独立普通会话可整理列表，文件与对话历史仍保留。
            </p>
            {rows.length === 0 && <p className="pi-storage-empty">没有符合条件的对话</p>}
            {rows.map((s) => (
              <div key={s.id} className="pi-storage-conversation-row" data-session-id={s.id}>
                <button
                  className="pi-storage-conversation-name"
                  title={s.title}
                  aria-label={`打开会话 ${s.title}`}
                  onClick={() => onOpenSession(s.id)}
                >
                  <strong>{s.title}</strong>
                  <small>
                    {conversationTypes[conversationType(s)]} · {date(s.updated)}
                  </small>
                </button>
                <span
                  className="pi-storage-size"
                  title={report ? `${report.sessionBytes[s.id] ?? 0} B` : undefined}
                >
                  {storedSize(s)}
                </span>
                {canArchiveStorageSession(s) && (
                  <button
                    className="pi-button"
                    disabled={!!archiving}
                    aria-label={`归档 ${s.title}`}
                    onClick={() => void archive(s)}
                  >
                    {archiving === s.id ? '归档中…' : '归档'}
                  </button>
                )}
              </div>
            ))}
          </div>
        </section>
      )}
    </div>
  );
}
