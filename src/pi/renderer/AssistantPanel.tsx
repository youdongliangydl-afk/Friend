import { Secretary } from './Secretary';
import { DoroBriefResult } from './DoroBrief';
import { DoroToday } from './DoroToday';
import { doroDay } from '../doro-day';
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import { Icon, type IconName } from '../../renderer/Icons';
import { desktopPrefs, type DesktopPreferences } from '../preferences';
import { toolName } from '../tool-labels';
import type { Action, MatterRecord, Pending, Session, Snapshot, Task } from '../shared';
import { nameOf, type Act } from './Conversation';
import { PersonalDeliveryTaskLinks, ReportSources } from './PersonalDeliveryReceipt';
import { FilePreview } from './FilePreview';
import { DeliveryPreviewButton } from './DeliveryReader';
import { AssistantSettings } from './AssistantSettings';
import {
  fileKey,
  fileVersionLabel,
  groupTasksByMatter,
  activityStatuses,
  type assistantFeed,
  taskPriority,
  taskRecovery,
  taskSummary,
  recoveryOperationAllowed,
  type ActivityFilter,
  matterMatchesSearch,
  matterLabel,
  matterRecord,
  resolveTaskFile,
  taskDeliveries,
  taskFileVersions,
  taskRunLabel,
  textMetrics,
  type TaskFile,
  type TaskFileRef,
  type TaskRun,
  type ReceiptCard,
} from './assistant-desk';
import { RecoveryOperationButton } from './AssistantRecoveryActions';
import { BunnyLibrary, MatterMaterials } from './MatterMaterials';
import { clearMaterialStars, loadMaterialStars, saveMaterialStars } from './matter-materials';
import './assistant-panel.css';
import './matter-tiles.css';
import { BunnyMenu, DeliveryMenu } from './BunnyMenu';
import { matterLiveProgress, matterTaskState } from './matter-task-status';
import './bunny-cards.css';
import { deliveryFileOpenable, isArchivedDeliveryVersion } from '../delivery-document';

const statuses: Record<Task['status'], string> = {
  running: '执行中',
  waiting: '待你处理',
  review: '待核验',
  done: '已完成',
  failed: '失败',
  paused: '已暂停',
  stopped: '已停止',
  missed: '错过执行',
  scheduled: '等待计划执行',
  cancelled: '已取消',
};
const runStatus: Record<string, string> = {
  ...statuses,
  interrupted: '已中断',
  idle: '已结束',
  starting: '正在启动',
  completed: '已完成',
  revised: '已转入修订',
  succeeded: '已完成',
  success: '已完成',
};
const terminal = new Set<Task['status']>(['cancelled']);
const executing = new Set<Task['status']>(['running', 'waiting']);
const taskDate = (at: number) =>
  new Date(at).toLocaleString('zh-CN', {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
function shortTaskDate(at: number) {
  const date = new Date(at),
    now = new Date();
  const relativeDays = [
    [-1, '昨天'],
    [0, '今天'],
    [1, '明天'],
  ] as const;
  const relative = relativeDays.find(([days]) => {
    const day = new Date(now.getFullYear(), now.getMonth(), now.getDate() + days);
    return date.toDateString() === day.toDateString();
  });
  const day =
    relative?.[1] ||
    `${date.getFullYear() === now.getFullYear() ? '' : date.getFullYear() + '/'}${date.getMonth() + 1}/${date.getDate()}`;
  const time = date.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });
  return `${day} ${time}`;
}
function TaskDate({ at }: { at: number }) {
  return (
    <time dateTime={new Date(at).toISOString()} title={taskDate(at)}>
      {shortTaskDate(at)}
    </time>
  );
}
const errorText = (error: unknown) =>
  (error instanceof Error ? error.message : String(error)).replace(
    /^Error invoking remote method '[^']+': Error: /,
    '',
  );
function TaskStatus({ task, label }: { task: Task; label?: string }) {
  return (
    <span className={'pia-status pia-status-' + task.status}>
      <span className="pia-status-dot" />
      {label || statuses[task.status]}
    </span>
  );
}
function LatestStatus({ task, showSchedule = false }: { task: Task; showSchedule?: boolean }) {
  const records = task.runs.slice().sort((a, b) => b.at - a.at);
  const runs = records.filter((run) => run.status !== 'missed');
  const last = runs[0];
  const result = records.find((run) => !['starting', 'running', 'waiting', 'review'].includes(run.status));
  return (
    <div className="pia-facts">
      {last && (
        <div className="pia-fact-line">
          <span>
            执行 {runs.filter((r) => !r.revisionOf).length} 次
            {runs.some((r) => r.revisionOf) &&
              ' · 核验修订 ' + runs.filter((r) => r.revisionOf).length + ' 次'}
          </span>
          <TaskDate at={last.at} />
        </div>
      )}
      {result && (
        <div className="pia-fact-line">
          <span>最近结果</span>
          <strong>{runStatus[result.status] || result.status}</strong>
        </div>
      )}
      {task.reviewInterrupted ? (
        <p>交付已保留，助理核验中断。可在任务管理中恢复。</p>
      ) : (
        task.summary && (
          <p title={task.status === 'done' ? '任务汇报，文件字数见版本预览' : undefined}>
            {taskSummary(task)}
          </p>
        )
      )}
      {task.createdTools?.map((item) => (
        <div key={item.id} className="pia-fact-line">
          <span>已验收</span>
          <span>
            {item.name} v{item.version} · {item.testCount} 项测试
          </span>
        </div>
      ))}
      {task.schedule && (
        <div className="pia-fact-line pia-next-plan" title={task.schedule}>
          <span>下次计划</span>
          {task.status === 'cancelled' ? (
            <strong>已取消</strong>
          ) : task.paused ? (
            <strong>已暂停</strong>
          ) : task.next ? (
            <TaskDate at={task.next} />
          ) : (
            <strong>暂无计划</strong>
          )}
        </div>
      )}
      {showSchedule && task.schedule && (
        <div className="pia-fact-line">
          <span>日程</span>
          <strong>{task.schedule}</strong>
        </div>
      )}
    </div>
  );
}

interface PanelProps {
  onDraft: (text: string) => void;
  snapshot: Snapshot;
  feed: ReturnType<typeof assistantFeed>;
  inspectActivity?: boolean;
  renderThread: (task: Task) => ReactNode;
  onThreadChange: (id?: string) => void;
  inspectThreadId?: string;
  act: Act;
  onClose: () => void;
  onNewMatter: () => void;
  onManageModels: (target?: 'Skill' | 'mcp') => void;
  onSelectSession: (id: string) => void;
  onQuoteTask: (task: Task, file?: TaskFile) => void;
  onQuoteMatter?: (matterId: string, tasks: Task[]) => void;
  onLocateFile?: (task: Task, file: TaskFile) => void;
  onLocateReport?: (task: Task) => void;
  canLocateReport?: (task: Task) => boolean;
  onLocateDelivery?: (sessionId: string, version: string) => void;
  inspectTaskId?: string;
  inspectFile?: TaskFileRef;
  inspectVersion?: number;
  locateMatter?: { id: string; version: number };
  projects: string[];
  onEditMatter: (record: MatterRecord) => void;
}

const sourceViews = new Map<string, ReturnType<typeof window.friendPi.view>>();
function sourceView(sessionId: string) {
  const pending = sourceViews.get(sessionId);
  if (pending) return pending;
  const request = window.friendPi.view(sessionId).finally(() => sourceViews.delete(sessionId));
  sourceViews.set(sessionId, request);
  return request;
}

async function deliverySnapshotText(file: TaskFile) {
  if (!file.version || file.snapshotAvailable === false) throw new Error('此版本没有可预览的文件快照。');
  const view = await sourceView(file.sessionId);
  const message = view.messages.find(
    (m) =>
      m.id === file.version &&
      m.role === 'tool' &&
      m.file === file.path &&
      m.applied === true &&
      typeof m.after === 'string' &&
      !m.running &&
      !m.error,
  );
  if (!message) throw new Error('此版本没有可预览的文件内容。');
  return message.after!;
}

function useDeliveryText(file: TaskFile, mode: 'snapshot' | 'current' | 'skip') {
  const key = fileKey(file);
  const [result, setResult] = useState<{ key: string; mode: string; text: string; error?: string }>();
  useEffect(() => {
    if (mode === 'skip') return;
    let live = true;
    async function load() {
      try {
        let text: string;
        if (mode === 'snapshot') {
          text = await deliverySnapshotText(file);
        } else {
          const current = await window.friendPi.read(file.sessionId, file.path);
          text = current.text;
        }
        if (live) setResult({ key, mode, text });
      } catch (e) {
        if (live) setResult({ key, mode, text: '', error: errorText(e) });
      }
    }
    void load();
    return () => {
      live = false;
    };
  }, [key, file.sessionId, file.path, file.version, file.snapshotAvailable, mode]);
  return result?.key === key && result.mode === mode ? result : undefined;
}

