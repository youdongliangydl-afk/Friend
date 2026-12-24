import { useEffect, useRef, useState, type ReactNode } from 'react';
import { canArchiveStorageSession, type Session } from '../shared';
import type { StorageCategory, StorageReport } from '../storage';
import { Icon } from '../../renderer/Icons';
import './storage-settings.css';

const categories: { id: StorageCategory; name: string; hint: string; color: string }[] = [
  { id: 'conversations', name: '对话记录', hint: '本地 Pi 对话、分支和会话数据', color: '#6695bc' },
  { id: 'cache', name: '缓存与备份', hint: '应用内附件暂存、截图缓存', color: '#bba4d5' },
  { id: 'files', name: '我的文件', hint: '临时工作区和事项资料副本', color: '#57a899' },
  { id: 'browser', name: '浏览器数据', hint: '浏览器历史、偏好及 Chromium 本地数据', color: '#e0ad67' },
  { id: 'other', name: '其他', hint: '应用设置、索引、数据库等运行所需数据', color: '#a0a5ae' },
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
  children,
}: {
  sessions: Session[];
  onOpenSession: (id: string) => void;
  archiveSession: (id: string) => Promise<unknown>;
  getStorage: () => Promise<StorageReport>;
  openStorageFolder: () => Promise<unknown>;
  children?: ReactNode;
}) {
  const [report, setReport] = useState<StorageReport>();
  const [loading, setLoading] = useState(true);
  const [revision, setRevision] = useState(0);
  const [scanError, setScanError] = useState('');
  const [notice, setNotice] = useState('');
  const [showConversations, show] = useState(false);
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
    .sort((a, b) => b.updated - a.updated);

  async function archive(s: Session) {
    if (archiving || !canArchiveStorageSession(s)) return;
    setArchiving(s.id);
    setNotice('');
    try {
      await archiveSession(s.id);
      setNotice(`已归档「${s.title}」，可在已归档任务中恢复。`);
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
            <span>总占用</span>
            <strong title={report ? `${report.totalBytes} B` : undefined}>
              {report ? size(report.totalBytes) : '—'}
            </strong>
          </div>
          <button className="pi-button" disabled={loading} onClick={() => setRevision((v) => v + 1)}>
            {loading ? '统计中…' : '重新统计'}
          </button>
        </div>
        <div className="pi-storage-bar" aria-label="存储占用比例">
          {report &&
            report.totalBytes > 0 &&
            categories.map((item) => (
              <span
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
        <p className="pi-storage-note">
          按应用数据目录内普通文件的逻辑字节统计（同一文件的硬链接分别计数），不包含外部项目目录、符号链接及目录自身开销。
          正在写入的文件可能变化。
        </p>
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
        <h2>存储详情</h2>
        <div className="pref-block-rows pi-storage-details">
          {categories.map((item) => (
            <div key={item.id} className="pi-storage-row" data-storage-category={item.id}>
              <span aria-hidden="true" className="pi-storage-dot" style={{ background: item.color }} />
              <div className="pi-storage-row-name">
                <strong>{item.name}</strong>
                <small>{item.hint}</small>
              </div>
              <span
                className="pi-storage-size"
                title={report ? `${report.categories[item.id]} B` : undefined}
              >
                {report ? size(report.categories[item.id]) : '—'}
              </span>
              {item.id === 'conversations' && (
                <button
                  className="pi-button"
                  aria-expanded={showConversations}
                  onClick={() => show((value) => !value)}
                >
                  {showConversations ? '收起对话' : '查看对话'}
                </button>
              )}
            </div>
          ))}
        </div>
      </section>
      {notice && (
        <p className="pi-storage-notice" role="status">
          {notice}
        </p>
      )}
      {showConversations && (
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
      {children}
    </div>
  );
}