function FileContent({
  file,
  versions,
  prefs,
  onLocate,
  onQuote,
  previewMemory,
}: {
  file: TaskFile;
  versions: TaskFile[];
  prefs: DesktopPreferences;
  onLocate?: (file: TaskFile) => void;
  onQuote?: (file: TaskFile) => void;
  previewMemory: { source?: boolean };
}) {
  const historicalWithoutSnapshot = !file.version && (!versions[0] || fileKey(file) !== fileKey(versions[0]));
  const unavailableSnapshot = !!file.version && file.snapshotAvailable === false;
  const archived = isArchivedDeliveryVersion(file.version);
  const mode =
    historicalWithoutSnapshot || unavailableSnapshot || archived ? 'skip' : file.version ? 'snapshot' : 'current';
  const result = useDeliveryText(file, mode);
  const [actionError, setActionError] = useState('');
  // Only the applied response for this particular version can establish a delivery's metrics.
  const metrics = result && !result.error && mode === 'snapshot' ? textMetrics(result.text) : undefined;
  // A saved snapshot that actually loaded; each compared column acts on its own version.
  const savedSnapshot = mode === 'snapshot' && !!file.version && !!result && !result.error;
  async function revealDisk() {
    if (!file.version) return;
    setActionError('');
    try {
      await window.friendPi.revealDelivery(file.sessionId, file.version);
    } catch {
      setActionError('无法定位当前磁盘文件，请检查原工作目录。');
    }
  }
  async function openWithDefault() {
    if (!file.version) return;
    setActionError('');
    try {
      await window.friendPi.openDelivery(file.sessionId, file.version);
    } catch {
      setActionError(archived ? '无法打开此交付归档。' : '当前文件已变更或无法打开。仍可复制或引用此版本。');
    }
  }
  return (
    <article className="pia-version-content">
      <div className="pia-preview-version">
        <Icon name="history" size={14} />
        <strong>{fileVersionLabel(file, versions)}</strong>
        <TaskDate at={file.at} />
        {metrics && (
          <small title="文件快照统计，包含空格与标点，不计末尾换行">
            {metrics.characters} 个字符 · {metrics.lines} 行
          </small>
        )}
        {onLocate && file.version && (
          <button className="pia-link pia-locate-file" onClick={() => onLocate(file)}>
            <Icon name="chat" size={13} /> 定位到汇报
          </button>
        )}
      </div>
      {archived ? (
        <>
          {deliveryFileOpenable(file) && (
            <button className="pi-button" onClick={() => void openWithDefault()}>
              打开此版本
            </button>
          )}
          {onQuote && (
            <button className="pi-button" onClick={() => onQuote(file)}>
              引用此版本
            </button>
          )}
          {actionError && <p className="pia-error" role="alert">{actionError}</p>}
        </>
      ) : historicalWithoutSnapshot || unavailableSnapshot ? (
        <p className="pia-error" role="alert">
          {unavailableSnapshot ? '此版本没有可预览的文件快照。' : '此历史记录没有保存文件快照。'}
        </p>
      ) : !result ? (
        <p className="pia-empty">正在读取文件版本…</p>
      ) : result.error ? (
        <p className="pia-error" role="alert">
          {result.error}
        </p>
      ) : (
        <>
          <FilePreview
            sessionId={file.sessionId}
            path={file.path}
            text={result.text}
            prefs={prefs}
            memory={previewMemory}
            className="pia-file-text"
            reveal={savedSnapshot ? () => void revealDisk() : undefined}
            treeButton={
              savedSnapshot ? (
                <>
                  {onQuote && (
                    <button
                      className="pia-version-action"
                      aria-label="引用此版本"
                      title="引用此版本（填入输入框，保留草稿）"
                      onClick={() => onQuote(file)}
                    >
                      <Icon name="reply" size={15} /> 引用此版本
                    </button>
                  )}
                  <button
                    className="pia-version-action"
                    aria-label="用默认应用打开此版本"
                    title="用默认应用打开此版本（磁盘文件须与快照一致）"
                    onClick={() => void openWithDefault()}
                  >
                    <Icon name="forward" size={15} /> 打开此版本
                  </button>
                </>
              ) : undefined
            }
          />
          {actionError && (
            <p className="pia-error pia-version-action-error" role="alert">
              {actionError}
            </p>
          )}
        </>
      )}
    </article>
  );
}
function Ownership({ task, act }: { task: Task; act: Act }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function change() {
    setBusy(true);
    setError('');
    try {
      await act({ type: 'task', taskId: task.id, op: task.takeover ? 'return' : 'takeover' });
    } catch (error) {
      setError(errorText(error));
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="pia-ownership">
      <span>
        <Icon name="hand" size={14} />
        {task.status === 'cancelled' ? '已取消托管' : task.takeover ? '你已接管' : '助理托管'}
      </span>
      {task.status !== 'cancelled' && (
        <button className="pi-button" disabled={busy} onClick={() => void change()}>
          {task.takeover ? '交还助理' : '我来接管'}
        </button>
      )}
      {error && (
        <p className="pia-error" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}
function DeliveryPreview({
  task,
  file,
  act,
  prefs,
  onBack,
  onSelectFile,
  onSelectSession,
  onQuoteTask,
  onLocateFile,
  compareKey,
  onCompare,
  memoryForFile,
}: {
  task: Task;
  file: TaskFile;
  act: Act;
  prefs: DesktopPreferences;
  onBack: () => void;
  onSelectFile: (file: TaskFile) => void;
  onSelectSession: (id: string) => void;
  onQuoteTask: (task: Task, file?: TaskFile) => void;
  onLocateFile?: (task: Task, file: TaskFile) => void;
  compareKey?: string;
  onCompare: (key?: string) => void;
  memoryForFile: (file: TaskFile) => { source?: boolean };
}) {
  const versions = taskFileVersions(task, file.path);
  const latest = versions[0];
  const older = !!latest && fileKey(latest) !== fileKey(file);
  const alternate = older ? latest : versions[1];
  const compared = compareKey && versions.find((version) => fileKey(version) === compareKey);
  const comparison = compared ? [file, compared].sort((a, b) => a.at - b.at) : [file];
  const canCompare =
    !!file.version &&
    file.snapshotAvailable !== false &&
    !!alternate?.version &&
    alternate.snapshotAvailable !== false;
  return (
    <section className="pia-preview" aria-label="资料版本预览">
      <div className="pia-preview-nav">
        <button className="pia-link" onClick={onBack}>
          <Icon name="back" size={15} /> 返回资料
        </button>
        <div aria-live="polite">
          {older && (
            <button className="pia-link pia-new-version" onClick={() => onSelectFile(latest)}>
              有新版本，查看第 {versions.length} 版 <Icon name="forward" size={14} />
            </button>
          )}
        </div>
      </div>
      <div className="pia-preview-document">
        <h3 title={file.path}>{nameOf(file.path)}</h3>
        <small className="pia-path">
          {task.title}
          {file.path.includes('/') && ' · ' + file.path}
        </small>
        {versions.length > 1 && (
          <div className="pia-version-switch" aria-label="交付版本">
            {versions.map((version, i) => (
              <button
                key={fileKey(version)}
                title={fileVersionLabel(version, versions)}
                className="pi-button"
                aria-pressed={!compared && fileKey(file) === fileKey(version)}
                onClick={() => onSelectFile(version)}
              >
                v{versions.length - i}
              </button>
            ))}
            {(compared || canCompare) && (
              <button
                className="pi-button"
                aria-pressed={!!compared}
                onClick={() => onCompare(compared || !alternate ? undefined : fileKey(alternate))}
              >
                {compared ? '关闭对照' : '版本对照'}
              </button>
            )}
          </div>
        )}
        <div className={compared ? 'pia-version-compare' : ''}>
          {comparison.map((version) => (
            <FileContent
              key={fileKey(version)}
              file={version}
              versions={versions}
              prefs={prefs}
              previewMemory={memoryForFile(version)}
              onLocate={onLocateFile ? (selected) => onLocateFile(task, selected) : undefined}
              onQuote={(selected) => onQuoteTask(task, selected)}
            />
          ))}
        </div>
      </div>
      <div className="pia-task-shortcuts">
        <button className="pia-link" onClick={() => onSelectSession(file.sessionId)}>
          <Icon name="chat" size={15} /> 查看原会话
        </button>
        <button className="pia-link" onClick={() => onQuoteTask(task)}>
          <Icon name="compose" size={15} /> 引用任务
        </button>
      </div>
      <Ownership task={task} act={act} />
    </section>
  );
}
function Delivery({
  task,
  versions,
  onSelectFile,
  onQuote,
}: {
  task: Task;
  versions: TaskFile[];
  onSelectFile: (file: TaskFile) => void;
  onQuote: (file: TaskFile) => void;
}) {
  const [latest] = versions;
  const result = useDeliveryText(
    latest,
    latest.version && !isArchivedDeliveryVersion(latest.version) && latest.snapshotAvailable !== false
      ? 'snapshot' : 'skip',
  );
  const title = taskDeliveries(task).length === 1 ? task.title : nameOf(latest.path);
  const versionIndex = versions.findIndex((file) => fileKey(file) === fileKey(latest));
  const metrics =
    latest.version && latest.snapshotAvailable !== false && result && !result.error
      ? textMetrics(result.text)
      : undefined;
  return (
    <article className="pia-material">
      <button
        className="pia-material-main"
        onClick={() => onSelectFile(latest)}
        title={latest.path}
        aria-label={'预览资料 ' + title + ' ' + nameOf(latest.path)}
        data-file-session-id={latest.sessionId}
        data-file-path={latest.path}
        data-file-version={latest.version}
      >
        <span className="pia-material-thumb" aria-hidden="true">
          <Icon name="file" size={19} />
        </span>
        <span className="pia-material-label">
          <strong>{nameOf(latest.path)}</strong>
          <small>
            {fileExtension(latest.path)} ·{' '}
            {latest.version && versionIndex >= 0
              ? 'v' + (versions.length - versionIndex)
              : fileVersionLabel(latest, versions)}
            {latest.version && latest.snapshotAvailable === false && ' · 未存快照'}
            {metrics && ` · ${metrics.characters} 字符 · ${metrics.lines} 行`}
            {' · '}
            <TaskDate at={latest.at} />
          </small>
        </span>
      </button>
      <DeliveryMenu
        label={'更多文件操作：' + task.title + ' · ' + latest.path}
        file={latest}
        preview={() => onSelectFile(latest)}
        quote={() => onQuote(latest)}
      />
      {versions.length > 1 && (
        <details>
          <summary>查看全部 {versions.length} 个版本</summary>
          {versions.map((file) => (
            <button key={fileKey(file)} className="pia-file-version" onClick={() => onSelectFile(file)}>
              <Icon name="history" size={14} />
              <span>
                {fileVersionLabel(file, versions)} · {taskDate(file.at)}
              </span>
              <Icon name="forward" size={12} />
            </button>
          ))}
        </details>
      )}
    </article>
  );
}
function fileExtension(path: string) {
  const filename = nameOf(path);
  const dot = filename.lastIndexOf('.');
  return dot > 0 && dot < filename.length - 1 ? filename.slice(dot + 1).toUpperCase() : 'FILE';
}
function matterRelativeTime(at: number) {
  const minutes = Math.max(0, Math.floor((Date.now() - at) / 60000));
  if (minutes < 1) return '刚刚';
  if (minutes < 60) return `${minutes} 分钟前`;
  if (minutes < 1440) return `${Math.floor(minutes / 60)} 小时前`;
  return `${Math.floor(minutes / 1440)} 天前`;
}
// Cache only a bounded plain-text projection of the immutable latest delivery.
const matterTilePreviews = new Map<string, string[]>();
const matterTileRequests = new Map<string, Promise<string[]>>();
const matterTileTextTypes =
  /\.(md|markdown|txt|csv|tsv|json|yaml|yml|xml|html|css|log|rst|sql|py|js|jsx|ts|tsx|sh)$/i;

function matterTilePreview(file: TaskFile): Promise<string[]> | undefined {
  if (isArchivedDeliveryVersion(file.version)) return;
  const key = fileKey(file);
  const cached = matterTilePreviews.get(key);
  if (cached) return Promise.resolve(cached);
  const pending = matterTileRequests.get(key);
  if (pending) return pending;
  if (matterTileRequests.size >= 4) return;
  const request = deliverySnapshotText(file)
    .then((text) => {
      const lines = text
        .slice(0, 2048)
        .split(/\r?\n/)
        .filter((line) => line.trim())
        .slice(0, 12);
      const preview = lines.map((line) => line.slice(0, 120));
      matterTilePreviews.set(key, preview);
      if (matterTilePreviews.size > 32) matterTilePreviews.delete(matterTilePreviews.keys().next().value!);
      return preview;
    })
    .catch(() => [])
    .finally(() => matterTileRequests.delete(key));
  matterTileRequests.set(key, request);
  return request;
}

function useMatterTilePreview(file: TaskFile, enabled: boolean) {
  const ref = useRef<HTMLSpanElement>(null);
  const key = fileKey(file);
  const [result, setResult] = useState<{ key: string; lines: string[] }>();
  useEffect(() => {
    const element = ref.current;
    if (!enabled || !element) return;
    let live = true;
    let visible = false;
    let loading = false;
    let retry: number | undefined;
    function load() {
      if (retry !== undefined) {
        window.clearTimeout(retry);
        retry = undefined;
      }
      if (
        !live ||
        loading ||
        !visible ||
        document.hidden ||
        !element ||
        element.closest('[hidden]') ||
        element.clientWidth < 100 ||
        element.clientHeight < 80
      )
        return;
      const request = matterTilePreview(file);
      if (!request) {
        retry = window.setTimeout(load, 250);
        return;
      }
      loading = true;
      void request.then((lines) => {
        if (live) setResult({ key, lines });
      });
    }
    const visibility = new IntersectionObserver(([entry]) => {
      visible = entry.isIntersecting && entry.intersectionRatio > 0;
      if (visible) load();
      else if (retry !== undefined) window.clearTimeout(retry);
    });
    const resize = new ResizeObserver(load);
    visibility.observe(element);
    resize.observe(element);
    document.addEventListener('visibilitychange', load);
    return () => {
      live = false;
      document.removeEventListener('visibilitychange', load);
      visibility.disconnect();
      resize.disconnect();
      if (retry !== undefined) window.clearTimeout(retry);
    };
  }, [key, enabled, file.sessionId, file.path, file.version, file.snapshotAvailable]);
  return { ref, lines: result?.key === key && enabled ? result.lines : undefined };
}

function MatterDeliveryTile({
  label,
  versions,
  onSelectFile,
  onQuote,
  allowThumbnail,
}: {
  versions: TaskFile[];
  label: string;
  allowThumbnail: boolean;
  onSelectFile: (file: TaskFile) => void;
  onQuote: (file: TaskFile) => void;
}) {
  const latest = versions[0];
  const thumbnailEligible =
    allowThumbnail &&
    !!latest.version &&
    latest.snapshotAvailable !== false &&
    matterTileTextTypes.test(latest.path);
  const { ref: previewRef, lines } = useMatterTilePreview(latest, thumbnailEligible);
  const thumbnail = thumbnailEligible && (lines === undefined || lines.length > 0);
  const suffix = nameOf(latest.path).match(/\.[^./]+$/)?.[0] || '';
  const splitLabel = suffix && label.endsWith(suffix);
  const [error, setError] = useState('');
  const [menuOpen, setMenuOpen] = useState(false);
  const menu = useRef<HTMLDetailsElement>(null);
  const menuContent = useRef<HTMLDivElement>(null);
  function closeMenu(restoreFocus = false) {
    setMenuOpen(false);
    if (restoreFocus) menu.current?.querySelector('summary')?.focus({ preventScroll: true });
  }
  useLayoutEffect(() => {
    if (!menuOpen) return;
    const summary = menu.current?.querySelector('summary');
    const popover = menuContent.current;
    if (!summary || !popover) return;
    popover.showPopover();
    const anchor = summary.getBoundingClientRect();
    const bounds = popover.getBoundingClientRect();
    popover.style.left =
      Math.max(8, Math.min(anchor.right - bounds.width, window.innerWidth - bounds.width - 8)) + 'px';
    popover.style.top =
      (anchor.bottom + bounds.height + 4 <= window.innerHeight
        ? anchor.bottom + 4
        : Math.max(8, anchor.top - bounds.height - 4)) + 'px';
    popover.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus({ preventScroll: true });
    const close = (e: Event) => {
      if (e.target instanceof Node && !menu.current?.contains(e.target)) closeMenu();
    };
    const cancel = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      e.stopPropagation();
      closeMenu(true);
    };
    const layoutChanged = (e: Event) => {
      if (e.target instanceof Node && popover.contains(e.target)) return;
      closeMenu();
    };
    window.addEventListener('pointerdown', close, true);
    window.addEventListener('focusin', close);
    window.addEventListener('keydown', cancel, true);
    window.addEventListener('scroll', layoutChanged, true);
    window.addEventListener('resize', layoutChanged);
    return () => {
      if (popover.matches(':popover-open')) popover.hidePopover();
      window.removeEventListener('pointerdown', close, true);
      window.removeEventListener('focusin', close);
      window.removeEventListener('keydown', cancel, true);
      window.removeEventListener('scroll', layoutChanged, true);
      window.removeEventListener('resize', layoutChanged);
    };
  }, [menuOpen]);
  const extension = fileExtension(latest.path);
  return (
    <article className="pia-matter-tile" data-thumbnail={thumbnail}>
      <button
        className="pia-matter-tile-main pia-material-main"
        onClick={() => onSelectFile(latest)}
        title={label + ' · ' + latest.path}
        aria-label={'预览资料 ' + label}
        data-file-session-id={latest.sessionId}
        data-file-path={latest.path}
        data-file-version={latest.version}
      >
        <span ref={previewRef} className="pia-matter-tile-preview" aria-hidden="true">
          {lines?.length ? (
            <span className="pia-matter-tile-paper">
              {lines.map((line, index) => (
                <span key={index}>{line}</span>
              ))}
            </span>
          ) : null}
          <Icon name="file" size={19} />
        </span>
        <span className="pia-matter-tile-label">
          <strong title={label}>
            {splitLabel ? (
              <>
                <span>{label.slice(0, -suffix.length)}</span>
                <span>{suffix}</span>
              </>
            ) : (
              label
            )}
          </strong>
          <small title={taskDate(latest.at)}>
            {extension} · {latest.version ? `v${versions.length}` : '未存快照'}
            {latest.version && latest.snapshotAvailable === false && ' · 未存快照'} ·{' '}
            {matterRelativeTime(latest.at)}
          </small>
        </span>
      </button>
      <details className="pia-matter-tile-menu" ref={menu} open={menuOpen}>
        <summary
          aria-label={'文件操作：' + label}
          aria-expanded={menuOpen}
          onClick={(event) => {
            event.preventDefault();
            if (menuOpen) closeMenu(true);
            else {
              setError('');
              setMenuOpen(true);
            }
          }}
        >
          ⌄
        </summary>
        {menuOpen && (
          <div
            ref={menuContent}
            popover="manual"
            className="pia-matter-tile-popover"
            onKeyDown={(event) => {
              if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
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
            }}
          >
            <button
              onClick={() => {
                closeMenu(true);
                onSelectFile(latest);
              }}
            >
              <Icon name="eye" size={14} />
              预览
            </button>
            <button
              disabled={!latest.version || latest.snapshotAvailable === false}
              title="引用这次交付时保存的内容"
              onClick={() => {
                closeMenu(true);
                onQuote(latest);
              }}
            >
              <Icon name="reply" size={14} />
              引用到对话框
            </button>
            {deliveryFileOpenable(latest) && (
              <button
                onClick={async () => {
                  if (!latest.version) return;
                  try {
                    await window.friendPi.openDelivery(latest.sessionId, latest.version);
                    closeMenu(true);
                  } catch {
                    setError(
                      '无法使用默认应用打开，请检查文件是否已变化或系统是否有可用应用，仍可预览已保存的快照。',
                    );
                  }
                }}
              >
                <Icon name="forward" size={14} />
                使用默认应用打开
              </button>
            )}
            <button
              disabled={!latest.version}
              onClick={async () => {
                try {
                  if (latest.version) await window.friendPi.revealDelivery(latest.sessionId, latest.version);
                  closeMenu(true);
                } catch {
                  setError('无法定位文件，请检查原工作目录。');
                }
              }}
            >
              <Icon name="folder" size={14} />
              打开所在文件夹
            </button>
            {error && <small role="alert">{error}</small>}
            {versions.length > 1 && <hr />}
            {versions.length > 1 &&
              versions.map((file) => (
                <button
                  key={fileKey(file)}
                  onClick={() => {
                    closeMenu(true);
                    onSelectFile(file);
                  }}
                >
                  {fileVersionLabel(file, versions)}
                </button>
              ))}
          </div>
        )}
      </details>
    </article>
  );
}
function Materials({
  task,
  onSelectFile,
  onQuote,
}: {
  task: Task;
  onSelectFile: (file: TaskFile) => void;
  onQuote: (file: TaskFile) => void;
}) {
  const files = taskDeliveries(task);
  return (
    <section aria-label="资料">
      <div className="pia-section-title">
        交付文件 <span>{files.length} 份</span>
      </div>
      {files.length ? (
        <div className="pia-material-grid">
          {files.map((versions) => (
            <Delivery
              key={versions[0].path}
              task={task}
              versions={versions}
              onSelectFile={onSelectFile}
              onQuote={onQuote}
            />
          ))}
        </div>
      ) : (
        <p className="pia-empty">还没有交付文件</p>
      )}
    </section>
  );
}
function RunHistory({
  task,
  onSelectSession,
  onSelectFile,
}: {
  task: Task;
  onSelectSession: (id: string) => void;
  onSelectFile: (file: TaskFile) => void;
}) {
  const [opened, setOpened] = useState<string>();
  const runs = task.runs.slice().sort((a, b) => b.at - a.at);
  function filesForRun(run: TaskRun) {
    if (run.status === 'missed') return [];
    const nextRun = runs
      .filter((r) => r.status !== 'missed' && r.sessionId === run.sessionId && r.at > run.at)
      .at(-1);
    return task.files
      .filter(
        (f) =>
          f.sessionId === run.sessionId &&
          (f.runId ? f.runId === run.id : f.at >= run.at && (!nextRun || f.at < nextRun.at)),
      )
      .sort((a, b) => b.at - a.at);
  }
  return (
    <section aria-label="执行记录">
      <div className="pia-section-title">
        <Icon name="history" size={15} />
        执行记录<span>{runs.length}</span>
      </div>
      {runs.length ? (
        runs.map((run) => (
          <article className="pia-run" key={run.id}>
            <button
              className="pia-run-head"
              onClick={() => setOpened((v) => (v === run.id ? undefined : run.id))}
              aria-expanded={opened === run.id}
            >
              <div>
                <strong>{taskDate(run.at)}</strong>
                <small>{taskRunLabel(task, run)}</small>
              </div>
              <span className={'pia-run-status ' + run.status}>{runStatus[run.status] || run.status}</span>
              <span>{opened === run.id ? '⌃' : '⌄'}</span>
            </button>
            {opened === run.id && (
              <div className="pia-run-body">
                {!!run.activity?.length && (
                  <ul aria-label="本次工具调用" className="pia-run-activity">
                    {run.activity.map((item) => (
                      <li key={item.tool} title={item.category + ' · ' + item.tool}>
                        {toolName(item.tool)} {item.count} 次
                        {item.failed > 0 && <span> · 失败 {item.failed} 次</span>}
                      </li>
                    ))}
                  </ul>
                )}
                {run.summary && <p>{run.summary}</p>}
                {filesForRun(run).map((file) => (
                  <button
                    className="pia-link"
                    title={file.path}
                    key={fileKey(file)}
                    onClick={() => onSelectFile(file)}
                  >
                    <Icon name="file" size={14} />
                    {nameOf(file.path)} {file.version ? '· 此次交付' : ''}
                  </button>
                ))}
                {run.status !== 'missed' && (
                  <button className="pia-link" onClick={() => onSelectSession(run.sessionId)}>
                    打开原会话
                    <Icon name="forward" size={13} />
                  </button>
                )}
              </div>
            )}
          </article>
        ))
      ) : (
        <p className="pia-empty">暂无执行记录</p>
      )}
    </section>
  );
}
function TaskControls({
  task,
  session,
  act,
  enabled,
}: {
  task: Task;
  session?: Session;
  act: Act;
  enabled: boolean;
}) {
  const [processing, setProcessing] = useState(false),
    [error, setError] = useState('');
  async function perform(op: 'stop' | 'pause' | 'resume' | 'takeover' | 'return') {
    setProcessing(true);
    setError('');
    try {
      await act({ type: 'task', taskId: task.id, op });
    } catch (e) {
      setError(errorText(e));
    } finally {
      setProcessing(false);
    }
  }
  const ended = terminal.has(task.status),
    running = executing.has(task.status) || task.status === 'review';
  const recovery = taskRecovery(task, session);
  if (!enabled) return null;
  return (
    <section aria-label="任务管理" className="pia-controls">
      <div className="pia-section-title">任务管理</div>
      {recovery && <p className="pia-recovery-note">{recovery.next}</p>}
      <div className="pia-actions">
        {!ended && task.schedule && !task.takeover && (
          <button
            className="pi-button"
            disabled={processing}
            onClick={() => void perform(task.paused ? 'resume' : 'pause')}
          >
            <Icon name="schedule" size={15} />
            {task.paused ? '恢复日程' : '暂停日程'}
          </button>
        )}
        {recoveryOperationAllowed(task, session, 'reviewAgain') && (
          <RecoveryOperationButton
            task={task}
            session={session}
            operation="reviewAgain"
            act={act}
            disabled={processing}
          />
        )}
        {!ended && running && !task.takeover && !session?.quota && !task.reviewInterrupted && (
          <button className="pi-button" disabled={processing} onClick={() => void perform('stop')}>
            停止本次执行
          </button>
        )}
        {recoveryOperationAllowed(task, session, 'retry') && (
          <RecoveryOperationButton
            task={task}
            session={session}
            operation="retry"
            act={act}
            disabled={processing}
          />
        )}
        {recoveryOperationAllowed(task, session, 'quotaCancel') && (
          <RecoveryOperationButton
            task={task}
            session={session}
            operation="quotaCancel"
            act={act}
            disabled={processing}
          />
        )}
        {!ended && (
          <button
            className="pi-button"
            disabled={processing}
            onClick={() => void perform(task.takeover ? 'return' : 'takeover')}
          >
            <Icon name="hand" size={15} />
            {task.takeover ? '交还助理' : '我来接管'}
          </button>
        )}
        {recoveryOperationAllowed(task, session, 'cancel') && (
          <RecoveryOperationButton
            task={task}
            session={session}
            operation="cancel"
            act={act}
            disabled={processing}
          />
        )}
      </div>
      {error && (
        <p className="pia-error" role="alert">
          {error}
        </p>
      )}
    </section>
  );
}
function TaskDetail({
  task,
  session,
  enabled,
  onThread,
  onQuoteTask,
  onSelectSession,
  act,
  onSelectFile,
  tabMemory,
  onBack,
}: Pick<PanelProps, 'onQuoteTask' | 'onSelectSession' | 'act'> & {
  task: Task;
  session?: Session;
  enabled: boolean;
  onSelectFile: (file: TaskFile) => void;
  tabMemory: Map<string, 'task' | 'material'>;
  onThread: () => void;
  onBack?: () => void;
}) {
  const [tab, setTab] = useState<'task' | 'material'>(() => tabMemory.get(task.id) || 'task');
  useLayoutEffect(() => {
    tabMemory.set(task.id, tab);
  }, [task.id, tab, tabMemory]);
  return (
    <>
      {onBack && (
        <button className="pia-link pia-matter-back" onClick={onBack}>
          <Icon name="back" size={15} /> 返回事项详情
        </button>
      )}
      <div className="pia-topic-label">{task.topic}</div>
      <h2 className="pia-task-title">{task.title}</h2>
      <div className="pia-detail-status">
        <TaskStatus task={task} label={taskRecovery(task, session)?.label} />
        <span>{task.status === 'cancelled' ? '已取消托管' : task.takeover ? '你已接管' : '助理托管'}</span>
        {task.terminalRestriction && !task.takeover && task.status !== 'cancelled' && (
          <span>{task.terminalRestriction === 'task' ? '禁用终端' : '本次禁用终端'}</span>
        )}
      </div>
      <div className="pia-task-shortcuts">
        <button className="pi-button" onClick={onThread}>
          <Icon name="chat" size={15} /> 在右侧对话
        </button>
        <button
          type="button"
          className="pi-button pia-supplement"
          title="继续对话并补充"
          aria-label={'补充给任务 ' + task.title}
          onClick={() => {
            onThread();
            requestAnimationFrame(() => focusTaskSupplement(task));
          }}
        >
          <Icon name="compose" size={15} /> 补充
        </button>
        <button className="pi-button" onClick={() => onSelectSession(task.sessionId)}>
          <Icon name="forward" size={15} />
          打开原会话
        </button>
        <button className="pi-button" onClick={() => onQuoteTask(task)}>
          <Icon name="compose" size={15} />
          引用任务
        </button>
      </div>
      <div className="pia-tabs" role="tablist" aria-label="任务详情">
        {(['task', 'material'] as const).map((key) => (
          <button role="tab" key={key} aria-selected={tab === key} onClick={() => setTab(key)}>
            {key === 'task' ? '任务' : '资料'}
          </button>
        ))}
      </div>
      {tab === 'task' ? (
        <div role="tabpanel" aria-label="任务">
          <section>
            <div className="pia-section-title">最近动态</div>
            <LatestStatus task={task} showSchedule />
            {task.goal && (
              <>
                <div className="pia-section-title">任务目标</div>
                <p className="pia-goal">{task.goal}</p>
              </>
            )}
          </section>
          <RunHistory task={task} onSelectSession={onSelectSession} onSelectFile={onSelectFile} />
          <TaskControls task={task} session={session} act={act} enabled={enabled} />
        </div>
      ) : (
        <div role="tabpanel" aria-label="资料">
          <Materials task={task} onSelectFile={onSelectFile} onQuote={(file) => onQuoteTask(task, file)} />
        </div>
      )}
    </>
  );
}
type Matter = ReturnType<typeof groupTasksByMatter>[number];
type TaskRowActions = {
  onOpenTask: (task: Task) => void;
  onThread: (task: Task) => void;
  onOpenFile: (task: Task, file: TaskFile) => void;
  onQuoteTask: (task: Task, file?: TaskFile) => void;
  onLocateReport?: (task: Task) => void;
  canLocateReport?: (task: Task) => boolean;
};

function useMatterLiveProgress(task: Task, enabled: boolean) {
  const runKey = task.sessionId + ':' + (task.runs[0]?.id ?? '');
  const startedAt = task.runs[0]?.at;
  const [progress, setProgress] = useState<{ key: string; text?: string }>();
  useEffect(() => {
    if (!enabled) {
      setProgress(undefined);
      return;
    }
    let live = true;
    let pending = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let reading = false;
    function refresh() {
      pending = true;
      if (!live || reading || timer) return;
      timer = setTimeout(async () => {
        timer = undefined;
        pending = false;
        reading = true;
        try {
          const view = await sourceView(task.sessionId);
          if (live) setProgress({ key: runKey, text: matterLiveProgress(view, startedAt) });
        } catch {
          if (live) setProgress(undefined);
        } finally {
          reading = false;
          if (pending && live) refresh();
        }
      }, 180);
    }
    refresh();
    const stop = window.friendPi.changed((id) => {
      if (!id || id === task.sessionId) refresh();
    });
    return () => {
      live = false;
      clearTimeout(timer);
      stop();
    };
  }, [enabled, runKey, startedAt, task.sessionId]);
  return enabled && progress?.key === runKey ? progress.text : undefined;
}

function CompactTaskRow({
  task,
  session,
  live = true,
  tileFiles,
  onOpenTask,
  onThread,
  onOpenFile,
  onQuoteTask,
  onLocateReport,
  canLocateReport,
}: TaskRowActions & { task: Task; session?: Session; live?: boolean; tileFiles?: Set<string> }) {
  const state = matterTaskState(task, session);
  const needsAttention = state.tone === 'attention';
  const liveProgress = useMatterLiveProgress(task, live && state.label === '执行中');
  const detail = state.note || liveProgress;
  const openAttention = () => (state.action === 'detail' ? onOpenTask(task) : onThread(task));
  const deliveries = taskDeliveries(task)
    .map(([file]) => file)
    .filter((file) => !tileFiles?.has(fileKey(file)));
  const canLocate = !!onLocateReport && (canLocateReport?.(task) ?? true);
  function quote(file?: TaskFile) {
    onQuoteTask(task, file);
  }
  const continueThread = () => continueTaskThread(task, onThread);
  const locateInThread = () => {
    if (canLocate) onLocateReport?.(task);
  };
  return (
    <article
      className={
        'pia-task-entry pia-task-compact pia-bunny-task' + (needsAttention ? ' pia-task-attention' : '')
      }
      data-task-id={task.id}
      data-task-session-id={task.sessionId}
    >
      <div className="pia-bunny-task-line">
        <button
          type="button"
          className="pia-bunny-task-title"
          title={task.title}
          aria-label={'打开任务对话 ' + task.title}
          onClick={() => onThread(task)}
        >
          {task.title}
        </button>
        <time dateTime={new Date(task.updated).toISOString()} title={taskDate(task.updated)}>
          {matterRelativeTime(task.updated)}
        </time>
        <BunnyMenu
          label={'任务操作：' + task.title}
          title="任务操作"
          actions={[
            { label: '引用到对话框', icon: 'reply', run: () => quote() },
            {
              label: '复制会话 ID',
              icon: 'copy',
              run: () => navigator.clipboard.writeText(task.sessionId),
              success: '会话 ID 已复制',
            },
            { label: '查看任务详情', icon: 'rounds', run: () => onOpenTask(task) },
            { label: '在对话中定位', icon: 'chat', run: locateInThread },
            { label: '继续对话', icon: 'compose', run: continueThread },
          ]}
        />
      </div>
      <div className="pia-bunny-task-meta">
        <span className={'pia-bunny-state pia-bunny-state-' + state.tone}>
          <span className="pia-bunny-status" aria-hidden="true">
            <Icon name={state.icon} size={14} />
          </span>
          {state.action ? (
            <button
              type="button"
              className="pia-bunny-state-link"
              onClick={openAttention}
              aria-label={state.label + ' · ' + task.title}
            >
              {state.label}
            </button>
          ) : (
            <span>{state.label}</span>
          )}
        </span>
        {task.creatingTool && (
          <small className="pia-bunny-next">
            {task.createdTools?.length ? '已验收 v' + task.createdTools[0].version : '创造模式'}
          </small>
        )}
        {task.schedule && task.next && !task.paused && task.status !== 'cancelled' && (
          <small className="pia-bunny-next">
            下次 <TaskDate at={task.next} />
          </small>
        )}
        <button
          type="button"
          className="pia-bunny-supplement"
          title="继续对话并补充"
          aria-label={'补充给任务 ' + task.title}
          onClick={continueThread}
        >
          <Icon name="compose" size={13} /> 补充
        </button>
        <span className="pia-bunny-row-spacer" />
        <button
          type="button"
          className="pia-bunny-icon pia-bunny-action"
          title="引用到对话框"
          aria-label={'引用任务 ' + task.title}
          onClick={() => quote()}
        >
          <Icon name="reply" size={14} />
        </button>
        <button
          type="button"
          className="pia-bunny-icon pia-bunny-action"
          title="在对话中定位"
          aria-label={'在对话中定位 ' + task.title}
          disabled={!canLocate}
          onClick={locateInThread}
        >
          <Icon name="chat" size={14} />
        </button>
        <button
          type="button"
          className="pia-bunny-icon pia-bunny-action"
          title="查看任务详情"
          aria-label={'查看任务 ' + task.title}
          onClick={() => onOpenTask(task)}
        >
          <Icon name="rounds" size={14} />
        </button>
      </div>
      {detail && (
        <p className="pia-bunny-task-note" title={detail}>
          {detail}
        </p>
      )}
      {deliveries.length > 0 && (
        <div className="pia-bunny-task-files" aria-label={'任务交付文件 ' + task.title}>
          {deliveries.map((file) => (
            <div className="pia-bunny-task-file" key={fileKey(file)}>
              <button
                type="button"
                className="pia-bunny-file-link"
                title={file.path}
                aria-label={'预览任务交付 ' + task.title + ' ' + file.path}
                data-task-id={task.id}
                data-file-session-id={file.sessionId}
                data-file-path={file.path}
                data-file-version={file.version}
                data-file-at={file.at}
                onClick={() => onOpenFile(task, file)}
              >
                <Icon name="file" size={15} /> <span>{nameOf(file.path)}</span>
              </button>
              <DeliveryMenu
                label={'更多文件操作：' + task.title + ' · ' + file.path}
                file={file}
                preview={() => onOpenFile(task, file)}
                quote={() => quote(file)}
              />
            </div>
          ))}
        </div>
      )}
    </article>
  );
}

type MatterFold = { expanded: boolean; completedOpen: boolean; materialsOpen: boolean };

type MatterFilter = 'all' | 'attention' | 'running' | 'review' | 'finished' | 'pinned' | 'materials';
type MatterSort = 'priority' | 'updated' | 'created';
const matterFilters: { key: MatterFilter; label: string }[] = [
  { key: 'all', label: '全部事项' },
  { key: 'attention', label: '需处理' },
  { key: 'running', label: '执行中' },
  { key: 'review', label: '待核验' },
  { key: 'finished', label: '已结束' },
  { key: 'pinned', label: '已置顶' },
  { key: 'materials', label: '有资料' },
];
const matterSorts: { key: MatterSort; label: string }[] = [
  { key: 'priority', label: '优先级' },
  { key: 'updated', label: '最近更新' },
  { key: 'created', label: '最近创建' },
];
const matterFilterText = (filter: MatterFilter) =>
  matterFilters.find((item) => item.key === filter)?.label ?? '全部事项';
const matterSortText = (sort: MatterSort) => matterSorts.find((item) => item.key === sort)?.label ?? '优先级';

type MatterGroupKey = 'pinned' | 'active' | 'idle';
const matterGroupDefs: { key: MatterGroupKey; label: string }[] = [
  { key: 'pinned', label: '已置顶' },
  { key: 'active', label: '有动态' },
  { key: 'idle', label: '暂无动态' },
];

// Judge a matter by its actual tasks and record metadata, never by a manual status mark.
function matterMatchesFilter(matter: Matter, filter: MatterFilter, sessions: Session[]) {
  if (filter === 'all') return true;
  if (filter === 'pinned') return !!matter.record?.pinned;
  if (filter === 'materials')
    return (
      (matter.record?.references.length ?? 0) > 0 ||
      matter.tasks.some((task) => taskDeliveries(task).length > 0)
    );
  if (!matter.tasks.length) return false;
  const states = matter.tasks.map((task) =>
    matterTaskState(
      task,
      sessions.find((session) => session.id === task.sessionId),
    ),
  );
  if (filter === 'attention') return states.some((state) => state.tone === 'attention');
  if (filter === 'running')
    return matter.tasks.some((task, index) => states[index].tone === 'working' && task.status !== 'review');
  if (filter === 'review') return matter.tasks.some((task) => task.status === 'review');
  return matter.tasks.every(
    (task, index) =>
      ['done', 'stopped', 'cancelled'].includes(task.status) && states[index].tone !== 'attention',
  );
}
// Only focus the composer that belongs to the requested task; never grab another input.
function focusTaskSupplement(task: Task, attempt = 0) {
  const sectionLabel = '任务对话 ' + task.title;
  const inputLabel = '侧栏输入消息 · ' + task.title;
  const sections = Array.from(document.querySelectorAll<HTMLElement>('.pia-task-thread'));
  for (const section of sections) {
    if (section.getAttribute('aria-label') !== sectionLabel) continue;
    if (section.hidden || section.closest('[hidden]')) continue;
    const input = Array.from(section.querySelectorAll<HTMLTextAreaElement>('textarea')).find(
      (candidate) => candidate.getAttribute('aria-label') === inputLabel && !candidate.disabled,
    );
    if (input) {
      input.focus({ preventScroll: true });
      input.scrollIntoView?.({ block: 'nearest' });
      return;
    }
  }
  if (attempt < 60) requestAnimationFrame(() => focusTaskSupplement(task, attempt + 1));
}
function continueTaskThread(task: Task, onThread: (task: Task) => void) {
  onThread(task);
  requestAnimationFrame(() => focusTaskSupplement(task));
}
function matterCreatedAt(matter: Matter) {
  return (
    matter.record?.created ??
    (matter.tasks.length ? Math.min(...matter.tasks.map((task) => task.created)) : matter.updated)
  );
}

type MatterPatch = Extract<Action, { type: 'updateMatter' }>['patch'];
const matterStatusLabels = { todo: '待办', doing: '进行中', done: '已完成' } as const;

function MatterOverview({ record }: { record: MatterRecord }) {
  return (
    <section className="pia-matter-overview pia-matter-brief" aria-label="事项信息">
      {record.goal && (
        <p className="pia-matter-goal-text" title={record.goal}>
          {record.goal}
        </p>
      )}
      {!!record.projects.length && (
        <p className="pia-matter-brief-line" title={record.projects.join('\n')}>
          <Icon name="folder" size={15} /> {record.projects.map(nameOf).join('、')}
        </p>
      )}
      {!!record.references.length && (
        <p className="pia-matter-brief-line" title={record.references.map((file) => file.name).join('\n')}>
          <Icon name="file" size={15} /> 参考资料 {record.references.length} 份
        </p>
      )}
    </section>
  );
}

function MatterDetail({
  owner,
  prefs,
  matter,
  sessions,
  record,
  onBack,
  onEdit,
  onUpdate,
  onOpenTask,
  onThread,
  onLocateReport,
  canLocateReport,
  onQuoteTask,
  onOpenFile,
  onQuoteFile,
  onQuoteMatter,
  onLocateDelivery,
  stars,
  onToggleStar,
  materialsOnly,
  tabMemory,
  visible,
}: {
  owner: string;
  prefs: DesktopPreferences;
  matter: Matter;
  sessions: Session[];
  record: MatterRecord;
  onBack: () => void;
  onEdit: () => void;
  onUpdate: (patch: MatterPatch) => Promise<void>;
  onOpenTask: (task: Task) => void;
  onThread: TaskRowActions['onThread'];
  onLocateReport?: TaskRowActions['onLocateReport'];
  canLocateReport?: TaskRowActions['canLocateReport'];
  onQuoteTask: TaskRowActions['onQuoteTask'];
  onOpenFile: (task: Task, file: TaskFile) => void;
  onQuoteFile: (task: Task, file: TaskFile) => void;
  onLocateDelivery?: (sessionId: string, version: string) => void;
  stars: Set<string>;
  onToggleStar: (keys: string[]) => void;
  materialsOnly?: boolean;
  onQuoteMatter?: () => void;
  tabMemory: Map<string, 'task' | 'material'>;
  visible: boolean;
}) {
  const deliveries = matter.tasks.flatMap((task) =>
    taskDeliveries(task).map((versions) => ({ task, versions })),
  );
  const latest = matter.tasks[0];
  const [tab, setTab] = useState<'task' | 'material'>(() => tabMemory.get(matter.id) || 'task');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const backButton = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    tabMemory.set(matter.id, tab);
  }, [matter.id, tab, tabMemory]);
  useLayoutEffect(() => {
    if (visible) backButton.current?.focus({ preventScroll: true });
  }, [visible]);
  async function change(patch: MatterPatch) {
    setBusy(true);
    setError('');
    try {
      await onUpdate(patch);
    } catch (error) {
      setError(errorText(error));
    } finally {
      setBusy(false);
    }
  }
  async function addReferences() {
    setBusy(true);
    setError('');
    try {
      const files = await window.friendPi.pickFiles();
      if (files.length) await onUpdate({ files });
    } catch (error) {
      setError(errorText(error));
    } finally {
      setBusy(false);
    }
  }
  const materials = (
    <div role="tabpanel" aria-label="事项资料">
      <MatterMaterials
        record={record}
        tasks={matter.tasks}
        prefs={prefs}
        owner={owner}
        stars={stars}
        onToggleStar={onToggleStar}
        onOpenFile={onOpenFile}
        onQuoteFile={onQuoteFile}
        onLocateDelivery={onLocateDelivery}
        onAdd={() => void addReferences()}
        busy={busy}
      />
    </div>
  );
  return (
    <section className="pia-matter-detail" aria-label="事项详情">
      <button ref={backButton} className="pia-link pia-matter-back" onClick={onBack}>
        <Icon name="back" size={16} /> 返回我的事项
      </button>
      {materialsOnly ? (
        <>
          <div className="pim-direct-title">
            <h2 className="pia-task-title">资料</h2>
            <p>{matterLabel(matter)}</p>
          </div>
          {error && (
            <p className="pia-error" role="alert">
              {error}
            </p>
          )}
          {materials}
        </>
      ) : (
        <>
          <div className="pia-matter-detail-heading">
            <h2 className="pia-task-title">{matterLabel(matter)}</h2>
            <button
              className="pi-icon-button"
              aria-label="编辑事项"
              title="编辑事项"
              onClick={onEdit}
              disabled={busy}
            >
              <Icon name="compose" size={17} />
            </button>
          </div>
          <div className="pia-matter-detail-meta">
            <select
              aria-label="事项状态"
              value={record.status ?? ''}
              disabled={busy}
              onChange={(event) => {
                const value = event.target.value;
                void change({
                  status: value === 'clear' || !value ? null : (value as MatterRecord['status']),
                });
              }}
            >
              <option value="">未设置</option>
              <option value="todo">待办</option>
              <option value="doing">进行中</option>
              <option value="done">已完成</option>
              <option value="clear">清除状态</option>
            </select>
            <span>
              创建于 <TaskDate at={record.created} />
            </span>
            {onQuoteMatter && (
              <button className="pia-link" onClick={onQuoteMatter}>
                <Icon name="compose" size={14} /> 引用整个事项
              </button>
            )}
          </div>
          {error && (
            <p className="pia-error" role="alert">
              {error}
            </p>
          )}
          <div className="pia-section-title">目标</div>
          <p className={record.goal ? 'pia-matter-goal-text' : 'pia-matter-empty-field'}>
            {record.goal || '尚未填写'}
          </p>
          {!!record.projects.length && (
            <>
              <div className="pia-section-title">关联项目</div>
              <ul className="pia-matter-metadata-list" aria-label="关联项目">
                {record.projects.map((path) => (
                  <li key={path} title={path}>
                    <Icon name="folder" size={16} />
                    <span>
                      <strong>{nameOf(path)}</strong>
                      <small>{path}</small>
                    </span>
                  </li>
                ))}
              </ul>
            </>
          )}
          <div className="pia-section-title">最新进展</div>
          {latest ? (
            <section className="pia-matter-latest" aria-label="最新进展">
              <button className="pia-link" onClick={() => onOpenTask(latest)}>
                {latest.title}
                <Icon name="forward" size={13} />
              </button>
              <TaskStatus task={latest} />
              <span className="pia-matter-latest-time">
                <TaskDate at={latest.updated} />
              </span>
              <LatestStatus task={latest} />
            </section>
          ) : (
            <p className="pia-empty">尚未安排任务</p>
          )}
          <div className="pia-tabs pia-matter-detail-tabs" role="tablist" aria-label="事项详情标签">
            <button role="tab" aria-selected={tab === 'task'} onClick={() => setTab('task')}>
              任务 {matter.tasks.length}
            </button>
            <button role="tab" aria-selected={tab === 'material'} onClick={() => setTab('material')}>
              资料 {record.references.length + deliveries.length}
            </button>
          </div>
          {tab === 'task' ? (
            <div role="tabpanel" aria-label="事项任务">
              {matter.tasks.map((task) => (
                <CompactTaskRow
                  key={task.id}
                  task={task}
                  live={visible}
                  session={sessions.find((session) => session.id === task.sessionId)}
                  onOpenTask={onOpenTask}
                  onThread={onThread}
                  onOpenFile={onOpenFile}
                  onQuoteTask={onQuoteTask}
                  onLocateReport={onLocateReport}
                  canLocateReport={canLocateReport}
                />
              ))}
              {!matter.tasks.length && <p className="pia-empty">暂无任务</p>}
            </div>
          ) : (
            materials
          )}
        </>
      )}
    </section>
  );
}

function MatterCard({
  matter,
  sessions,
  visible,
  search,
  groupDescriptionId,
  onOpenTask,
  onThread,
  onLocateReport,
  canLocateReport,
  onOpenFile,
  onQuoteTask,
  onQuoteMatter,
  folds,
  locationVersion,
  foldSignal,
  onDetail,
  onEdit,
  onMaterials,
  onPin,
}: {
  matter: Matter;
  sessions: Session[];
  visible: boolean;
  search: string;
  groupDescriptionId?: string;
  onOpenTask: (task: Task) => void;
  onThread: TaskRowActions['onThread'];
  onLocateReport?: TaskRowActions['onLocateReport'];
  canLocateReport?: TaskRowActions['canLocateReport'];
  onOpenFile: (task: Task, file: TaskFile) => void;
  onQuoteTask: (task: Task, file?: TaskFile) => void;
  onQuoteMatter?: (matterId: string, tasks: Task[]) => void;
  folds: Map<string, MatterFold>;
  locationVersion?: number;
  foldSignal?: { version: number; expanded: boolean };
  onDetail: () => void;
  onEdit: () => void;
  onMaterials: () => void;
  onPin: () => Promise<void>;
}) {
  const card = useRef<HTMLDetailsElement>(null);
  const menuButton = useRef<HTMLButtonElement>(null);
  const menuToggleGuard = useRef(false);
  const menuRef = useRef<HTMLDivElement>(null);
  const [menu, setMenu] = useState<{ x: number; y: number }>();
  const [menuError, setMenuError] = useState('');
  const [pinning, setPinning] = useState(false);
  const [expanded, setExpanded] = useState(
    () => !!search.trim() || (folds.get(matter.key)?.expanded ?? true),
  );
  const [completedOpen, setCompletedOpen] = useState(
    () => !!search.trim() || (folds.get(matter.key)?.completedOpen ?? false),
  );
  const [materialsOpen, setMaterialsOpen] = useState(
    () => !!search.trim() || (folds.get(matter.key)?.materialsOpen ?? true),
  );
  const priorSearch = useRef(search);
  const priorFoldSignal = useRef(foldSignal?.version);
  useEffect(() => {
    if (!foldSignal || priorFoldSignal.current === foldSignal.version) return;
    priorFoldSignal.current = foldSignal.version;
    setExpanded(foldSignal.expanded);
  }, [foldSignal]);
  useLayoutEffect(() => {
    folds.set(matter.key, { expanded, completedOpen, materialsOpen });
  }, [folds, matter.key, expanded, completedOpen, materialsOpen]);
  useEffect(() => {
    if (search !== priorSearch.current && search.trim()) {
      setExpanded(true);
      setCompletedOpen(true);
      setMaterialsOpen(true);
    }
    priorSearch.current = search;
  }, [search]);
  useLayoutEffect(() => {
    if (locationVersion === undefined) return;
    setExpanded(true);
    const frame = requestAnimationFrame(() => {
      card.current?.querySelector('summary')?.scrollIntoView({ block: 'nearest' });
    });
    return () => cancelAnimationFrame(frame);
  }, [locationVersion]);
  useLayoutEffect(() => {
    if (!menu) return;
    const el = menuRef.current;
    if (el) {
      const bounds = el.getBoundingClientRect();
      const overflowX = bounds.right - (window.innerWidth - 7);
      const overflowY = bounds.bottom - (window.innerHeight - 7);
      if (overflowX > 0 || overflowY > 0) {
        const x = Math.max(7, menu.x - Math.max(0, overflowX));
        const y = Math.max(7, menu.y - Math.max(0, overflowY));
        if (x !== menu.x || y !== menu.y) {
          setMenu({ x, y });
          return;
        }
      }
    }
    el?.querySelector('button')?.focus({ preventScroll: true });
  }, [menu]);
  useEffect(() => {
    if (!menu) return;
    function outside(event: Event) {
      if (
        event.target instanceof Node &&
        !menuRef.current?.contains(event.target) &&
        !menuButton.current?.contains(event.target)
      )
        setMenu(undefined);
    }
    function escape(event: KeyboardEvent) {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      setMenu(undefined);
      menuButton.current?.focus({ preventScroll: true });
    }
    const close = () => setMenu(undefined);
    document.addEventListener('pointerdown', outside);
    document.addEventListener('focusin', outside);
    document.addEventListener('keydown', escape, true);
    window.addEventListener('resize', close);
    window.addEventListener('scroll', close, true);
    return () => {
      document.removeEventListener('pointerdown', outside);
      document.removeEventListener('focusin', outside);
      document.removeEventListener('keydown', escape, true);
      window.removeEventListener('resize', close);
      window.removeEventListener('scroll', close, true);
    };
  }, [menu]);
  function showMenu(x: number, y: number) {
    setMenuError('');
    setMenu({
      x: Math.max(7, Math.min(x, window.innerWidth - 158)),
      y: Math.max(7, Math.min(y, window.innerHeight - 150)),
    });
  }
  async function togglePin() {
    setMenu(undefined);
    setPinning(true);
    menuButton.current?.focus({ preventScroll: true });
    try {
      await onPin();
    } catch (error) {
      setMenuError(errorText(error));
      setExpanded(true);
    } finally {
      setPinning(false);
    }
  }
  const deliveries = matter.tasks.flatMap((task) =>
    taskDeliveries(task).map((versions) => ({ task, versions })),
  );
  const tileName = (task: Task, file: TaskFile) => {
    const basename = nameOf(file.path);
    const sameName = deliveries.filter((d) => nameOf(d.versions[0].path) === basename);
    if (sameName.length < 2) return basename;
    const sibling = sameName.some((d) => d.task.id === task.id && d.versions[0].path !== file.path);
    return task.title + ' · ' + (sibling ? file.path : basename);
  };
  const stateOf = (task: Task) =>
    matterTaskState(
      task,
      sessions.find((session) => session.id === task.sessionId),
    );
  const attention = matter.tasks.filter((task) => stateOf(task).tone === 'attention');
  const completed = matter.tasks.filter(
    (task) => ['done', 'stopped', 'cancelled'].includes(task.status) && !attention.includes(task),
  );
  const active = matter.tasks
    .filter((task) => !attention.includes(task) && !completed.includes(task))
    .sort((a, b) => Number(stateOf(b).tone === 'working') - Number(stateOf(a).tone === 'working'));
  const materialsCount = deliveries.length + (matter.record?.references.length ?? 0);
  const searchTerm = search.trim().toLocaleLowerCase();
  // While searching, move matching files to the preview strip, including files of running tasks.
  const tileDeliveries = searchTerm
    ? deliveries.filter(({ versions }) => versions[0].path.toLocaleLowerCase().includes(searchTerm))
    : completedOpen
      ? []
      : deliveries.filter(({ task }) => completed.includes(task)).slice(0, 4);
  const tileFiles =
    searchTerm && materialsOpen
      ? new Set(tileDeliveries.map(({ versions }) => fileKey(versions[0])))
      : undefined;
  const counts = new Map<string, number>();
  for (const task of [...active, ...completed]) {
    const label = stateOf(task).label;
    counts.set(label, (counts.get(label) ?? 0) + 1);
  }
  const openAttention = () => {
    if (attention.length !== 1) {
      setExpanded(true);
      return;
    }
    const task = attention[0];
    if (stateOf(task).action === 'detail') onOpenTask(task);
    else onThread(task);
  };
  const renderRows = (tasks: Task[]) =>
    tasks.map((task) => (
      <CompactTaskRow
        key={task.id}
        task={task}
        session={sessions.find((session) => session.id === task.sessionId)}
        live={expanded && visible}
        tileFiles={tileFiles}
        onOpenTask={onOpenTask}
        onThread={onThread}
        onOpenFile={onOpenFile}
        onQuoteTask={onQuoteTask}
        onLocateReport={onLocateReport}
        canLocateReport={canLocateReport}
      />
    ));
  return (
    <details
      ref={card}
      id={'matter-' + matter.id}
      aria-describedby={groupDescriptionId}
      data-located={locationVersion !== undefined || undefined}
      className="pia-topic pia-matter"
      open={expanded}
      onToggle={(event) => {
        if (event.target !== event.currentTarget) return;
        // Opening/closing the "..." menu must never fold or unfold the matter.
        if (menuToggleGuard.current) {
          event.currentTarget.open = expanded;
          return;
        }
        setExpanded(event.currentTarget.open);
      }}
    >
      <summary
        onClick={(event) => {
          if (event.target instanceof Element && event.target.closest('.pia-matter-menu-button'))
            event.preventDefault();
        }}
        onContextMenu={(event) => {
          event.preventDefault();
          event.stopPropagation();
          showMenu(event.clientX, event.clientY);
        }}
      >
        <strong title={matterLabel(matter)}>
          {matter.title} · {matter.tasks.length}
          {matter.hint && <small className="pia-matter-hint">{matter.hint}</small>}
        </strong>
        {matter.record?.pinned && (
          <span className="pia-matter-pin" title="已置顶">
            <Icon name="pin" size={14} />
          </span>
        )}
        {matter.record?.status && (
          <span className="pia-matter-status-label">{matterStatusLabels[matter.record.status]}</span>
        )}
        <span className="pia-matter-chevron" aria-hidden="true">
          ⌄
        </span>
        {!expanded && (matter.tasks.length > 0 || materialsCount > 0) && (
          <span className="pia-matter-status-counts">
            {!!attention.length && (
              <button
                type="button"
                className="pia-matter-attention-count"
                onClick={(event) => {
                  event.preventDefault();
                  event.stopPropagation();
                  openAttention();
                }}
                title={attention.length === 1 ? attention[0].title : '展开待处理任务'}
              >
                {attention.length} {attention.length === 1 ? stateOf(attention[0]).label : '待处理'}
              </button>
            )}
            {[...counts].map(([label, count]) => (
              <span key={label}>
                {count} {label}
              </span>
            ))}
            {!!materialsCount && (
              <button
                type="button"
                className="pia-matter-material-count"
                aria-label={'查看事项资料 ' + matterLabel(matter)}
                onClick={(event) => {
                  event.preventDefault();
                  event.stopPropagation();
                  onMaterials();
                }}
              >
                <Icon name="file" size={13} /> {materialsCount} 份资料
              </button>
            )}
          </span>
        )}
        <span className="pia-matter-date" title={taskDate(matter.updated)}>
          {matterRelativeTime(matter.updated)}
        </span>
        <button
          type="button"
          ref={menuButton}
          className="pi-icon-button pia-matter-menu-button"
          aria-label={'事项操作：' + matterLabel(matter)}
          title="事项操作"
          aria-haspopup="menu"
          aria-expanded={!!menu}
          disabled={pinning}
          onClick={(event) => {
            event.preventDefault();
            event.stopPropagation();
            menuToggleGuard.current = true;
            window.setTimeout(() => {
              menuToggleGuard.current = false;
            }, 0);
            if (menu) setMenu(undefined);
            else {
              const bounds = event.currentTarget.getBoundingClientRect();
              showMenu(bounds.right - 151, bounds.bottom + 4);
            }
          }}
        >
          <span aria-hidden="true">•••</span>
        </button>
      </summary>
      {menu &&
        createPortal(
          <div
            ref={menuRef}
            role="menu"
            aria-label={'事项操作：' + matterLabel(matter)}
            className="pia-matter-menu"
            style={{ left: menu.x, top: menu.y }}
            onClick={(event) => event.stopPropagation()}
            onKeyDown={(event) => {
              if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
                event.preventDefault();
                const buttons = Array.from(event.currentTarget.querySelectorAll('button'));
                const active = buttons.indexOf(document.activeElement as HTMLButtonElement);
                buttons[
                  (active + (event.key === 'ArrowDown' ? 1 : buttons.length - 1)) % buttons.length
                ]?.focus();
              }
            }}
          >
            <button
              role="menuitem"
              onClick={(event) => {
                event.preventDefault();
                void togglePin();
              }}
            >
              <Icon name="pin" size={15} /> {matter.record?.pinned ? '取消置顶' : '置顶'}
            </button>
            <button
              role="menuitem"
              onClick={(event) => {
                event.preventDefault();
                setMenu(undefined);
                onEdit();
              }}
            >
              <Icon name="compose" size={15} /> 编辑事项
            </button>
            <button
              role="menuitem"
              onClick={(event) => {
                event.preventDefault();
                setMenu(undefined);
                onMaterials();
              }}
            >
              <Icon name="file" size={15} /> 查看资料
            </button>
            <button
              role="menuitem"
              onClick={(event) => {
                event.preventDefault();
                setMenu(undefined);
                onDetail();
              }}
            >
              <Icon name="workbench" size={15} /> 详情
            </button>
          </div>,
          document.body,
        )}
      <div className="pia-matter-content">
        {menuError && (
          <p className="pia-error" role="alert">
            {menuError}
          </p>
        )}
        {matter.record &&
          (matter.record.goal ||
            matter.record.projects.length > 0 ||
            matter.record.references.length > 0) && <MatterOverview record={matter.record} />}
        {attention.length > 0 && (
          <section className="pia-attention-group" aria-label="需处理">
            {renderRows(attention)}
          </section>
        )}
        {active.length > 0 && (
          <section className="pia-active-group" aria-label="未结束的任务">
            {renderRows(active)}
          </section>
        )}
        <div
          className={
            'pia-matter-materials' +
            (!deliveries.length && !matter.record?.references.length ? ' pia-matter-materials-empty' : '')
          }
        >
          <div className="pia-matter-delivery-heading">
            {tileDeliveries.length > 0 ? (
              <button
                className="pia-section-title pia-material-toggle"
                aria-expanded={materialsOpen}
                onClick={() => setMaterialsOpen((open) => !open)}
              >
                资料 {materialsCount}
                <span aria-hidden="true">{materialsOpen ? '⌄' : '›'}</span>
              </button>
            ) : (
              !!materialsCount && <span className="pia-section-title">资料 {materialsCount}</span>
            )}
            <button className="pia-link pia-matter-all" onClick={onMaterials}>
              全部
            </button>
            {onQuoteMatter && (
              <button
                className="pia-link pia-matter-quote"
                onClick={() => onQuoteMatter(matter.id, matter.tasks)}
                aria-label="引用整个事项"
                title={'引用整个事项 · ' + matter.tasks.length + ' 个任务'}
              >
                <Icon name="compose" size={14} /> 引用
              </button>
            )}
          </div>
          {expanded &&
            materialsOpen &&
            (tileDeliveries.length ? (
              <section className="pia-matter-tiles" aria-label="事项交付资料">
                {tileDeliveries.map(({ task, versions }, index) => (
                  <MatterDeliveryTile
                    key={JSON.stringify([task.id, versions[0].path])}
                    versions={versions}
                    allowThumbnail={visible && index < 4}
                    label={tileName(task, versions[0])}
                    onQuote={(file) => onQuoteTask(task, file)}
                    onSelectFile={(file) => onOpenFile(task, file)}
                  />
                ))}
              </section>
            ) : null)}
        </div>
        {completed.length > 0 && (
          <details
            className="pia-completed"
            open={completedOpen}
            onToggle={(event) => setCompletedOpen(event.currentTarget.open)}
          >
            <summary
              onClick={(e) => {
                e.preventDefault();
                setCompletedOpen((current) => !current);
              }}
            >
              已结束 <span>· {completed.length}</span>
            </summary>
            {renderRows(completed)}
          </details>
        )}
      </div>
    </details>
  );
}

function assistantActivity(snapshot: Snapshot) {
  const manager = snapshot.sessions.find((session) => session.id === snapshot.assistantId);
  if (manager?.status === 'waiting') return '助理等待你的回复';
  if (manager?.status === 'starting' || manager?.status === 'running') return '助理正在处理';
  return undefined;
}

const HOME = 'home';
const CONFIG = 'assistant-config';
const DETAIL = 'detail';
const MATTER_DETAIL = 'matter-detail';
interface OpenDeliveryTab {
  id: string;
  ref: TaskFileRef;
  returnTaskId?: string;
  returnMatterKey?: string;
  returnMaterialsOnly?: boolean;
  returnLibrary?: boolean;
  compareKey?: string;
}
interface DeskState {
  active: string;
  materialVisit?: number;
  materialsOnly?: boolean;
  threads: string[];
  detailId?: string;
  matterKey?: string;
  taskReturnMatterKey?: string;
  files: OpenDeliveryTab[];
  recent: string[];
}

interface AssistantDeskMemory {
  desk: DeskState;
  inspected?: string;
  located?: string;
  search: string;
  searchOpen: boolean;
  activityOpen: boolean;
  activityFilter: ActivityFilter;
  searchFolds: Map<string, MatterFold>;
  positions: Map<string, number>;
  matterFolds: Map<string, MatterFold>;
  matterGroupFolds: Map<MatterGroupKey, boolean>;
  taskTabs: Map<string, 'task' | 'material'>;
  matterTabs: Map<string, 'task' | 'material'>;
  previewModes: Map<string, { source?: boolean }>;
}

// This index survives page changes inside the running window. It carries navigation only.
const assistantDesks = new Map<string, AssistantDeskMemory>();
function rememberAssistant(id?: string): AssistantDeskMemory {
  const remembered = id && assistantDesks.get(id);
  if (remembered) return remembered;
  const memory: AssistantDeskMemory = {
    desk: { active: HOME, threads: [], files: [], recent: [HOME] },
    search: '',
    searchOpen: false,
    activityOpen: false,
    activityFilter: 'all',
    searchFolds: new Map(),
    positions: new Map(),
    matterFolds: new Map(),
    matterGroupFolds: new Map(),
    taskTabs: new Map(),
    matterTabs: new Map(),
    previewModes: new Map(),
  };
  if (id) assistantDesks.set(id, memory);
  return memory;
}
export function clearAssistantDesk() {
  assistantDesks.clear();
  clearMaterialStars(window.localStorage);
}

function deliveryRef(taskId: string, file: Omit<TaskFileRef, 'taskId'>): TaskFileRef {
  return { taskId, sessionId: file.sessionId, path: file.path, version: file.version, at: file.at };
}
const deliveryTabId = (ref: TaskFileRef) => JSON.stringify([ref.taskId, ref.sessionId, ref.path]);
const deliveryRefKey = (ref: TaskFileRef) => JSON.stringify([ref.sessionId, ref.path, ref.version ?? ref.at]);
const deliveryTabTitle = (task: Task | undefined, ref: TaskFileRef) =>
  task && taskDeliveries(task).length === 1 ? task.title : nameOf(ref.path);
function activate(desk: DeskState, id: string): DeskState {
  if (desk.active === id) return desk;
  return { ...desk, active: id, recent: [...desk.recent.filter((pane) => pane !== id), id] };
}

const threadKey = (id: string) => 'thread:' + id;

type SwitcherTone = 'attention' | 'working' | 'done' | 'idle';
interface SwitcherEntry {
  key: string;
  label: string;
  icon: IconName;
  kindLabel: string;
  source?: string;
  status?: string;
  tone?: SwitcherTone;
  selected: boolean;
  go: () => void;
}
const toneClass = (tone?: SwitcherTone) => (tone ? ' pia-tab-status-' + tone : '');

function TabSwitcher({ entries }: { entries: SwitcherEntry[] }) {
  const trigger = useRef<HTMLButtonElement>(null);
  const popover = useRef<HTMLDivElement>(null);
  const searchInput = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [highlight, setHighlight] = useState(0);
  const needle = query.trim().toLowerCase();
  const shown = needle
    ? entries.filter((entry) =>
        [entry.label, entry.source ?? '', entry.status ?? '', entry.kindLabel].some((text) =>
          text.toLowerCase().includes(needle),
        ),
      )
    : entries;
  const current = shown.length ? Math.min(Math.max(highlight, 0), shown.length - 1) : -1;

  function place() {
    const element = popover.current;
    const button = trigger.current;
    if (!element || !button) return;
    const margin = 8;
    const gap = 6;
    const rect = button.getBoundingClientRect();
    const viewportWidth = window.innerWidth;
    const viewportHeight = window.innerHeight;
    const width = Math.min(element.offsetWidth || 296, viewportWidth - margin * 2);
    const height = Math.min(element.offsetHeight || 360, viewportHeight - margin * 2);
    const left = Math.max(margin, Math.min(rect.right - width, viewportWidth - width - margin));
    let top = rect.bottom + gap;
    if (top + height > viewportHeight - margin) {
      const above = rect.top - gap - height;
      top = above >= margin ? above : Math.max(margin, viewportHeight - height - margin);
    }
    element.style.left = Math.round(left) + 'px';
    element.style.top = Math.round(top) + 'px';
  }
  function reset() {
    setQuery('');
    setHighlight(0);
  }
  function syncOpen(isOpen: boolean) {
    setOpen(isOpen);
    reset();
    if (!isOpen) return;
    place();
    searchInput.current?.focus();
  }
  function closeSwitcher() {
    const element = popover.current;
    if (element?.matches(':popover-open')) element.hidePopover();
    setOpen(false);
    reset();
    trigger.current?.focus();
  }
  function choose(entry: SwitcherEntry | undefined) {
    if (!entry) return;
    closeSwitcher();
    entry.go();
  }
  useLayoutEffect(() => {
    if (!open) return;
    place();
    searchInput.current?.focus();
  }, [open]);
  useLayoutEffect(() => {
    if (!open || current < 0) return;
    const rows = list.current?.querySelectorAll<HTMLButtonElement>('.pia-tab-switcher-item');
    rows?.[current]?.scrollIntoView({ block: 'nearest' });
  }, [open, current, needle]);
  useEffect(() => {
    if (!open) return;
    const reposition = (event: Event) => {
      if (event.type === 'scroll' && event.target instanceof Node && popover.current?.contains(event.target))
        return;
      place();
    };
    window.addEventListener('resize', reposition);
    window.addEventListener('scroll', reposition, true);
    return () => {
      window.removeEventListener('resize', reposition);
      window.removeEventListener('scroll', reposition, true);
    };
  }, [open]);
  useEffect(() => {
    if (!open) return;
    const onEscape = (event: KeyboardEvent) => {
      if (
        !popover.current?.matches(':popover-open') ||
        !(event.target instanceof Node) ||
        !popover.current.contains(event.target)
      )
        return;
      if (event.key !== 'Escape' || event.isComposing) return;
      event.preventDefault();
      event.stopPropagation();
      if (query) {
        reset();
        searchInput.current?.focus();
      } else closeSwitcher();
    };
    window.addEventListener('keydown', onEscape, true);
    return () => window.removeEventListener('keydown', onEscape, true);
  }, [open, query]);
  useEffect(() => {
    if (highlight > shown.length - 1) setHighlight(0);
  }, [highlight, shown.length]);
  function handleKeyDown(event: ReactKeyboardEvent<HTMLDivElement>) {
    event.stopPropagation();
    if (event.nativeEvent.isComposing) return;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      if (!shown.length) return;
      event.preventDefault();
      const step = event.key === 'ArrowDown' ? 1 : -1;
      setHighlight((index) => {
        const base = Math.min(Math.max(index, 0), shown.length - 1);
        return (base + step + shown.length) % shown.length;
      });
      searchInput.current?.focus();
      return;
    }
    if (event.key === 'Enter' && event.target === searchInput.current) {
      event.preventDefault();
      choose(shown[current]);
    }
  }
  return (
    <>
      <button
        ref={trigger}
        type="button"
        className="pi-icon-button pia-tab-switch"
        aria-label="切换工作台标签"
        title="切换工作台标签"
        aria-haspopup="dialog"
        aria-expanded={open}
        popoverTarget="pia-tab-switcher-popover"
        onClick={() => {
          window.requestAnimationFrame(() => {
            const isOpen = !!popover.current?.matches(':popover-open');
            if (isOpen !== open) syncOpen(isOpen);
          });
        }}
      >
        <Icon name="rounds" size={17} />
      </button>
      <div
        ref={popover}
        id="pia-tab-switcher-popover"
        popover="auto"
        className="pia-tab-switcher-popover"
        role="dialog"
        aria-label="工作台标签切换面板"
        onToggle={(event) => syncOpen(event.currentTarget.matches(':popover-open'))}
        onKeyDown={handleKeyDown}
      >
        <div className="pia-tab-switcher-search">
          <Icon name="search" size={14} />
          <input
            ref={searchInput}
            type="search"
            role="combobox"
            aria-label="搜索工作台标签"
            aria-expanded={open}
            aria-controls="pia-open-views"
            aria-activedescendant={open && current >= 0 ? 'pia-open-view-' + current : undefined}
            placeholder="搜索工作台标签"
            autoComplete="off"
            spellCheck={false}
            value={query}
            onChange={(event) => {
              setQuery(event.target.value);
              setHighlight(0);
            }}
          />
        </div>
        <div
          ref={list}
          id="pia-open-views"
          className="pia-tab-switcher-list"
          role="listbox"
          aria-label="打开的工作台标签"
        >
          {shown.length ? (
            shown.map((entry, index) => {
              const showKind = !entry.status && entry.kindLabel !== entry.label;
              const showMeta = !!entry.status || showKind || entry.selected;
              return (
                <button
                  key={entry.key}
                  id={'pia-open-view-' + index}
                  type="button"
                  role="option"
                  aria-selected={entry.selected}
                  className="pia-tab-switcher-item"
                  data-highlighted={index === current ? 'true' : undefined}
                  onMouseEnter={() => setHighlight(index)}
                  onClick={() => choose(entry)}
                >
                  <Icon name={entry.icon} size={15} />
                  <span className="pia-tab-switcher-text">
                    <span className="pia-tab-switcher-label">{entry.label}</span>
                    {entry.source && <span className="pia-tab-switcher-source">{entry.source}</span>}
                    {showMeta && (
                      <span className="pia-tab-switcher-meta">
                        {entry.status ? (
                          <span className="pia-tab-switcher-status">
                            <i className={'pia-tab-status-dot' + toneClass(entry.tone)} aria-hidden="true" />
                            {entry.status}
                          </span>
                        ) : (
                          showKind && <span className="pia-tab-switcher-kind">{entry.kindLabel}</span>
                        )}
                        {entry.selected && <span className="pia-tab-switcher-current">当前</span>}
                      </span>
                    )}
                  </span>
                </button>
              );
            })
          ) : (
            <p className="pia-tab-switcher-empty" role="status">
              没有匹配的工作台标签
            </p>
          )}
        </div>
      </div>
    </>
  );
}

function Activity({
  snapshot,
  matters,
  feed,
  act,
  expanded,
  filter,
  onToggle,
  onFilter,
  openThread,
  openTask,
}: {
  snapshot: Snapshot;
  matters: Matter[];
  feed: ReturnType<typeof assistantFeed>;
  act: Act;
  expanded: boolean;
  filter: ActivityFilter;
  onToggle: () => void;
  onFilter: (filter: ActivityFilter) => void;
  openThread: (id: string) => void;
  openTask: (id: string) => void;
}) {
  const toggleRef = useRef<HTMLButtonElement>(null);
  const { buckets, active, recent, summary, interrupted, quota } = feed;
  const label = summary || assistantActivity(snapshot) || '暂无动态';
  if (!summary && !expanded)
    return (
      <div className="pia-live-summary" role="status">
        {label}
      </div>
    );

  const parentTitles = new Map(
    matters.flatMap((matter) =>
      matter.tasks.map(
        (task) => [task.id, matter.hint === task.title ? matter.title : matterLabel(matter)] as const,
      ),
    ),
  );
  const recentFilter = filter === 'done' || filter === 'other';
  const currentRows = filter === 'all' ? active : recentFilter ? [] : buckets[filter];
  const recentRows = filter === 'all' ? recent : recentFilter ? buckets[filter] : [];
  const row = (task: Task) => {
    const needsAttention = taskPriority(task, interrupted, quota) === 0;
    const session = snapshot.sessions.find(
      (session) => session.id === task.sessionId && session.taskId === task.id,
    );
    const recovery = taskRecovery(task, session);
    const summary = task.pending.find((p) => p.kind === 'question')?.title || taskSummary(task);
    const parent = parentTitles.get(task.id) || task.topic;
    const context = [parent !== task.title ? parent : '', summary].filter(Boolean).join(' · ');
    const sessionAvailable = snapshot.sessions.some(
      (session) => session.id === task.sessionId && session.taskId === task.id,
    );
    return (
      <li
        key={task.id}
        data-task-id={task.id}
        data-attention={needsAttention || undefined}
        data-recovery={!!recovery || undefined}
      >
        <button
          className="pia-activity-main"
          aria-label={'从动态打开任务 ' + task.title}
          title={context || task.title}
          onClick={() => (sessionAvailable ? openThread(task.id) : openTask(task.id))}
        >
          <span>
            <b>{task.title}</b>
            {context && <small>{context}</small>}
          </span>
          <span className="pia-activity-meta">
            {recovery ? (
              <em>{recovery.label}</em>
            ) : interrupted.has(task.sessionId) && needsAttention ? (
              <em>已中断</em>
            ) : (
              <TaskStatus task={task} />
            )}
            <small title={taskDate(task.updated)}>{matterRelativeTime(task.updated)}</small>
          </span>
        </button>
        <button
          className="pia-activity-details"
          aria-label={'查看动态详情 ' + task.title}
          title="查看详情"
          onClick={() => openTask(task.id)}
        >
          ›
        </button>
        {recovery && (
          <div className="pia-activity-recovery">
            <p className="pia-recovery-note">{recovery.next}</p>
            {recovery.operation &&
              desktopPrefs(snapshot.settings).assistantEnabled &&
              recoveryOperationAllowed(task, session, recovery.operation) && (
                <RecoveryOperationButton
                  task={task}
                  session={session}
                  operation={recovery.operation}
                  act={act}
                />
              )}
          </div>
        )}
      </li>
    );
  };
  return (
    <div className="pia-live-summary" data-expanded={expanded}>
      <button
        className="pia-live-toggle"
        ref={toggleRef}
        aria-label="任务动态"
        aria-expanded={expanded}
        title={label}
        onClick={onToggle}
      >
        {active.length > 0 && (
          <span className={'pi-status-dot ' + (buckets.attention.length ? 'is-warning' : 'is-running')} />
        )}
        <span role="status" className="pia-live-label">
          {label}
        </span>
        <span aria-hidden="true">{expanded ? '⌃' : '⌄'}</span>
      </button>
      {expanded && (
        <div className="pia-activity-list">
          <div className="pia-activity-toolbar">
            <div className="pia-activity-filters" role="group" aria-label="筛选任务动态">
              <button aria-pressed={filter === 'all'} onClick={() => onFilter('all')}>
                全部
              </button>
              {activityStatuses
                .filter(({ key }) => buckets[key].length || filter === key)
                .map(({ key, label }) => (
                  <button key={key} aria-pressed={filter === key} onClick={() => onFilter(key)}>
                    {label} {buckets[key].length}
                  </button>
                ))}
            </div>
            <button
              className="pia-link pia-activity-back"
              onClick={() => {
                onToggle();
                toggleRef.current?.focus({ preventScroll: true });
              }}
            >
              全部事项
            </button>
          </div>
          {!!currentRows.length && <ul aria-label="当前动态">{currentRows.map(row)}</ul>}
          {!!recentRows.length && (
            <>
              <span className="pia-recent">最近更新</span>
              <ul aria-label="最近更新">{recentRows.map(row)}</ul>
            </>
          )}
          {!currentRows.length && !recentRows.length && (
            <p className="pia-activity-empty">暂无此状态的任务</p>
          )}
        </div>
      )}
    </div>
  );
}

function DeskBody({
  visible,
  children,
  positionKey,
  positions,
  locating,
}: {
  visible: boolean;
  children: ReactNode;
  positionKey: string;
  positions: Map<string, number>;
  locating?: boolean;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const pending = useRef<number | undefined>(undefined);
  useLayoutEffect(() => {
    if (!visible || !ref.current || !content.current) return;
    const body = ref.current;
    let layoutHidden = !body.clientHeight;
    pending.current = positions.get(positionKey) ?? 0;
    function restore() {
      if (!body.clientHeight) {
        layoutHidden = true;
        return;
      }
      if (layoutHidden && pending.current === undefined) pending.current = positions.get(positionKey) ?? 0;
      layoutHidden = false;
      if (pending.current === undefined) return;
      const target = pending.current;
      body.scrollTop = target;
      if (Math.abs(body.scrollTop - target) < 1) pending.current = undefined;
    }
    restore();
    // Version bodies are loaded asynchronously. Wait for their real height before restoring.
    const observer = new ResizeObserver(restore);
    observer.observe(body);
    observer.observe(content.current);
    return () => observer.disconnect();
  }, [visible, positionKey, positions]);
  useLayoutEffect(() => {
    if (locating) pending.current = undefined;
  }, [locating, visible, positionKey]);
  const stopRestore = () => {
    pending.current = undefined;
  };
  return (
    <div
      ref={ref}
      className="pia-body"
      hidden={!visible}
      onWheel={stopRestore}
      onPointerDown={stopRestore}
      onTouchStart={stopRestore}
      onKeyDown={stopRestore}
      onScroll={(event) => {
        if (visible && event.currentTarget.clientHeight && pending.current === undefined) {
          positions.set(positionKey, event.currentTarget.scrollTop);
        }
      }}
    >
      <div ref={content}>{children}</div>
    </div>
  );
}

export function AssistantPanel({
  onDraft,
  snapshot,
  feed,
  inspectActivity,
  renderThread,
  inspectThreadId,
  onThreadChange,
  act,
  onClose,
  onNewMatter,
  onManageModels,
  onSelectSession,
  onQuoteTask,
  onQuoteMatter,
  onLocateFile,
  onLocateReport,
  canLocateReport,
  onLocateDelivery,
  inspectTaskId,
  inspectFile,
  inspectVersion,
  locateMatter,
  projects,
  onEditMatter,
}: PanelProps) {
  const prefs = desktopPrefs(snapshot.settings);
  const [, refreshDay] = useState(0);
  useEffect(() => {
    const refresh = () => refreshDay((t) => t + 1);
    const timer = window.setInterval(refresh, 60000);
    window.addEventListener('focus', refresh);
    return () => {
      clearInterval(timer);
      window.removeEventListener('focus', refresh);
    };
  }, []);
  const [materialStars, setMaterialStars] = useState(() => ({
    owner: snapshot.assistantId,
    keys: loadMaterialStars(window.localStorage, snapshot.assistantId),
  }));
  useEffect(() => {
    if (materialStars.owner !== snapshot.assistantId) {
      setMaterialStars({
        owner: snapshot.assistantId,
        keys: loadMaterialStars(window.localStorage, snapshot.assistantId),
      });
    }
  }, [snapshot.assistantId, materialStars.owner]);
  const stars = materialStars.owner === snapshot.assistantId ? materialStars.keys : new Set<string>();
  function toggleMaterialStar(changed: string[]) {
    const owner = snapshot.assistantId;
    if (!owner) return;
    setMaterialStars((previous) => {
      const keys = new Set(
        previous.owner === owner ? previous.keys : loadMaterialStars(window.localStorage, owner),
      );
      for (const key of changed) {
        if (keys.has(key)) keys.delete(key);
        else keys.add(key);
      }
      saveMaterialStars(window.localStorage, owner, keys);
      return { owner, keys };
    });
  }

  const [memory] = useState(() => rememberAssistant(snapshot.assistantId));
  const [desk, setDesk] = useState<DeskState>(() => memory.desk);
  const [libraryOpen, setLibraryOpen] = useState(false);
  const libraryEntry = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    setLibraryOpen(false);
  }, [snapshot.assistantId]);
  function closeLibrary(restoreFocus = true) {
    setLibraryOpen(false);
    if (restoreFocus) requestAnimationFrame(() => libraryEntry.current?.focus({ preventScroll: true }));
  }
  useEffect(() => {
    if (!libraryOpen) return;
    // The trigger is hidden while the library is open. Move focus into the library so
    // keyboard and screen-reader users do not restart Tab navigation at the page top.
    document.querySelector<HTMLButtonElement>('.pim-library-back')?.focus({ preventScroll: true });
    function onLibraryEscape(event: KeyboardEvent) {
      if (event.key !== 'Escape' || event.isComposing) return;
      event.preventDefault();
      event.stopPropagation();
      closeLibrary();
    }
    window.addEventListener('keydown', onLibraryEscape, true);
    return () => window.removeEventListener('keydown', onLibraryEscape, true);
  }, [libraryOpen]);
  const [search, setSearch] = useState(() => memory.search);
  const [searchOpen, setSearchOpen] = useState(() => memory.searchOpen);
  const [activityOpen, setActivityOpen] = useState(() => memory.activityOpen);
  const [activityFilter, setActivityFilter] = useState(() => memory.activityFilter);
  const [matterViewOpen, setMatterViewOpen] = useState(false);
  const [matterFilter, setMatterFilter] = useState<MatterFilter>('all');
  const [matterSort, setMatterSort] = useState<MatterSort>('priority');
  const [matterGroupFolds, setMatterGroupFolds] = useState(() => memory.matterGroupFolds);
  const [foldSignal, setFoldSignal] = useState<{ version: number; expanded: boolean }>();
  const activityFocused = activityOpen && !searchOpen;
  function closeActivity() {
    setActivityOpen(false);
    setActivityFilter('all');
  }
  const [located, setLocated] = useState<{ key: string; version: number }>();
  const searchButton = useRef<HTMLButtonElement>(null);
  const searchInput = useRef<HTMLInputElement>(null);
  const focusSearch = useRef(false);
  const fileTabs = useRef<HTMLDivElement>(null);
  // Keep relative timestamps accurate while the desktop is open and idle.
  const [, tick] = useState(0);
  useEffect(() => {
    if (desk.active !== HOME) return;
    const timer = setInterval(() => {
      if (!document.hidden) tick((n) => n + 1);
    }, 60000);
    return () => clearInterval(timer);
  }, [desk.active]);
  useLayoutEffect(() => {
    memory.desk = desk;
    memory.search = search;
    memory.searchOpen = searchOpen;
    memory.activityOpen = activityOpen;
    memory.activityFilter = activityFilter;
  }, [memory, desk, search, searchOpen, activityOpen, activityFilter]);
  useLayoutEffect(() => {
    if (focusSearch.current) {
      (searchOpen ? searchInput.current : searchButton.current)?.focus();
      focusSearch.current = false;
    }
  }, [searchOpen]);
  useLayoutEffect(() => {
    const strip = fileTabs.current;
    const active = strip?.querySelector<HTMLElement>('.pia-delivery-tab[data-active="true"]');
    if (!strip || !active) return;
    const bounds = strip.getBoundingClientRect();
    const tab = active.getBoundingClientRect();
    if (tab.right > bounds.right) strip.scrollLeft += tab.right - bounds.right;
    if (tab.left < bounds.left) strip.scrollLeft -= bounds.left - tab.left;
  }, [desk.active, desk.files]);
  function toggleSearch() {
    focusSearch.current = true;
    if (searchOpen) {
      setSearch('');
      memory.searchFolds.clear();
    } else {
      memory.searchFolds = new Map(memory.matterFolds);
    }
    setSearchOpen(!searchOpen);
  }
  const selected = snapshot.tasks.find((task) => task.id === desk.detailId);
  const threads = desk.threads.flatMap((id) => {
    const task = snapshot.tasks.find((t) => t.id === id);
    return task && snapshot.sessions.some((s) => s.id === task.sessionId && s.taskId === task.id)
      ? [task]
      : [];
  });
  const thread = threads.find((t) => threadKey(t.id) === desk.active);
  useLayoutEffect(() => {
    onThreadChange(thread?.sessionId);
    return () => onThreadChange(undefined);
  }, [onThreadChange, thread?.sessionId]);
  useEffect(() => {
    if (threads.length === desk.threads.length) return;
    const keys = new Set(threads.map((t) => threadKey(t.id)));
    setDesk((current) => {
      const keep = (id: string) => !id.startsWith('thread:') || keys.has(id);
      const recent = current.recent.filter(keep);
      return {
        ...current,
        threads: current.threads.filter((id) => keys.has(threadKey(id))),
        recent,
        active: keep(current.active) ? current.active : (recent.at(-1) ?? HOME),
      };
    });
  }, [snapshot.tasks, snapshot.sessions, desk.threads]);
  const { interrupted, quota } = feed;
  const matterPriority = (matter: Matter) =>
    matter.tasks.length ? Math.min(...matter.tasks.map((task) => taskPriority(task, interrupted, quota))) : 2;
  const matters = groupTasksByMatter(snapshot.tasks, snapshot.matters).sort(
    (a, b) =>
      Number(!!b.record?.pinned) - Number(!!a.record?.pinned) ||
      (matterSort === 'updated'
        ? b.updated - a.updated
        : matterSort === 'created'
          ? matterCreatedAt(b) - matterCreatedAt(a)
          : matterPriority(a) - matterPriority(b)),
  );
  const selectedMatter = matters.find((matter) => matter.key === desk.matterKey);
  const displayed = matters.filter(
    (matter) =>
      matterMatchesSearch(matter, search) && matterMatchesFilter(matter, matterFilter, snapshot.sessions),
  );
  // Grouped view is only the default priority list of all matters; search, filters and other
  // sorts temporarily show the original flat rows without changing the remembered group folds.
  const matterGroupOf = (matter: Matter): MatterGroupKey =>
    matter.record?.pinned ? 'pinned' : matterPriority(matter) <= 1 ? 'active' : 'idle';
  const matterGrouped = matterSort === 'priority' && matterFilter === 'all' && !searchOpen;
  useLayoutEffect(() => {
    memory.matterGroupFolds = matterGroupFolds;
  }, [memory, matterGroupFolds]);
  function toggleMatterGroup(key: MatterGroupKey) {
    setMatterGroupFolds((current) => {
      const next = new Map(current);
      next.set(key, !(current.get(key) ?? true));
      return next;
    });
  }
  function expandMatterGroupOf(matter: Matter) {
    const key = matterGroupOf(matter);
    setMatterGroupFolds((current) => {
      if ((current.get(key) ?? true) !== false) return current;
      const next = new Map(current);
      next.set(key, true);
      return next;
    });
  }
  function clearMatterView() {
    setSearch('');
    setMatterFilter('all');
    setMatterSort('priority');
  }
  function setAllMatterFolds(expanded: boolean) {
    // Only the active fold map: searching keeps its own folds so leaving search restores normal folds.
    const folds = searchOpen ? memory.searchFolds : memory.matterFolds;
    for (const matter of displayed) {
      const current = folds.get(matter.key);
      folds.set(matter.key, {
        expanded,
        completedOpen: current?.completedOpen ?? false,
        materialsOpen: current?.materialsOpen ?? true,
      });
    }
    // 全部展开 also reveals every matter group; 全部收起 only folds the cards themselves.
    if (expanded) {
      setMatterGroupFolds((current) => {
        const next = new Map(current);
        for (const group of matterGroupDefs) next.set(group.key, true);
        return next;
      });
    }
    setFoldSignal((current) => ({ version: (current?.version ?? 0) + 1, expanded }));
  }
  useEffect(() => {
    if (!locateMatter) return;
    const locationKey = JSON.stringify([locateMatter.id, locateMatter.version]);
    if (memory.located === locationKey) return;
    const target =
      matters.find((matter) => matter.record?.id === locateMatter.id) ??
      matters.find((matter) => matter.id === locateMatter.id);
    if (!target) return;
    memory.located = locationKey;
    closeActivity();
    closeLibrary(false);
    setDesk((current) => activate(current, HOME));
    if (
      !matterMatchesSearch(target, search) ||
      !matterMatchesFilter(target, matterFilter, snapshot.sessions)
    ) {
      setSearch('');
      setSearchOpen(false);
      memory.searchFolds.clear();
      clearMatterView();
    }
    // A located matter must be reachable even when its group was folded.
    expandMatterGroupOf(target);
    setLocated({ key: target.key, version: locateMatter.version });
  }, [locateMatter, matters, memory, search, matterFilter, snapshot.sessions]);
  useEffect(() => {
    if (!located) return;
    const timeout = window.setTimeout(() => setLocated(undefined), 1800);
    return () => window.clearTimeout(timeout);
  }, [located]);
  function openHome() {
    setDesk((current) => activate(current, HOME));
    if (libraryOpen) closeLibrary();
  }
  function openLibrary() {
    setDesk((current) => activate(current, HOME));
    setLibraryOpen(true);
  }
  function openMatter(key: string, materialsOnly = false) {
    setDesk((current) => activate({ ...current, matterKey: key, materialsOnly }, MATTER_DETAIL));
  }
  function openTask(id: string, returnMatterKey?: string) {
    setDesk((current) =>
      activate({ ...current, detailId: id, taskReturnMatterKey: returnMatterKey }, DETAIL),
    );
  }
  function openThread(id: string) {
    setDesk((current) =>
      activate(
        current.threads.includes(id) ? current : { ...current, threads: [...current.threads, id] },
        threadKey(id),
      ),
    );
  }
  async function updateMatter(matter: Matter, patch: MatterPatch) {
    if (!snapshot.assistantId) throw Error('找不到当前助理。');
    await window.friendPi.act({ type: 'updateMatter', id: snapshot.assistantId, matterId: matter.id, patch });
  }
  function openReference(
    reference: TaskFileRef,
    returnTaskId?: string,
    returnMatterKey?: string,
    returnMaterialsOnly?: boolean,
    returnLibrary?: boolean,
  ) {
    const task = snapshot.tasks.find((item) => item.id === reference.taskId);
    const resolved = task && resolveTaskFile(task, reference);
    const ref = deliveryRef(reference.taskId, resolved || reference);
    const id = deliveryTabId(ref);
    setDesk((current) => {
      const existing = current.files.find((item) => item.id === id);
      const tab: OpenDeliveryTab = {
        id,
        ref,
        returnTaskId,
        returnMatterKey,
        returnMaterialsOnly:
          returnMaterialsOnly ?? (current.matterKey === returnMatterKey && current.materialsOnly),
        returnLibrary: returnLibrary || undefined,
        compareKey:
          existing && deliveryRefKey(existing.ref) === deliveryRefKey(ref) ? existing.compareKey : undefined,
      };
      const recentFile = [...current.recent]
        .reverse()
        .find((pane) => current.files.some((item) => item.id === pane));
      const reuse = existing?.id || (!prefs.separateFiles ? recentFile : undefined);
      const files = reuse
        ? current.files.map((item) => (item.id === reuse ? tab : item))
        : [...current.files, tab];
      const recent = reuse && reuse !== id ? current.recent.filter((pane) => pane !== reuse) : current.recent;
      return activate({ ...current, files, recent }, id);
    });
  }
  function openFile(
    task: Task,
    file: TaskFile,
    returnTaskId?: string,
    returnMatterKey?: string,
    returnLibrary?: boolean,
  ) {
    openReference(deliveryRef(task.id, file), returnTaskId, returnMatterKey, undefined, returnLibrary);
  }
  function selectVersion(tabId: string, task: Task, file: TaskFile) {
    const ref = deliveryRef(task.id, file);
    if (deliveryTabId(ref) !== tabId) {
      const previous = desk.files.find((tab) => tab.id === tabId);
      openReference(
        ref,
        previous?.returnTaskId,
        previous?.returnMatterKey,
        previous?.returnMaterialsOnly,
        previous?.returnLibrary,
      );
      return;
    }
    setDesk((current) => ({
      ...current,
      files: current.files.map((tab) => (tab.id === tabId ? { ...tab, ref, compareKey: undefined } : tab)),
    }));
  }
  function setComparison(tabId: string, compareKey?: string) {
    setDesk((current) => ({
      ...current,
      files: current.files.map((tab) => (tab.id === tabId ? { ...tab, compareKey } : tab)),
    }));
  }
  function closeTab(id: string) {
    setDesk((current) => {
      const files = current.files.filter((tab) => tab.id !== id);
      const recent = current.recent.filter((pane) => pane !== id);
      return {
        ...current,
        threads: current.threads.filter((key) => threadKey(key) !== id),
        files,
        recent,
        active: current.active === id ? recent.at(-1) || HOME : current.active,
      };
    });
  }
  useEffect(() => {
    const inspected =
      inspectVersion !== undefined
        ? 'version:' + inspectVersion
        : JSON.stringify([inspectTaskId, inspectFile && deliveryRefKey(inspectFile)]);
    if (memory.inspected === inspected) return;
    memory.inspected = inspected;
    if (inspectFile) openReference(inspectFile);
    else if (inspectThreadId) openThread(inspectThreadId);
    else if (inspectTaskId) openTask(inspectTaskId);
    else {
      openHome();
      if (inspectActivity) {
        setActivityOpen(true);
        setActivityFilter('all');
        setSearchOpen(false);
        setSearch('');
        memory.searchFolds.clear();
      }
    }
  }, [inspectVersion, inspectTaskId, inspectFile, inspectThreadId, inspectActivity, memory]);
  useEffect(() => {
    // Resolve a latest-file request once, so new deliveries cannot move an open tab.
    setDesk((current) => {
      let changed = false;
      const files = current.files.map((tab) => {
        if (tab.ref.at !== undefined) return tab;
        const task = snapshot.tasks.find((item) => item.id === tab.ref.taskId);
        const file = task && resolveTaskFile(task, tab.ref);
        if (!file) return tab;
        changed = true;
        return { ...tab, ref: deliveryRef(tab.ref.taskId, file) };
      });
      return changed ? { ...current, files } : current;
    });
  }, [snapshot.tasks]);
  function quoteTask(task: Task, file?: TaskFile) {
    onQuoteTask(task, file);
    if (window.matchMedia('(max-width: 950px)').matches) onClose();
  }
  function quoteMatter(id: string, tasks: Task[]) {
    onQuoteMatter?.(id, tasks);
    if (window.matchMedia('(max-width: 950px)').matches) onClose();
  }
  function memoryForFile(task: Task, file: TaskFile) {
    const key = JSON.stringify([task.id, fileKey(file)]);
    const previous = memory.previewModes.get(key);
    if (previous) return previous;
    const mode = {};
    memory.previewModes.set(key, mode);
    return mode;
  }
  function renderMatterCard(matter: Matter, groupDescriptionId?: string) {
    return (
      <MatterCard
        key={JSON.stringify([matter.key, searchOpen])}
        matter={matter}
        sessions={snapshot.sessions}
        visible={desk.active === HOME && !activityFocused}
        search={search}
        groupDescriptionId={groupDescriptionId}
        onOpenTask={(task) => openTask(task.id)}
        onThread={(task) => openThread(task.id)}
        onLocateReport={onLocateReport}
        canLocateReport={canLocateReport}
        onOpenFile={openFile}
        onQuoteTask={quoteTask}
        onQuoteMatter={onQuoteMatter ? quoteMatter : undefined}
        folds={searchOpen ? memory.searchFolds : memory.matterFolds}
        locationVersion={located?.key === matter.key && desk.active === HOME ? located.version : undefined}
        foldSignal={foldSignal}
        onDetail={() => openMatter(matter.key)}
        onEdit={() => onEditMatter(matterRecord(matter, projects))}
        onMaterials={() => {
          memory.matterTabs.set(matter.id, 'material');
          setDesk((current) =>
            activate(
              {
                ...current,
                matterKey: matter.key,
                materialsOnly: true,
                materialVisit: (current.materialVisit ?? 0) + 1,
              },
              MATTER_DETAIL,
            ),
          );
        }}
        onPin={() => updateMatter(matter, { pinned: !matter.record?.pinned })}
      />
    );
  }
  const configTabOpen = desk.recent.includes(CONFIG);
  const tempTabsOpen = configTabOpen || threads.length > 0 || desk.files.length > 0;
  function taskSwitcherSource(task: Task) {
    const matter = snapshot.matters?.find((item) => item.id === task.matterId);
    return [matter?.title ?? task.topic, taskDate(task.created)].filter(Boolean).join(' · ');
  }
  function tabSwitcherEntries(): SwitcherEntry[] {
    const entries: SwitcherEntry[] = [
      {
        key: HOME,
        kindLabel: '工作台',
        label: '助理工作台',
        icon: 'smart',
        selected: desk.active === HOME || desk.active === DETAIL || desk.active === MATTER_DETAIL,
        go: openHome,
      },
    ];
    if (configTabOpen) {
      entries.push({
        key: CONFIG,
        kindLabel: '设置',
        label: '设置',
        icon: 'settings',
        selected: desk.active === CONFIG,
        go: () => setDesk((current) => activate(current, CONFIG)),
      });
    }
    for (const task of threads) {
      const session = snapshot.sessions.find((item) => item.id === task.sessionId);
      const state = matterTaskState(task, session);
      const id = threadKey(task.id);
      entries.push({
        key: id,
        kindLabel: '任务',
        label: task.title,
        icon: 'chat',
        source: taskSwitcherSource(task),
        status: state.label,
        tone: state.tone,
        selected: desk.active === id,
        go: () => openThread(task.id),
      });
    }
    for (const tab of desk.files) {
      const task = snapshot.tasks.find((item) => item.id === tab.ref.taskId);
      entries.push({
        key: tab.id,
        kindLabel: '交付',
        label: deliveryTabTitle(task, tab.ref),
        icon: 'file',
        source: [task?.title, tab.ref.path].filter(Boolean).join(' · '),
        selected: desk.active === tab.id,
        go: () => setDesk((current) => activate(current, tab.id)),
      });
    }
    const labels = new Map<string, number>();
    for (const entry of entries) labels.set(entry.label, (labels.get(entry.label) ?? 0) + 1);
    const sources = new Map<string, number>();
    for (const entry of entries) {
      if (labels.get(entry.label)! <= 1) continue;
      const sourceKey = entry.label + '\u0000' + (entry.source ?? '');
      sources.set(sourceKey, (sources.get(sourceKey) ?? 0) + 1);
    }
    const seen = new Map<string, number>();
    return entries.map((entry) => {
      if (labels.get(entry.label)! <= 1) return { ...entry, source: undefined };
      const base = entry.source || entry.kindLabel;
      const sourceKey = entry.label + '\u0000' + (entry.source ?? '');
      if ((sources.get(sourceKey) ?? 0) <= 1) return { ...entry, source: base };
      const order = (seen.get(sourceKey) ?? 0) + 1;
      seen.set(sourceKey, order);
      return { ...entry, source: base + ' · ' + order };
    });
  }
  return (
    <section className="pia-panel" aria-label="我的事项">
      <header className="pia-header">
        <nav className="pia-workspace-tabs" aria-label="工作台标签">
          <button
            aria-label="我的事项"
            className="pia-home-tab"
            aria-pressed={desk.active === HOME || desk.active === DETAIL || desk.active === MATTER_DETAIL}
            onClick={openHome}
          >
            <Icon name="smart" size={16} />
            助理工作台
          </button>
          <div className="pia-file-tabs" ref={fileTabs}>
            {desk.recent.includes(CONFIG) && (
              <div className="pia-delivery-tab pia-config-tab" data-active={desk.active === CONFIG}>
                <button
                  className="pia-tab-label"
                  aria-label="切换到助理设置"
                  aria-pressed={desk.active === CONFIG}
                  onClick={() => setDesk((current) => activate(current, CONFIG))}
                >
                  <Icon name="settings" size={15} />
                  <span>设置</span>
                </button>
                <button
                  className="pia-tab-dismiss"
                  aria-label="关闭助理设置"
                  onClick={() => closeTab(CONFIG)}
                >
                  ×
                </button>
              </div>
            )}
            {threads.map((task) => {
              const id = threadKey(task.id);
              const session = snapshot.sessions.find((item) => item.id === task.sessionId);
              const state = matterTaskState(task, session);
              return (
                <div key={id} className="pia-delivery-tab pia-thread-tab" data-active={desk.active === id}>
                  <button
                    className="pia-tab-label"
                    aria-pressed={desk.active === id}
                    title={task.title + ' · ' + state.label}
                    aria-label={'切换到任务对话 ' + task.title}
                    onClick={() => openThread(task.id)}
                  >
                    <Icon name="chat" size={15} />
                    <span>{task.title}</span>
                    <i
                      className={'pia-tab-status-dot' + toneClass(state.tone)}
                      aria-hidden="true"
                      title={state.label}
                    />
                  </button>
                  <button
                    className="pia-tab-dismiss"
                    title="关闭任务标签"
                    aria-label={'关闭任务标签 ' + task.title}
                    onClick={() => closeTab(id)}
                  >
                    ×
                  </button>
                </div>
              );
            })}
            {desk.files.map((tab) => {
              const task = snapshot.tasks.find((item) => item.id === tab.ref.taskId);
              const title = deliveryTabTitle(task, tab.ref);
              return (
                <div key={tab.id} className="pia-delivery-tab" data-active={desk.active === tab.id}>
                  <button
                    className="pia-tab-label"
                    aria-pressed={desk.active === tab.id}
                    title={(task ? task.title + ' · ' : '') + tab.ref.path}
                    onClick={() => setDesk((current) => activate(current, tab.id))}
                  >
                    <Icon name="file" size={14} />
                    <span>{title}</span>
                  </button>
                  <button
                    className="pia-tab-dismiss"
                    aria-label={'关闭资料标签 ' + title}
                    title="关闭资料标签"
                    onClick={() => closeTab(tab.id)}
                  >
                    ×
                  </button>
                </div>
              );
            })}
          </div>
          {tempTabsOpen && <TabSwitcher entries={tabSwitcherEntries()} />}
        </nav>
        <button
          className="pi-icon-button"
          aria-label="助理设置"
          title="助理设置"
          onClick={() => setDesk((current) => activate(current, CONFIG))}
        >
          <Icon name="settings" size={17} />
        </button>
        <button
          className="pi-icon-button pia-close"
          onClick={onClose}
          aria-label="关闭我的事项"
          title="关闭我的事项"
        >
          <Icon name="workbench" size={18} />
        </button>
      </header>
      {desk.active === CONFIG && (
        <DeskBody visible positionKey={CONFIG} positions={memory.positions}>
          <AssistantSettings
            snapshot={snapshot}
            act={act}
            manage={onManageModels}
          />
        </DeskBody>
      )}
      {thread && (
        <section aria-label={'任务对话 ' + thread.title} key={thread.sessionId} className="pia-task-thread">
          <div className="pia-thread-tools">
            <TaskStatus task={thread} />
            <span className="pia-thread-owner">
              {thread.takeover ? '你已接管' : thread.status === 'cancelled' ? '已取消托管' : '助理托管'}
            </span>
            <button title="打开任务详情" onClick={() => openTask(thread.id)}>
              <Icon name="rounds" size={15} />
              详情
            </button>
            <button aria-label="引用此任务" title="在助理中引用此任务" onClick={() => quoteTask(thread)}>
              <Icon name="reply" size={15} />
            </button>
            <button
              aria-label="在主区域打开任务"
              title="在主区域打开任务"
              onClick={() => onSelectSession(thread.sessionId)}
            >
              <Icon name="forward" size={16} />
            </button>
          </div>
          {renderThread(thread)}
        </section>
      )}
      <DeskBody
        visible={desk.active === HOME}
        positionKey={
          libraryOpen
            ? JSON.stringify([HOME, 'library'])
            : JSON.stringify([
                HOME,
                searchOpen ? 'search' : activityFocused ? 'activity' : 'matters',
                searchOpen ? search : '',
              ])
        }
        positions={memory.positions}
        locating={located !== undefined && !libraryOpen}
      >
        <div className="pia-home-content" hidden={libraryOpen}>
          {!libraryOpen && !searchOpen && !activityFocused && (
            <>
              {snapshot.assistantId && (
                <DoroToday
                  day={doroDay(snapshot.tasks)}
                  onOpen={openTask}
                  onDraft={onDraft}
                />
              )}
              {snapshot.assistantId && <Secretary key={snapshot.assistantId} ownerId={snapshot.assistantId} onSelectSession={onSelectSession} />}
              {snapshot.assistantId && snapshot.doroBrief && (
                <DoroBriefResult
                  ownerId={snapshot.assistantId}
                  brief={snapshot.doroBrief}
                  onOpen={openTask}
                />
              )}
            </>
          )}
          <div className="pia-matters-heading">
            <h2>我的事项</h2>
            {searchOpen && (
              <span className="pia-total pia-search-hits" role="status">
                命中 {displayed.length} 个事项
              </span>
            )}
            {matters.length > 0 && (
              <span className="pia-total">
                {matters.length} 个事项 · {snapshot.tasks.length} 个任务
              </span>
            )}
            <div className="pia-matters-actions">
              <button
                ref={libraryEntry}
                className="pi-icon-button pia-library-entry"
                aria-label="打开资料库"
                title="打开资料库"
                onClick={openLibrary}
              >
                <Icon name="folder" size={17} />
              </button>
              <button
                ref={searchButton}
                className="pi-icon-button"
                aria-label="打开事项搜索"
                aria-expanded={searchOpen}
                title="搜索事项"
                onClick={toggleSearch}
              >
                <Icon name="search" size={17} />
              </button>
              <button
                className="pi-icon-button"
                aria-label="事项视图"
                aria-expanded={matterViewOpen}
                aria-controls="pia-matter-view"
                title="事项视图"
                onClick={() => setMatterViewOpen((open) => !open)}
              >
                <Icon name="eye" size={17} />
              </button>
              <button className="pi-icon-button" aria-label="新建事项" title="新建事项" onClick={onNewMatter}>
                <Icon name="plus" size={17} />
              </button>
            </div>
          </div>
          {(matterFilter !== 'all' || matterSort !== 'priority') && (
            <div className="pia-matter-view-active" role="status">
              <span>
                {matterFilter !== 'all' && '筛选：' + matterFilterText(matterFilter)}
                {matterFilter !== 'all' && matterSort !== 'priority' && ' · '}
                {matterSort !== 'priority' && '排序：' + matterSortText(matterSort)}
                {' · '}
                {displayed.length} 个事项
              </span>
              <button type="button" className="pia-link" onClick={clearMatterView}>
                清除筛选
              </button>
            </div>
          )}
          {matterViewOpen && (
            <div className="pia-matter-view" id="pia-matter-view" role="group" aria-label="事项视图控件">
              <label className="pia-matter-view-field">
                <span>筛选</span>
                <select
                  aria-label="筛选事项"
                  value={matterFilter}
                  onChange={(event) => setMatterFilter(event.target.value as MatterFilter)}
                >
                  {matterFilters.map((item) => (
                    <option key={item.key} value={item.key}>
                      {item.label}
                    </option>
                  ))}
                </select>
              </label>
              <label className="pia-matter-view-field">
                <span>排序</span>
                <select
                  aria-label="事项排序"
                  value={matterSort}
                  onChange={(event) => setMatterSort(event.target.value as MatterSort)}
                >
                  {matterSorts.map((item) => (
                    <option key={item.key} value={item.key}>
                      {item.label}
                    </option>
                  ))}
                </select>
              </label>
              <div className="pia-matter-view-folds">
                <button type="button" disabled={!displayed.length} onClick={() => setAllMatterFolds(false)}>
                  全部收起
                </button>
                <button type="button" disabled={!displayed.length} onClick={() => setAllMatterFolds(true)}>
                  全部展开
                </button>
              </div>
            </div>
          )}
          {!searchOpen && (
            <Activity
              snapshot={snapshot}
              matters={matters}
              feed={feed}
              act={act}
              expanded={activityFocused}
              filter={activityFilter}
              onToggle={() => (activityFocused ? closeActivity() : setActivityOpen(true))}
              onFilter={setActivityFilter}
              openThread={openThread}
              openTask={openTask}
            />
          )}
          {searchOpen && (
            <div className="pia-search">
              <Icon name="search" size={15} />
              <input
                ref={searchInput}
                aria-label="搜索事项"
                type="search"
                placeholder="搜索事项、目标、项目或文件"
                value={search}
                onChange={(event) => setSearch(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Escape' && !event.nativeEvent.isComposing) {
                    event.preventDefault();
                    event.stopPropagation();
                    // First Escape clears the query; a second Escape leaves search.
                    if (search) setSearch('');
                    else toggleSearch();
                  }
                }}
              />
              <button
                className="pi-icon-button"
                aria-label="清空事项搜索"
                title="取消搜索"
                onClick={toggleSearch}
              >
                ×
              </button>
            </div>
          )}
          <div hidden={activityFocused}>
            {matterGrouped
              ? matterGroupDefs.flatMap((group) => {
                  const items = displayed.filter((matter) => matterGroupOf(matter) === group.key);
                  if (!items.length) return [];
                  const expanded = matterGroupFolds.get(group.key) ?? true;
                  const groupButtonId = 'matter-group-' + group.key;
                  return [
                    <button
                      key={'group-' + group.key}
                      type="button"
                      id={groupButtonId}
                      className="pia-matter-group-toggle"
                      data-group={group.key}
                      aria-label={group.label}
                      aria-expanded={expanded}
                      onClick={() => toggleMatterGroup(group.key)}
                    >
                      <span className="pia-matter-group-title">{group.label}</span>
                      <span className="pia-matter-group-count">{items.length}</span>
                      <span className="pia-matter-group-chevron" aria-hidden="true">
                        ›
                      </span>
                    </button>,
                    ...(expanded ? items.map((matter) => renderMatterCard(matter, groupButtonId)) : []),
                  ];
                })
              : displayed.map((matter) => renderMatterCard(matter))}
            {!displayed.length &&
              (matterFilter !== 'all' ? (
                <div className="pia-empty-state">
                  <Icon name="rounds" size={35} />
                  <strong>没有符合筛选条件的事项</strong>
                  <p>
                    当前条件：{matterFilterText(matterFilter)}
                    {search.trim() && ' · 搜索「' + search.trim() + '」'}。
                  </p>
                  <button type="button" className="pia-link" onClick={clearMatterView}>
                    显示全部事项
                  </button>
                </div>
              ) : search.trim() ? (
                <div className="pia-empty-state">
                  <strong>未找到匹配的事项</strong>
                </div>
              ) : (
                !assistantActivity(snapshot) && (
                  <div className="pia-empty-state">
                    <Icon name="rounds" size={35} />
                    <strong>还没有事项</strong>
                    <p>新建事项，或在助理对话中交代任务，在这里查看进展及交付文件。</p>
                  </div>
                )
              ))}
          </div>
        </div>
        {libraryOpen && (
          <BunnyLibrary
            sources={matters.map((matter) => ({
              record: matterRecord(matter, projects),
              tasks: matter.tasks,
              label: matterLabel(matter),
            }))}
            owner={snapshot.assistantId!}
            prefs={prefs}
            stars={stars}
            onToggleStar={toggleMaterialStar}
            onOpenFile={(task, file) => openFile(task, file, undefined, undefined, true)}
            onQuoteFile={quoteTask}
            onLocateDelivery={onLocateDelivery}
            onBack={closeLibrary}
          />
        )}
      </DeskBody>
      {desk.matterKey && (
        <DeskBody
          visible={desk.active === MATTER_DETAIL}
          positionKey={JSON.stringify([MATTER_DETAIL, desk.matterKey])}
          positions={memory.positions}
        >
          {selectedMatter ? (
            <MatterDetail
              owner={snapshot.assistantId!}
              prefs={prefs}
              key={JSON.stringify([selectedMatter.key, desk.materialVisit])}
              matter={selectedMatter}
              sessions={snapshot.sessions}
              record={matterRecord(selectedMatter, projects)}
              visible={desk.active === MATTER_DETAIL}
              onBack={() => {
                // Returning to a folded group must reveal the matter so its menu can regain focus.
                expandMatterGroupOf(selectedMatter);
                openHome();
                requestAnimationFrame(() => {
                  document
                    .getElementById('matter-' + selectedMatter.id)
                    ?.querySelector<HTMLButtonElement>('.pia-matter-menu-button')
                    ?.focus({ preventScroll: true });
                });
              }}
              onEdit={() => onEditMatter(matterRecord(selectedMatter, projects))}
              onUpdate={(patch) => updateMatter(selectedMatter, patch)}
              onOpenTask={(task) => openTask(task.id, selectedMatter.key)}
              onThread={(task) => openThread(task.id)}
              onLocateReport={onLocateReport}
              canLocateReport={canLocateReport}
              onOpenFile={(task, file) => openFile(task, file, undefined, selectedMatter.key)}
              onQuoteTask={quoteTask}
              onQuoteFile={quoteTask}
              onLocateDelivery={onLocateDelivery}
              materialsOnly={desk.materialsOnly}
              stars={stars}
              onToggleStar={toggleMaterialStar}
              onQuoteMatter={
                onQuoteMatter ? () => quoteMatter(selectedMatter.id, selectedMatter.tasks) : undefined
              }
              tabMemory={memory.matterTabs}
            />
          ) : (
            <>
              <button className="pia-link pia-matter-back" onClick={openHome}>
                <Icon name="back" size={16} /> 返回我的事项
              </button>
              <p className="pia-error" role="alert">
                找不到此事项。
              </p>
            </>
          )}
        </DeskBody>
      )}
      {desk.detailId && (
        <DeskBody
          visible={desk.active === DETAIL}
          positionKey={JSON.stringify([DETAIL, desk.detailId])}
          positions={memory.positions}
        >
          {selected ? (
            <TaskDetail
              key={selected.id}
              task={selected}
              session={snapshot.sessions.find((session) => session.id === selected.sessionId)}
              enabled={prefs.assistantEnabled}
              onThread={() => openThread(selected.id)}
              onSelectSession={onSelectSession}
              onQuoteTask={quoteTask}
              onSelectFile={(file) => openFile(selected, file, selected.id, desk.taskReturnMatterKey)}
              act={act}
              tabMemory={memory.taskTabs}
              onBack={desk.taskReturnMatterKey ? () => openMatter(desk.taskReturnMatterKey!) : undefined}
            />
          ) : (
            <p className="pia-error" role="alert">
              找不到此任务。
            </p>
          )}
        </DeskBody>
      )}
      {desk.files.map((tab) => {
        const task = snapshot.tasks.find((item) => item.id === tab.ref.taskId);
        const file = task && resolveTaskFile(task, tab.ref);
        function goBack() {
          if (tab.returnLibrary) setDesk((current) => activate(current, HOME));
          else if (tab.returnTaskId && snapshot.tasks.some((item) => item.id === tab.returnTaskId))
            openTask(tab.returnTaskId, tab.returnMatterKey);
          else if (tab.returnMatterKey && matters.some((matter) => matter.key === tab.returnMatterKey))
            openMatter(tab.returnMatterKey, tab.returnMaterialsOnly);
          else openHome();
        }
        return (
          <DeskBody
            key={tab.id}
            visible={desk.active === tab.id}
            positionKey={JSON.stringify([tab.id, deliveryRefKey(tab.ref), tab.compareKey])}
            positions={memory.positions}
          >
            {file && task ? (
              <DeliveryPreview
                key={fileKey(file)}
                task={task}
                file={file}
                prefs={prefs}
                act={act}
                onBack={goBack}
                onSelectFile={(next) => selectVersion(tab.id, task, next)}
                onSelectSession={onSelectSession}
                onQuoteTask={quoteTask}
                onLocateFile={onLocateFile}
                compareKey={tab.compareKey}
                onCompare={(key) => setComparison(tab.id, key)}
                memoryForFile={(version) => memoryForFile(task, version)}
              />
            ) : (
              <section className="pia-preview">
                <button className="pia-link" onClick={goBack}>
                  <Icon name="back" size={15} /> 返回资料
                </button>
                <p className="pia-error" role="alert">
                  找不到此任务的交付版本。
                </p>
              </section>
            )}
          </DeskBody>
        );
      })}
    </section>
  );
}

export function ReportLinks({
  reportId,
  items,
  inspect,
  onQuoteTask,
  openSource,
}: {
  reportId?: string;
  items: ReceiptCard[];
  inspect: (task: Task, file?: TaskFile) => void;
  onQuoteTask?: (task: Task, file?: TaskFile) => void;
  openSource: (url: string) => void;
}) {
  const root = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const container = root.current;
    if (!container) return;
    function closeFloatingMenu(event: Event) {
      const menu = container?.querySelector<HTMLElement>('.pia-bunny-menu:popover-open');
      if (menu && !(event.target instanceof Node && menu.contains(event.target))) menu.hidePopover();
    }
    function trackFloatingMenu() {
      const hasOpenMenu = !!container?.querySelector('.pia-bunny-menu:popover-open');
      if (hasOpenMenu) {
        window.addEventListener('scroll', closeFloatingMenu, true);
        window.addEventListener('resize', closeFloatingMenu);
      } else {
        window.removeEventListener('scroll', closeFloatingMenu, true);
        window.removeEventListener('resize', closeFloatingMenu);
      }
    }
    container.addEventListener('toggle', trackFloatingMenu, true);
    return () => {
      container.removeEventListener('toggle', trackFloatingMenu, true);
      window.removeEventListener('scroll', closeFloatingMenu, true);
      window.removeEventListener('resize', closeFloatingMenu);
    };
  }, []);
  function fileRows(card: ReceiptCard, files: TaskFile[], compact = false) {
    const { task, deliveryVersion } = card;
    return files.map((file) => {
      const versions = deliveryVersion === undefined ? taskFileVersions(task, file.path) : [];
      const index = versions.findIndex((version) => fileKey(version) === fileKey(file));
      const version = deliveryVersion ?? (index >= 0 ? versions.length - index : undefined);
      const versionText = version === undefined ? '' : ' 第 ' + version + ' 版';
      const target = (compact ? '' : task.title + ' · ') + file.path + versionText;
      const previewLabel = '预览 ' + (compact ? '' : task.title + ' ') + file.path + versionText;
      const versionLabel = deliveryVersion ? '交付第 ' + deliveryVersion + ' 版' :
        version === undefined ? '交付版本' : 'v' + version;
      const hasSnapshot = file.version && file.snapshotAvailable !== false;
      return (
        <div key={fileKey(file)} className="pia-bunny-report-file">
          <button
            type="button"
            className="pia-report-file"
            data-task-id={task.id}
            data-file-session-id={file.sessionId}
            data-file-path={file.path}
            data-file-version={file.version}
            data-file-at={file.at}
            aria-label={previewLabel}
            title={file.path}
            onClick={() => inspect(task, file)}
          >
            <Icon name="file" size={16} />
            <span>{nameOf(file.path)}</span>
            <small title="文件快照统计，包含空格与标点，不计末尾换行">
              {fileExtension(file.path)} · {versionLabel}
              {hasSnapshot && file.characters !== undefined && ' · ' + file.characters + ' 字符'}
              {hasSnapshot && file.lines !== undefined && ' · ' + file.lines + ' 行'}
              {file.snapshotAvailable === false && ' · 无快照'}
            </small>
          </button>
          <div className="pia-report-actions">
            <DeliveryPreviewButton reportId={reportId} card={card} file={file} />
            <button
              type="button"
              className="pia-report-open"
              title={'打开 ' + file.path + versionText}
              onClick={() => inspect(task, file)}
            >
              打开文件
            </button>
            <DeliveryMenu
              label={'更多文件操作：' + target}
              file={file}
              preview={() => inspect(task, file)}
              quote={onQuoteTask ? () => onQuoteTask(task, file) : undefined}
            />
          </div>
        </div>
      );
    });
  }
  const delivery = items[0]?.presentation;
  return (
    <div ref={root} className="pia-report-links" aria-label="本次核对结果">
      {delivery ? (
        <div className="pia-report-item pia-report-pair" data-delivery-files={delivery.version}>
          {fileRows(delivery.build, delivery.files, true)}
          {delivery.supportFiles.length > 0 && (
            <details className="pia-delivery-disclosure pia-delivery-support" data-delivery-support>
              <summary>源文件与测试 · {delivery.supportFiles.length} 份</summary>
              {fileRows(delivery.build, delivery.supportFiles, true)}
            </details>
          )}
          <PersonalDeliveryTaskLinks delivery={delivery} inspect={inspect} />
        </div>
      ) : items.map((card) => {
        const { task, files, status, differences, readSources } = card;
        return (
          <div
            className={'pia-report-item' + ((differences?.length ?? 0) > 0 ? ' pia-report-difference' : '')}
            key={task.id}
          >
            <button
              className="pia-report-task"
              onClick={() => inspect(task)}
              title={differences
                ?.map(
                  (difference) =>
                    `${nameOf(difference.path)} ${difference.metric === 'lines' ? '行数' : '字符数'}：汇报 ${difference.reported}，文件快照 ${difference.actual}`,
                )
                .join('\n')}
            >
              <Icon
                name={(differences?.length ?? 0) > 0 ? 'history' : status === 'done' ? 'check' : 'chat'}
                size={15}
              />
              {task.title} ·{' '}
              {(differences?.length ?? 0) > 0 ? '有差异' : status === 'done' ? '已核对' : '未通过'}
              <Icon name="forward" size={12} />
            </button>
            {readSources?.length ? (
              <details className="pia-source-receipt">
                <summary>
                  <Icon name="globe" size={14} />
                  本次读取 · {readSources.length}
                </summary>
                <ReportSources card={card} openSource={openSource} />
              </details>
            ) : null}
            {status === 'failed' && files.length > 0 ? (
              <details className="pia-delivery-disclosure">
                <summary>{card.deliveryVersion ? '未通过验收的文件快照' : '此前的文件快照'} · {files.length} 份</summary>
                {fileRows(card, files)}
              </details>
            ) : fileRows(card, files)}
          </div>
        );
      })}
    </div>
  );
}

function AlertRequest({
  task,
  pending,
  act,
  onSelectSession,
}: {
  task: Task;
  pending: Pending;
  act: Act;
  onSelectSession: (id: string) => void;
}) {
  const [expanded, setExpanded] = useState(false),
    [submitting, setSubmitting] = useState(false),
    [reply, setReply] = useState(''),
    [error, setError] = useState('');
  async function respond(value: string) {
    setSubmitting(true);
    setError('');
    try {
      await act({ type: 'answer', id: task.sessionId, requestId: pending.id, value });
    } catch (e) {
      setError(errorText(e));
      setSubmitting(false);
    }
  }
  return (
    <article className="pia-alert" data-request-id={pending.id}>
      <button className="pia-alert-head" onClick={() => setExpanded((v) => !v)} aria-expanded={expanded}>
        <Icon name="chat" size={16} />
        <strong>{task.title}</strong>
        <span>待回答 · {pending.title}</span>
        <b>{expanded ? '⌃' : '⌄'}</b>
      </button>
      {expanded && (
        <div className="pia-alert-body">
          <strong>{pending.title}</strong>
          <p>{pending.detail}</p>
          <div className="pia-actions">
            {pending.options?.map((option) => (
              <button
                className="pi-button"
                disabled={submitting}
                key={option}
                onClick={() => void respond(option)}
              >
                {option}
              </button>
            ))}
          </div>
          <form
            className="pia-answer"
            onSubmit={(e) => {
              e.preventDefault();
              if (reply.trim() && !submitting) void respond(reply.trim());
            }}
          >
            <input
              aria-label="回答任务问题"
              value={reply}
              onChange={(e) => setReply(e.target.value)}
              placeholder="输入回答"
            />
            <button className="pi-button pi-primary" disabled={submitting || !reply.trim()}>
              回复
            </button>
          </form>
          {error && (
            <p className="pia-error" role="alert">
              {error}
            </p>
          )}
          <button className="pia-link" onClick={() => onSelectSession(task.sessionId)}>
            查看原会话
            <Icon name="forward" size={13} />
          </button>
        </div>
      )}
    </article>
  );
}
function RecoveryAlert({
  task,
  session,
  act,
  onSelectSession,
}: {
  task: Task;
  session?: Session;
  act: Act;
  onSelectSession: (id: string) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const recovery = taskRecovery(task, session);
  if (!recovery) return null;
  return (
    <article className="pia-alert" data-recovery-task-id={task.id}>
      <button
        className="pia-alert-head"
        onClick={() => setExpanded((value) => !value)}
        aria-expanded={expanded}
      >
        <Icon name="history" size={16} />
        <strong>{task.title}</strong>
        <span title={recovery.next}>
          {recovery.label} · {recovery.next}
        </span>
        <b>{expanded ? '⌃' : '⌄'}</b>
      </button>
      {expanded && (
        <div className="pia-alert-body">
          {task.summary && <p>{taskSummary(task)}</p>}
          {session?.quota?.reason && <p>{session.quota.reason}</p>}
          <p>{recovery.next}</p>
          <div className="pia-actions">
            {session && (
              <button className="pi-button" onClick={() => onSelectSession(task.sessionId)}>
                查看原会话
              </button>
            )}
            {recovery.operation && recoveryOperationAllowed(task, session, recovery.operation) && (
              <RecoveryOperationButton
                task={task}
                session={session}
                operation={recovery.operation}
                act={act}
              />
            )}
          </div>
        </div>
      )}
    </article>
  );
}
export function AssistantAlerts({
  snapshot,
  act,
  onSelectSession,
}: {
  snapshot: Snapshot;
  act: Act;
  onSelectSession: (id: string) => void;
}) {
  if (!desktopPrefs(snapshot.settings).assistantEnabled) return null;
  const tasks = snapshot.tasks.filter((t) => !t.takeover && t.status !== 'cancelled');
  const pending = tasks.flatMap((task) =>
    task.pending.filter((item) => item.kind === 'question').map((item) => ({ task, item })),
  );
  const interruptions = tasks.flatMap((task) => {
    const session = snapshot.sessions.find((s) => s.id === task.sessionId && s.taskId === task.id);
    return taskRecovery(task, session) ? [{ task, session }] : [];
  });
  if (!pending.length && !interruptions.length) return null;
  return (
    <div className="pia-alerts" aria-label="待处理任务" aria-live="polite">
      <header>
        <strong>待你处理</strong>
        <span>{pending.length + interruptions.length} 项</span>
      </header>
      {pending.map(({ task, item }) => (
        <AlertRequest
          key={task.id + item.id}
          task={task}
          pending={item}
          act={act}
          onSelectSession={onSelectSession}
        />
      ))}
      {interruptions.map(({ task, session }) => (
        <RecoveryAlert
          key={task.id}
          task={task}
          session={session}
          act={act}
          onSelectSession={onSelectSession}
        />
      ))}
    </div>
  );
}
