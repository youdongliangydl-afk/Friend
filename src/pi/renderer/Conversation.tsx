import { OutgoingReply } from './CompanionOutgoing';
import { executionTurns } from './execution-model';
import { WorkExecutionResult } from './WorkExecution';
import { DeliveryFigure, VerificationReceipt } from './DeliveryReader';
import { SideChatMessages } from './SideChatHistory';
import { DoroWelcome } from './DoroWelcome';
import { FriendMark } from './FriendMark';
import { Elapsed, LivePlan } from './LiveRun';
import { PlanScope, PlanSummary } from './WorkPlanDocument';
import { AdvisorNotes } from './AdvisorNotes';
import { toolName, toolStatus, toolFailed, duration } from './progress';
import { FileDelta } from './Changes';
import { foldReplies } from './goal-stall';
import { stoppedChat } from './stopped-chat';
import { WriteApproval, SessionPermission } from './WriteApproval';
import ProjectCandidateDialog from './ProjectCandidateDialog';
import { ProjectCandidateProgress } from './ProjectCandidateProgress';
import {
  Fragment,
  createContext,
  useContext,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { activeTurn, traceActivity, traceOperations, traceOverview, traceTarget } from './trace-summary';
import { optionalWaitPeers, recoveredWaitSteps } from './wait-trace';
import './execution-trace.css';
import { TraceNavigation } from './TraceNavigation';
import './delegated-group.css';
import { CheckpointSummary } from './CheckpointSummary';
import { VerificationSummary } from './VerificationSummary';
import './verification-summary.css';
import './message-editor.css';
import './message-author.css';
import './file-cards.css';
import './stream-follow.css';
import './work-reading.css';
import './message-reading.css';
import { messageSelection, useMessageSelection } from './use-message-selection';
import { matchSnippet, replySources } from './code-receipts';
import { UserText } from './UserText';
import { focusReceipt } from './work-focus-model';
import { WorkReview, type ReviewActions } from './WorkTools';
import { TurnFileSummary } from './TurnFileSummary';
import { TurnRail } from './TurnRail';
import { isTurnQuestion, supportsTurnPreviews } from './turn-preview';
import { useSnapshotDiffs } from './WorkbenchDiff';
import {
  changeTurns,
  isAppliedFileChange,
  isPriorFileSnapshot,
  isPriorWorkspaceMessage,
} from './workbench-diff-model';
import { MessageQuoteCard } from './MessageQuoteCard';
import { quoteMessage, resolveQuote } from '../message-quote';
import { PersonalDeliveryReceipt, ReviewNotes } from './PersonalDeliveryReceipt';
import { personalReportMessage, type PersonalDeliveryPresentation } from './personal-delivery-report';
import { singleUseApproval } from '../approval-safety';
import { ApprovalImpact, approvalLabels } from './ApprovalImpact';
import { conversationNotice, hidePersonalFailureStatus } from './delivery-notice';
import { reconcileReading, unreadReplies, type ConversationReading, type ReadingChange } from './conversation-reading';
export type { ConversationReading } from './conversation-reading';
import type { ReceiptCard } from './assistant-desk';
import { FeedbackButtons, ReactionBadges, ReactionPicker } from './MessageReactions';
import { FeedbackButton, ReplyFeedback } from './ReplyFeedback';
import { AutomaticAnswer, QuestionCountdown } from './QuestionCountdown';
import { Icon } from '../../renderer/Icons';
import { Markdown } from '../../renderer/ui';
import { DisplayCard, delegatedReceipts, type DelegatedReceipt } from './DisplayCards';
import {
  safeReadTargetPath,
  type Action,
  type Message,
  type Pending,
  type Session,
  type Settings,
  type View,
} from '../shared';
import { deliveryMessageOpenable } from '../delivery-document';
import { isHttp403Failure, isHttp413Error, isRefusedReply, requestRefusedHint } from './error-retry';

import { QuotaStatus } from './QuotaStatus';
import { WidgetPreview } from './WidgetFrame';
import { LivingCard } from './LivingCard';
import { GeneratedUI } from './GeneratedUI';
import { cardReplies } from './card-model';
import { Citations, SearchFallback } from './Citations';
import { REVEAL_FILTERED_STEP } from './reveal-search';
const DeliverySession = createContext<{
  id: string;
  workspace: string;
  canRetryCheckpoint: boolean;
  personal?: boolean;
  onDraft?: (request: string) => void;
  onTrace?: (id: string) => void;
}>({ id: '', workspace: '', canRetryCheckpoint: false });
export type Act = (
  action: Action,
) => Promise<{ id?: string; message?: string; models?: string[]; text?: string }>;
export function formatTime(at: number) {
  if (!at) return '';
  const date = new Date(at);
  return Number.isNaN(date.getTime())
    ? ''
    : new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false }).format(date);
}
/**
 * Attribution of one reply, from the persisted message field only. A later main-agent
 * change never relabels history, and a missing field never borrows the session's role.
 */
function messageAuthor(message: Message): string | undefined {
  if (message.role !== 'assistant') return undefined;
  const agentName = message.agentName;
  if (typeof agentName === 'string' && agentName.trim()) return agentName.trim();
  return agentName === null ? '通用助理' : undefined;
}
export function nameOf(path: string) {
  return path.replace(/\/$/, '').split(/[\\/]/).filter(Boolean).pop() || path;
}
export function isBusy(view?: View) {
  return !!view && ['starting', 'running', 'waiting'].includes(view.session.status);
}
export function isManagedSession(session: Session) {
  return session.kind === 'assistant' || (session.managed === true && !session.takeover);
}
const statusNames = {
  idle: '就绪',
  starting: '正在启动',
  running: '正在执行',
  waiting: '等待你的回复',
  interrupted: '已中断',
  failed: '执行失败',
} as const;
export function SessionStatus({ view }: { view: View; settings?: Settings }) {
  const status = view.session.status;
  if (hidePersonalFailureStatus(view)) return null;
  const waiting = view.session.quota;
  // Panel-only questions are shown by Personal's decision count. A second
  // prompt here would point users to a reply box that is intentionally absent.
  if (!waiting && status === 'waiting' && view.session.kind === 'assistant' &&
      view.hidePersonalActivity && !view.pending.length) return null;
  const label = waiting
    ? { waiting: '等待额度恢复', confirm: '待确认继续', blocked: '自动继续已暂停' }[waiting.state]
    : status === 'waiting' && view.session.kind !== 'assistant' && isManagedSession(view.session)
      ? '等待处理'
      : statusNames[status];
  const error = view.session.error;
  const title = view.session.kind === 'assistant' || !error || isHttp403Failure(error) ? label : error;
  return (
    <span className={'pi-session-status ' + status} title={title}>
      <span
        className={
          'pi-status-dot ' +
          (status === 'waiting' || status === 'interrupted'
            ? 'is-warning'
            : status === 'failed'
              ? 'is-error'
              : isBusy(view)
                ? 'is-running'
                : '')
        }
      />
      {status === 'idle' && view.session.kind === 'assistant' ? '可以继续说' : label}
    </span>
  );
}
function Evidence({
  message,
  openFile,
  openUrl,
}: {
  message: Message;
  openFile: (path: string, messageId?: string) => void;
  openUrl: (url: string) => void;
}) {
  const session = useContext(DeliverySession);
  const priorWorkspace = isPriorWorkspaceMessage(message);
  // A previous directory's receipt path is never resolved against the current workspace.
  const relativePath = priorWorkspace
    ? message.file
    : message.file?.startsWith(session.workspace + '/')
      ? message.file.slice(session.workspace.length + 1)
      : message.file;
  const snapshotContent = message.after ?? message.before;
  const [copyStatus, setCopyStatus] = useState('');
  const menuRef = useRef<HTMLDivElement>(null);
  const detailRef = useRef<HTMLDialogElement>(null);
  const toggle = useRef<HTMLButtonElement>(null);
  const closeMenu = () => {
    menuRef.current?.hidePopover();
    toggle.current?.focus({ preventScroll: true });
  };
  useEffect(() => {
    if (!copyStatus) return;
    const timer = setTimeout(() => setCopyStatus(''), 2200);
    return () => clearTimeout(timer);
  }, [copyStatus]);
  function toggleMenu() {
    const menu = menuRef.current!,
      button = toggle.current!;
    if (menu.matches(':popover-open')) {
      closeMenu();
      return;
    }
    const rect = button.getBoundingClientRect();
    setCopyStatus('');
    menu.style.left = Math.max(8, Math.min(rect.right - 196, innerWidth - 204)) + 'px';
    menu.style.top =
      (rect.bottom + 145 > window.innerHeight ? Math.max(8, rect.top - 136) : rect.bottom + 5) + 'px';
    menu.showPopover();
    const box = menu.getBoundingClientRect();
    menu.style.top = Math.max(8, Math.min(box.top, window.innerHeight - box.height - 8)) + 'px';
    menu.querySelector('button')?.focus({ preventScroll: true });
  }
  async function copyPath() {
    closeMenu();
    if (priorWorkspace) return;
    try {
      await navigator.clipboard.writeText(relativePath!);
      setCopyStatus('相对路径已复制');
    } catch {
      setCopyStatus('复制失败');
    }
  }
  return (
    <>
      {message.file && (
        <div className="pi-delivery-wrap">
          <button
            className="pi-file-card"
            onClick={() => {
              if (priorWorkspace) {
                detailRef.current?.showModal();
                return;
              }
              openFile(
                message.file!,
                message.applied === true && message.after !== undefined ? message.id : undefined,
              );
            }}
          >
            <span className="pi-file-mark">
              <b>{(nameOf(message.file).split('.').pop() || 'FILE').slice(0, 5).toUpperCase()}</b>
            </span>
            <span>
              <strong>{nameOf(message.file)}</strong>
              <small>
                {priorWorkspace ? (
                  <>原项目快照 · 仅内容可查看</>
                ) : message.applied === true && message.after !== undefined ? (
                  <>
                    {message.beforeHash === null ? '新建' : '已更新'} ·{' '}
                    <FileDelta before={message.before} after={message.after} compact />
                  </>
                ) : message.file === nameOf(message.file) ? (
                  '查看文件'
                ) : (
                  message.file
                )}
              </small>
            </span>
            <span className="pi-preview-link">
              {priorWorkspace ? '查看快照' : '打开文件'} <Icon name="forward" size={13} />
            </span>
          </button>
          <button
            ref={toggle}
            className="pi-file-more"
            aria-haspopup="menu"
            aria-label="更多文件操作"
            title="更多文件操作"
            onClick={toggleMenu}
          >
            ⋯
          </button>
          <div
            ref={menuRef}
            className="pi-file-menu"
            popover="auto"
            role="menu"
            aria-label="文件操作"
            onToggle={(e) =>
              toggle.current?.setAttribute('aria-expanded', String(e.currentTarget.matches(':popover-open')))
            }
            onKeyDown={(event) => {
              if (event.key === 'Escape') {
                event.preventDefault();
                closeMenu();
                return;
              }
              if (!['ArrowUp', 'ArrowDown'].includes(event.key)) return;
              event.preventDefault();
              const list = Array.from(event.currentTarget.querySelectorAll('button'));
              list[
                (list.indexOf(document.activeElement as HTMLButtonElement) +
                  (event.key === 'ArrowDown' ? 1 : -1) +
                  list.length) %
                  list.length
              ]?.focus();
            }}
          >
            <button
              role="menuitem"
              onClick={() => {
                closeMenu();
                if (priorWorkspace) {
                  detailRef.current?.showModal();
                  return;
                }
                openFile(
                  message.file!,
                  message.applied && message.after !== undefined ? message.id : undefined,
                );
              }}
            >
              <Icon name="file" size={15} />
              {priorWorkspace ? '查看原项目快照' : '打开文件'}
            </button>
            {deliveryMessageOpenable(message) && (
              <button
                role="menuitem"
                onClick={() => {
                  closeMenu();
                  void window.friendPi
                    .openDelivery(session.id, message.id)
                    .catch(() =>
                      setCopyStatus(
                        '无法使用默认应用打开，文件可能已变化或缺少可用应用，仍可查看已保存的快照',
                      ),
                    );
                }}
              >
                <Icon name="forward" size={15} />
                使用默认应用打开
              </button>
            )}
            {message.role === 'tool' && !message.error && !message.running && !priorWorkspace && (
              <button
                role="menuitem"
                onClick={() => {
                  closeMenu();
                  void window.friendPi
                    .revealDelivery(session.id, message.id)
                    .catch(() => setCopyStatus('找不到原文件，仍可查看已保存的快照'));
                }}
              >
                <Icon name="folder" size={15} />
                在文件夹中显示
              </button>
            )}
            {!priorWorkspace && (
              <button role="menuitem" onClick={copyPath}>
                <Icon name="copy" size={15} />
                复制相对路径
              </button>
            )}
            <button
              role="menuitem"
              onClick={() => {
                closeMenu();
                detailRef.current?.showModal();
              }}
            >
              <Icon name="eye" size={15} />
              {priorWorkspace ? '原项目快照详情' : '看详情'}
            </button>
          </div>
          {copyStatus && (
            <span className="pi-file-feedback" role="status">
              {copyStatus}
            </span>
          )}
          <dialog
            className="pi-file-detail"
            ref={detailRef}
            aria-label={priorWorkspace ? '原项目快照' : '文件详情'}
          >
            <header>
              <strong>{nameOf(message.file)}</strong>
              {priorWorkspace && <small> · 原项目快照</small>}
              <button onClick={() => detailRef.current?.close()} aria-label="关闭文件详情">
                ×
              </button>
            </header>
            <p>{priorWorkspace ? '原项目快照路径（不对应当前项目）' : '项目内路径'}</p>
            <code>{relativePath}</code>
            <p>记录时间</p>
            <span>{new Date(message.at).toLocaleString('zh-CN', { hour12: false })}</span>
            {priorWorkspace && (
              <>
                <p>原项目快照内容</p>
                {snapshotContent !== undefined ? (
                  <pre className="pi-tool-output">{snapshotContent}</pre>
                ) : (
                  <span>没有保存可预览的内容快照</span>
                )}
              </>
            )}
            {message.applied && message.after !== undefined && (
              <>
                <p>{priorWorkspace ? '原项目快照内的变更' : '本次变更'}</p>
                <FileDelta before={message.before} after={message.after} compact />
              </>
            )}
          </dialog>
        </div>
      )}
      {message.sources?.length ? (
        <div className="pi-source-list">
          {message.sources.map((source, i) => (
            <button className="pi-source" key={i} title={source.url} onClick={() => openUrl(source.url)}>
              <Icon name="globe" size={14} />
              <span>{source.title || source.url}</span>
              <small>打开来源</small>
            </button>
          ))}
        </div>
      ) : null}
      {message.steps?.length ? (
        <ul className="pi-tool-steps">
          {message.steps.map((step, i) => (
            <li key={i}>{step}</li>
          ))}
        </ul>
      ) : null}
    </>
  );
}
function DelegatedTaskCard({
  receipt,
  onSelectSession,
}: {
  receipt: DelegatedReceipt;
  onSelectSession: (id: string) => void;
}) {
  const { session, message, status, summary, summaryMessageId } = receipt;
  const current = session.status === 'idle' ? '已结束' : statusNames[session.status];
  const lastReceipt = status && status !== session.status ? '上次回执显示' + statusNames[status] : undefined;
  return (
    <div className="pi-delegated-card">
      <button
        onClick={() => onSelectSession(session.id)}
        className="pi-delegated-main"
        aria-label={'打开子任务 ' + session.title}
      >
        <Icon name="swarm" size={16} />
        <span>
          <strong title={session.title}>{session.title}</strong>
          <small>
            {session.agent?.name && session.agent.name + ' · '}
            {session.model}
          </small>
          {summary && <small className="pi-child-line">{summary.slice(0, 140)}</small>}
        </span>
        <small className="pi-child-status" title={lastReceipt}>{current}</small>
        <Icon name="forward" size={15} />
      </button>
      {summary && (
        <details>
          <summary>{summaryMessageId === message.id ? '查看子任务回执' : '查看此前回执'}
            {receipt.batch && ' · 批量收取'}{receipt.truncated && ' · 节选，请打开子任务核对'}</summary>
          <Markdown text={summary} />
        </details>
      )}
    </div>
  );
}
function DelegatedTaskGroup({
  receipts,
  optional,
  onSelectSession,
}: {
  receipts: DelegatedReceipt[];
  optional?: ReadonlySet<string>;
  onSelectSession: (id: string) => void;
}) {
  const [filter, setFilter] = useState('all');
  const released = receipts.filter(({ session }) =>
    session.status === 'interrupted' && !session.quota && optional?.has(session.id),
  );
  const needsAttention = receipts.filter((receipt) =>
    ['waiting', 'failed', 'interrupted'].includes(receipt.session.status) && !released.includes(receipt),
  );
  const running = receipts.filter((receipt) =>
    ['starting', 'running'].includes(receipt.session.status),
  );
  const ended = receipts.filter((receipt) => receipt.session.status === 'idle');
  const next =
    receipts.find((receipt) => receipt.session.status === 'waiting') ?? needsAttention[0];
  const groups: Record<string, DelegatedReceipt[]> = { all: receipts, attention: needsAttention, running, ended, released };
  const selected = groups[filter]?.length ? filter : 'all';
  useEffect(() => {
    if (selected !== filter) setFilter('all');
  }, [selected, filter]);
  const cards = groups[selected].map((receipt) => (
    <DelegatedTaskCard key={receipt.session.id} receipt={receipt} onSelectSession={onSelectSession} />
  ));
  if (receipts.length < 2) return <>{cards}</>;
  const progress = [
    { key: 'attention', label: '需处理', count: needsAttention.length },
    { key: 'running', label: '运行中', count: running.length },
    { key: 'ended', label: '已结束', count: ended.length },
    { key: 'released', label: '无需继续', count: released.length },
  ].filter((item) => item.count > 0);
  return (
    <details className="pi-delegated-group" open aria-label="本轮子任务">
      <summary>
        <span className="pi-delegated-group-heading">
          <Icon name="swarm" size={15} />
          <strong>本轮子任务 · {receipts.length}</strong>
        </span>
        <span
          className="pi-delegated-group-stats"
          aria-label={'子任务进度：' + progress.map((item) => `${item.label} ${item.count}`).join('，')}
        >
          {progress.map((item) => (
            <span className={'is-' + item.key} key={item.key}>
              {item.label} {item.count}
            </span>
          ))}
        </span>
      </summary>
      {progress.length > 1 && (
        <div className="pi-delegated-filters" role="group" aria-label="按子任务状态筛选">
          {[{key:'all',label:'全部'}, ...progress].map(({key,label}) => (
            <button key={key} type="button" aria-pressed={key === selected}
              onClick={() => setFilter(key)}>{label}</button>
          ))}
        </div>
      )}
      {next && (selected === 'all' || selected === 'attention') && (
        <div className="pi-delegated-group-attention">
          <span title={next.session.title}>需处理：{next.session.title}</span>
          <button
            type="button"
            aria-label={'打开需处理的子任务：' + next.session.title}
            title={'打开 ' + next.session.title}
            onClick={() => onSelectSession(next.session.id)}
          >
            打开需处理
            <Icon name="forward" size={13} />
          </button>
        </div>
      )}
      <div className="pi-delegated-group-items">{cards}</div>
    </details>
  );
}
function RawReceipt({ text }: { text: string }) {
  const [open, setOpen] = useState(false);
  return (
    <details className="pi-raw-receipt" onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary>
        <span>查看原始工具回执</span>
        <CopyButton compact text={text} label="复制原始工具回执" />
      </summary>
      {open && <pre className="pi-tool-output">{text}</pre>}
    </details>
  );
}
function ToolOutput({ message }: { message: Message }) {
  if (!message.text) return null;
  let data: unknown;
  try {
    data = JSON.parse(message.text);
  } catch {
    data = null;
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    const label = message.error ? '错误' : '输出';
    return (
      <div className={'pi-tool-result' + (message.error ? ' is-error' : '')}>
        <div className={'pi-trace-field' + (message.error ? ' is-error' : '')}>
          <div className="pi-trace-field-head">
            <small>{label}</small>
            <CopyButton compact text={message.text} label={message.error ? '复制错误' : '复制输出'} />
          </div>
          <pre className="pi-tool-output">{message.text}</pre>
        </div>
      </div>
    );
  }
  const result = data as Record<string, unknown>;
  const textFields = [
    ['summary', '结果', '复制结果'],
    ['command', '命令', '复制命令'],
    ['content', '文件内容', '复制文件内容'],
    ['stdout', '标准输出', '复制标准输出'],
    ['stderr', '错误输出', '复制错误输出'],
    ['error', '错误详情', '复制错误'],
  ] as const;
  const fields = textFields.filter(([key]) => typeof result[key] === 'string' && result[key]);
  return (
    <div className={'pi-tool-result' + (message.error ? ' is-error' : '')}>
      {fields.map(([key, label, copyLabel]) => {
        const full = String(result[key]);
        const truncated = full.length > 3000;
        const isErrorField = key === 'stderr' || key === 'error';
        return (
          <div key={key} className={'pi-trace-field' + (isErrorField ? ' is-error' : '')}>
            <div className="pi-trace-field-head">
              <small>{label}</small>
              <CopyButton compact text={full} label={copyLabel} />
            </div>
            <pre className="pi-tool-output">{full.slice(0, 3000)}</pre>
            {truncated && (
              <small className="pi-trace-truncated">已截断，仅显示前 3000 字符 · 复制包含完整内容</small>
            )}
          </div>
        );
      })}
      <RawReceipt text={message.text} />
    </div>
  );
}
function ProjectChangeReview({ message }: { message: Message }) {
  const { id: sessionId, onDraft } = useContext(DeliverySession);
  const [selected,setSelected] = useState<string>();
  const [writes, setWrites] = useState(0);
  const change = message.projectChange;
  if (!change) return null;
  const retained = !!sessionId && !!change.recoveryRecord &&
    (change.status === 'conflict' || change.status === 'retained');
  const reviewable = retained && message.outcome !== 'unknown';
  const label = {
    unchanged: '集成版本已核对',
    integrated: '已集成并回读',
    conflict: '存在项目改动冲突',
    retained: '候选改动已保留',
    unknown: '集成结果待核对',
  }[change.status];
  return (
    <section className="pi-trace-field" aria-label="项目改动对照">
      <div className="pi-trace-field-head">
        <strong>{label}</strong>
        {!!change.totalChanges && <small>{change.totalChanges} 项改动</small>}
      </div>
      {change.reason && <p>{change.reason}</p>}
      {(retained || (sessionId && change.status === 'integrated' && change.recoveryRecord)) && change.totalChanges > 0 && (
        <ProjectCandidateProgress key={JSON.stringify([sessionId, message.id, message.outcome, change.recoveryRecord])}
          sessionId={sessionId} messageId={message.id} writes={writes} open={setSelected}
          onDraft={onDraft} />
      )}
      {message.projectTestVersion && (
        <div className="pi-trace-copy-row">
          <small>通过测试的集成版本</small>
          <code title={message.projectTestVersion}>{message.projectTestVersion.slice(0, 12)}</code>
          <CopyButton compact text={message.projectTestVersion} label="复制测试版本" />
        </div>
      )}
      {change.changes.map((item) => (
        <details key={item.path}>
          <summary>{item.before === null ? '新增' : item.after === null ? '删除' : '修改'} · {item.path}</summary>
          {item.patch ? <pre className="pi-tool-output">{item.patch}</pre> : (
            <div className="pi-trace-copy-row">
              <code title={item.before ?? undefined}>{item.before?.slice(0, 12) || '无'}</code>
              <span>→</span>
              <code title={item.after ?? undefined}>{item.after?.slice(0, 12) || '无'}</code>
            </div>
          )}
          {reviewable && item.after && (
            <button type="button" className="pi-candidate-open" onClick={() => setSelected(item.path)}>
              对照候选
            </button>
          )}
        </details>
      ))}
      {reviewable && selected && (
        <ProjectCandidateDialog key={selected} sessionId={sessionId} messageId={message.id}
          path={selected} onClose={changed => {
            setSelected(undefined);
            if (changed) setWrites(n => n + 1);
          }} />
      )}
      {change.recovery && (
        <div className="pi-trace-copy-row">
          <small>恢复目录</small>
          <span className="pi-trace-copy-value" title={change.recovery}>{change.recovery}</span>
          <CopyButton compact text={change.recovery} label="复制恢复目录" />
        </div>
      )}
    </section>
  );
}
function CheckpointReceipt({message}:{message:Message}) {
  const {id,canRetryCheckpoint}=useContext(DeliverySession);
  const [retry,setRetry]=useState<{text:string;at:number}>();
  const [error,setError]=useState('');
  const [reading,setReading]=useState(false);
  const allowed=canRetryCheckpoint && !message.priorWorkspace && !message.running && !message.error &&
    !message.truncated && !!message.entryId;
  const readAgain=async(paths:string[])=>{
    if(!allowed||reading)return;
    setReading(true);
    setError('');
    try {
      const text=await window.friendPi.retryCheckpoint(id,message.entryId!,paths);
      setRetry({text,at:Date.now()});
    }catch(reason){
      setError(reason instanceof Error?reason.message:'重新读取失败，请检查文件。');
    }finally{setReading(false);}
  };
  return <>
    <CheckpointSummary message={message} onRetry={allowed&&!reading?readAgain:undefined}/>
    {reading && <small role="status">正在重新读取失败项…</small>}
    {error && <small className="pi-checkpoint-failed" role="alert">{error}</small>}
    {retry && <section className="pi-retry-checkpoint" aria-label="失败项重试结果">
      <div role="status"><strong>本次重试</strong> · {new Date(retry.at).toLocaleTimeString('zh-CN')} · 仅本地核对，原回执保留</div>
      <CheckpointSummary message={{...message,text:retry.text}} />
      <CopyButton compact label="复制重试结果" text={retry.text}/>
    </section>}
    <RawReceipt text={message.text}/>
  </>;
}

function ToolMessage({
  pending,
  message,
  hidden,
  located,
  onToggle,
  openFile,
  openUrl,
}: {
  pending?: Pending[];
  message: Message;
  hidden?: boolean;
  located?: boolean;
  onToggle?: () => void;
  openFile: (path: string, messageId?: string) => void;
  openUrl: (url: string) => void;
}) {
  const { workspace, onTrace } = useContext(DeliverySession);
  const detail = useRef<HTMLDetailsElement>(null);
  const [detailOpen, setDetailOpen] = useState(false);
  function toggleDetail() {
    if (!detail.current) return;
    detail.current.open = !detail.current.open;
    setDetailOpen(detail.current.open);
  }
  const status = toolStatus(message, pending);
  const request = pending?.find((item) => item.callId && item.callId === message.callId);
  const publicTarget = useMemo(
    () => traceTarget(message),
    [message.file, message.text, message.tool, message.sources, message.targetPath, message.error],
  );
  // Display the approval target while waiting. Only confirmed receipt fields are copyable.
  const reviewedTarget = useRef<string | undefined>(undefined);
  const reported = request ? traceTarget(message, request) : publicTarget;
  if (request && reported) reviewedTarget.current = reported;
  const target = reported || reviewedTarget.current;
  const priorWorkspace = isPriorWorkspaceMessage(message);
  const applied = isAppliedFileChange(message);
  const file = message.file;
  const canOpenFile =
    !priorWorkspace &&
    status === '已完成' &&
    !!file &&
    (applied || (message.applied === undefined && message.after === undefined));
  const targetLabel = priorWorkspace
    ? target
    : target?.startsWith(workspace + '/')
      ? target.slice(workspace.length + 1)
      : target;
  const failedRead =
    status === '失败' &&
    !priorWorkspace &&
    message.role === 'tool' &&
    message.tool === 'read' &&
    message.error === true &&
    !message.file &&
    safeReadTargetPath(message.targetPath) &&
    publicTarget === message.targetPath;
  const failedLabel = failedRead ? targetLabel || publicTarget : undefined;
  return (
    <div
      className={
        'pi-tool-card' +
        (toolFailed(message) ? ' is-error' : '') +
        (status === '等待批准' || status === '等待回复' ? ' is-waiting' : '')
      }
      id={'msg-' + message.id}
      data-message-id={message.id}
      hidden={hidden}
      data-located={located || undefined}
    >
      <details
        ref={detail}
        onToggle={(event) => {
          setDetailOpen(event.currentTarget.open);
          onToggle?.();
        }}
      >
        <summary>
          <span className="pi-tool-status" aria-hidden="true">
            {message.running ? (
              <span className="pi-status-dot is-running" />
            ) : toolFailed(message) ? (
              <span className="pi-tool-cross">!</span>
            ) : message.error ? (
              <span>–</span>
            ) : (
              <Icon name="check" size={15} />
            )}
          </span>
          <span className="pi-tool-label">{toolName(message.tool)}</span>
          {canOpenFile ? (
            <button
              className="pi-tool-target pi-trace-file"
              title={applied ? file : '查看本次操作回执 · ' + file}
              aria-expanded={applied ? undefined : detailOpen}
              onClick={(event) => {
                event.preventDefault();
                event.stopPropagation();
                if (applied) openFile(file, message.after !== undefined ? message.id : undefined);
                else toggleDetail();
              }}
            >
              <span>{targetLabel || file}</span>
            </button>
          ) : priorWorkspace && (target || file) ? (
            <span className="pi-tool-target" title={'原项目快照 · ' + (file || target)}>
              原项目快照 · {nameOf(file || target || '')}
            </span>
          ) : failedLabel ? (
            <button
              className="pi-tool-target pi-trace-failed-target"
              aria-label={'查看读取失败详情 ' + failedLabel}
              aria-expanded={detailOpen}
              onClick={(event) => {
                event.preventDefault();
                event.stopPropagation();
                toggleDetail();
              }}
            >
              <span title={failedLabel}>{failedLabel}</span>
            </button>
          ) : (
            target && (
              <span className="pi-tool-target" title={target}>
                {targetLabel}
              </span>
            )
          )}
          {applied && message.after !== undefined && (
            <button
              className="pi-trace-file-delta"
              title="查看本次变更"
              aria-label={'查看 ' + (targetLabel || file) + ' 本次变更'}
              aria-expanded={detailOpen}
              onClick={(event) => {
                event.preventDefault();
                event.stopPropagation();
                toggleDetail();
              }}
            >
              <FileDelta before={message.before} after={message.after} compact />
            </button>
          )}
          <span className="pi-tool-state">{status}</span>
        </summary>
        {detailOpen && (
          <>
            {onTrace && message.entryId && !message.running && (
              <button type="button" className="pi-step-open-trace" onClick={() => onTrace(message.entryId!)}>
                在轨迹中查看 <Icon name="forward" size={12} />
              </button>
            )}
            {publicTarget && (
              <div className="pi-trace-copy-row">
                <small>{failedRead ? '输入 · 文件路径' : '操作目标'}</small>
                <span className="pi-trace-copy-value" title={publicTarget}>
                  {publicTarget}
                </span>
                <CopyButton compact text={publicTarget} label="复制操作目标" />
              </div>
            )}
            {applied && message.after !== undefined && (
              <FileDelta before={message.before} after={message.after} />
            )}
            {message.tool === 'verify_deliverable' && <VerificationSummary message={message} />}
            {!priorWorkspace && <ProjectChangeReview message={message} />}
            {message.tool === 'ptc_checkpoint' ? (
              <CheckpointReceipt key={message.id} message={message}/>
            ) : <ToolOutput message={message} />}
            {priorWorkspace && (
              <small className="pi-net-notice">
                原项目快照 · 来自切换前的项目，仅保留文件内容，不对应当前项目文件
              </small>
            )}
            {(message.before !== undefined || message.after !== undefined) && (
              <div className="pi-code-diff">
                {message.before !== undefined && (
                  <div>
                    <div className="pi-trace-field-head">
                      <small>{priorWorkspace ? '原项目快照 · 修改前' : '修改前'}</small>
                      <CopyButton
                        compact
                        text={message.before}
                        label={priorWorkspace ? '复制原项目快照 · 修改前' : '复制修改前'}
                      />
                    </div>
                    <pre>{message.before}</pre>
                  </div>
                )}
                {message.after !== undefined && (
                  <div>
                    <div className="pi-trace-field-head">
                      <small>
                        {priorWorkspace
                          ? '原项目快照 · 修改后'
                          : message.applied === true
                            ? '修改后'
                            : message.applied === false
                              ? '拟修改后 · 未应用'
                              : '拟修改后 · 结果待确认'}
                      </small>
                      <CopyButton
                        compact
                        text={message.after}
                        label={priorWorkspace ? '复制原项目快照 · 修改后' : '复制修改后'}
                      />
                    </div>
                    <pre>{message.after}</pre>
                  </div>
                )}
              </div>
            )}
            {!message.error &&
              message.applied === undefined &&
              message.after === undefined &&
              !message.sources?.length && (
                <Evidence message={message} openFile={openFile} openUrl={openUrl} />
              )}
          </>
        )}
      </details>
    </div>
  );
}
function CopyButton({
  text,
  floating = false,
  compact = false,
  iconOnly = false,
  label = '复制消息',
}: {
  text: string;
  floating?: boolean;
  compact?: boolean;
  iconOnly?: boolean;
  label?: string;
}) {
  const [copied, setCopied] = useState(false);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (copied || failed) {
      const t = setTimeout(() => {
        setCopied(false);
        setFailed(false);
      }, 1400);
      return () => clearTimeout(t);
    }
  }, [copied, failed]);
  const copy = () => {
    setCopied(false);
    setFailed(false);
    if (!navigator.clipboard) {
      setFailed(true);
      return;
    }
    void navigator.clipboard
      .writeText(text)
      .then(() => setCopied(true))
      .catch(() => setFailed(true));
  };
  if (iconOnly) {
    return (
      <span className="pi-copy-control">
        <button
          type="button"
          className={
            'pi-message-icon-button pi-copy-icon' + (copied ? ' is-copied' : failed ? ' is-failed' : '')
          }
          title={copied ? '已复制' : failed ? '复制失败' : label}
          aria-label={label}
          onClick={(event) => {
            event.preventDefault();
            event.stopPropagation();
            copy();
          }}
        >
          <Icon name={copied ? 'check' : 'copy'} size={15} />
        </button>
        <span className="pi-copy-status" role="status" aria-live="polite">
          {copied ? '已复制' : failed ? '复制失败' : ''}
        </span>
      </span>
    );
  }
  if (compact) {
    return (
      <span className="pi-copy-control">
        <button
          type="button"
          className={'pi-copy-icon' + (copied ? ' is-copied' : failed ? ' is-failed' : '')}
          title={copied ? '已复制' : failed ? '复制失败' : label}
          aria-label={label}
          onClick={(event) => {
            event.preventDefault();
            event.stopPropagation();
            copy();
          }}
        >
          <Icon name={copied ? 'check' : 'copy'} size={13} />
        </button>
        <span className="pi-copy-status" role="status" aria-live="polite">
          {copied ? '已复制' : failed ? '复制失败' : ''}
        </span>
      </span>
    );
  }
  return (
    <button title={label} onClick={copy}>
      {floating && <Icon name={copied ? 'check' : 'copy'} size={14} />}
      {copied ? '已复制' : failed ? '复制失败' : '复制'}
    </button>
  );
}
function BranchIcon() {
  return (
    <svg
      aria-hidden="true"
      width="15"
      height="15"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
      className="ui-icon"
    >
      <circle cx="7" cy="5" r="2.25" />
      <circle cx="7" cy="19" r="2.25" />
      <circle cx="17" cy="7" r="2.25" />
      <path d="M7 7.25v9.5M17 9.25c0 3.5-4.25 4.25-8 4.75" />
    </svg>
  );
}
function SentMaterial({ material }: { material: NonNullable<Message['materials']>[number] }) {
  const ref = useRef<HTMLDialogElement>(null);
  const [zoom, setZoom] = useState(false);
  return (
    <>
      <button className="pi-sent-chip" onClick={() => ref.current?.showModal()} title={material.name}>
        {material.image ? (
          <img className="pi-sent-thumb" src={material.image} alt="" />
        ) : (
          <b className="pi-sent-type">
            {(material.name.split('.').pop() || 'FILE').slice(0, 5).toUpperCase()}
          </b>
        )}
        <span>{material.name}</span>
      </button>
      <dialog
        ref={ref}
        onClose={() => setZoom(false)}
        className="pi-material-dialog"
        aria-label={material.name}
      >
        <header>
          <strong>{material.name}</strong>
          <button onClick={() => ref.current?.close()} aria-label="关闭附件">
            ×
          </button>
        </header>
        <small>发送时的快照</small>
        {material.image ? (
          <img
            src={material.image}
            alt={material.name}
            className={zoom ? 'is-zoomed' : ''}
            role="button"
            tabIndex={0}
            aria-pressed={zoom}
            onKeyDown={(e) => {
              if (e.key === ' ' || e.key === 'Enter') {
                e.preventDefault();
                setZoom((v) => !v);
              }
            }}
            onClick={() => setZoom(!zoom)}
            title="点击缩放"
          />
        ) : (
          <pre>{material.text ?? '无法读取图片快照'}</pre>
        )}
      </dialog>
    </>
  );
}
function ChatMessage({
  initialEstimate,
  sourceReceipts,
  plainTextInput,
  reportSource,
  reference,
  message,
  reactionMode,
  reactions = [],
  feedback,
  quote,
  fork,
  rewind,
  edit,
  openFile,
  openUrl,
  allowSideFork,
  renderMention,
  delivery,
  refused,
  openModelSettings,
  retry,
  retryWithoutImages,
  retryWithoutReadImage,
}: {
  message: Message;
  initialEstimate?: boolean;
  sourceReceipts?: Message[];
  reactionMode?: 'assistant' | 'feedback';
  reactions?: string[];
  feedback?: string;
  reference?: ReactNode;
  reportSource?: Message;
  plainTextInput?: boolean;
  allowSideFork?: boolean;
  renderMention?: (message: Message, part: string) => ReactNode;
  delivery?: PersonalDeliveryPresentation;
  refused: boolean;
  openModelSettings?: () => void;
  retry?: () => Promise<void>;
  retryWithoutImages?: () => Promise<void>;
  retryWithoutReadImage?: () => Promise<void>;
  quote: (m: Message, text: string) => void;
  fork?: (m: Message, side: boolean) => void;
  rewind?: (m: Message) => void;
  edit?: (m: Message, text: string) => Promise<void>;
  openFile: (path: string, messageId?: string, line?: number) => void;
  openUrl: (url: string) => void;
}) {
  const { id: sessionId, personal } = useContext(DeliverySession);
  const priorWorkspace = isPriorWorkspaceMessage(message);
  const body = useRef<HTMLDivElement>(null);
  const { selection, read, close } = useMessageSelection(body, message.text);
  const [feedbackOpen, setFeedbackOpen] = useState(false);
  const feedbackButton = reactionMode && <FeedbackButton saved={feedback} onClick={() => {
    close();
    setFeedbackOpen(true);
  }} />;
  const [reacting, setReacting] = useState(false);
  const reactionInFlight = useRef(false);
  const [reactionError, setReactionError] = useState('');
  const [quoteError, setQuoteError] = useState('');
  const [retrying, setRetrying] = useState<'retry' | 'withoutImages' | 'withoutReadImage'>();
  const [confirming, setConfirming] = useState<'withoutImages' | 'withoutReadImage'>();
  const [retryError, setRetryError] = useState('');
  async function retryMessage(kind: 'retry' | 'withoutImages' | 'withoutReadImage') {
    const action =
      kind === 'retry' ? retry : kind === 'withoutImages' ? retryWithoutImages : retryWithoutReadImage;
    if (!action || retrying) return;
    setRetrying(kind);
    setConfirming(undefined);
    setRetryError('');
    try {
      await action();
    } catch (error) {
      setRetryError(error instanceof Error ? error.message : '重试失败');
    } finally {
      setRetrying(undefined);
    }
  }
  async function react(emoji: string) {
    if (reactionInFlight.current) return;
    reactionInFlight.current = true;
    setReacting(true);
    setReactionError('');
    try {
      await window.friendPi.act({ type: 'react', id: sessionId, messageId: message.id, emoji });
    } catch (error) {
      setReactionError(error instanceof Error ? error.message : '无法保存表情回应');
    } finally {
      reactionInFlight.current = false;
      setReacting(false);
    }
  }
  const reactionProps = {
    selected: reactions,
    busy: reacting,
    onReact: (emoji: string) => void react(emoji),
  };
  const editButton = useRef<HTMLButtonElement>(null);
  const [editText, setEditText] = useState<string>();
  const [editError, setEditError] = useState('');
  const [sendingEdit, setSendingEdit] = useState(false);
  const submitting = useRef(false);
  const composing = useRef(false);
  const editor = useRef<HTMLTextAreaElement>(null);
  const editing = editText !== undefined;
  const canSend = !!edit && !sendingEdit && (!!editText?.trim() || !!message.materials?.length);
  useLayoutEffect(() => {
    if (!editing || !editor.current) return;
    const input = editor.current;
    input.focus();
    input.setSelectionRange(input.value.length, input.value.length);
  }, [editing]);
  function cancelEdit() {
    if (submitting.current) return;
    setEditText(undefined);
    composing.current = false;
    requestAnimationFrame(() => editButton.current?.focus({ preventScroll: true }));
  }
  async function submitEdit() {
    if (!edit || editText === undefined || !canSend || submitting.current || composing.current) return;
    submitting.current = true;
    setSendingEdit(true);
    setEditError('');
    try {
      await edit(message, editText);
      setEditText(undefined);
    } catch (error) {
      setEditError(error instanceof Error ? error.message : '编辑消息发送失败');
    } finally {
      submitting.current = false;
      setSendingEdit(false);
    }
  }
  function requestQuote() {
    const excerpt = selection?.text ?? messageSelection(body.current)?.text;
    const range = document.getSelection();
    if (!excerpt && range?.rangeCount && !range.isCollapsed && body.current &&
        range.getRangeAt(0).intersectsNode(body.current)) {
      setQuoteError('请在同一条消息中选择一段正文。');
      return;
    }
    const text = excerpt ?? message.text;
    // A delivery may combine several public fragments. Only a verifiable excerpt
    // can be quoted. Never replace a failed selection with the entire message.
    if (reportSource || excerpt) {
      try {
        resolveQuote(quoteMessage(message, text), [reportSource ?? message]);
      } catch {
        setQuoteError(reportSource ? '请选择汇报中的一段原文再引用。' : '请选择消息中的一段连续原文再引用。');
        close();
        return;
      }
    }
    setQuoteError('');
    close();
    quote(message, text);
  }
  const author = personal && message.role === 'assistant' ? '个人助理' : messageAuthor(message);
  const markdownLinks = {
    renderText: renderMention ? (part: string) => renderMention(message, part) : undefined,
    onOpenUrl: openUrl,
    // Local links in a previous directory's answer must not resolve in the current workspace.
    onOpenFile: priorWorkspace ? undefined : (path: string) => openFile(path, message.id),
    locateSnippet: priorWorkspace || personal || !sourceReceipts ? undefined
      : (source: string) => matchSnippet(source, sourceReceipts),
    onOpenLine: priorWorkspace || personal ? undefined : (path: string, line: number) => {
      if (safeReadTargetPath(path)) openFile(path, message.id, line);
    },
  };
  return (
    <article
      className={
        'pi-message pi-message-' +
        message.role +
        (message.error ? ' is-error' : '') +
        (editing ? ' is-editing' : '') +
        (reactionMode === 'assistant' ? ' pi-reaction-message' : '') +
        (reactionMode === 'feedback' && reactions.length ? ' has-feedback' : '')
      }
      id={'msg-' + message.id}
      data-message-id={message.id}
      data-personal-delivery={message.personalDelivery?.id === message.id || undefined}
    >
      {message.role === 'assistant' && (
        <div className="pi-reply-heading">
          <FriendMark size={27} /><strong>Friend</strong>
          {author && <span className="pi-message-author" title={'本条回复由 ' + author + ' 作出'}>{author}</span>}
          <time>{formatTime(message.at)}</time>
          {initialEstimate && <span className="pi-card-initial">初始估算</span>}
        </div>
      )}
      {message.role === 'assistant' && message.error && (
        <div className="pi-message-error">
          回复失败 · {formatTime(message.at)}
          {refused && <div role="status">{requestRefusedHint}</div>}
        </div>
      )}
      {message.role === 'assistant' &&
        message.error &&
        ((refused && openModelSettings) || retry || retryWithoutImages || retryWithoutReadImage) && (
          <div className="pi-message-retry">
            {refused && openModelSettings && (
              <button type="button" onClick={openModelSettings} disabled={!!retrying}>检查模型设置</button>
            )}
            {retry && (
              <button type="button" onClick={() => void retryMessage('retry')} disabled={!!retrying}>
                {retrying === 'retry' ? '正在重试…' : '重试'}
              </button>
            )}
            {retryWithoutImages && (
              <button
                type="button"
                title="如果请求因图片过大被拒（例如 413），可以去掉这条消息里的图片后重新发送。"
                onClick={() => {
                  setRetryError('');
                  setConfirming('withoutImages');
                }}
                disabled={!!retrying}
              >
                {retrying === 'withoutImages' ? '正在去掉图片重试…' : '去掉图片重试'}
              </button>
            )}
            {retryWithoutReadImage && (
              <button
                type="button"
                title="如果本轮因 read_image 工具图片触发 413，可创建禁用读图工具的分支重试。"
                onClick={() => {
                  setRetryError('');
                  setConfirming('withoutReadImage');
                }}
                disabled={!!retrying}
              >
                {retrying === 'withoutReadImage' ? '正在禁用读图工具并重试…' : '禁用读图工具并重试'}
              </button>
            )}
            {confirming === 'withoutImages' && retryWithoutImages && (
              <div className="pi-retry-confirm" role="alertdialog" aria-label="确认去掉图片重试">
                <span>
                  须确认：新分支将缺失这条消息中的图片证据（图片快照与图片附件），只保留文字和其他附件；原会话不变。
                </span>
                <button
                  type="button"
                  disabled={!!retrying}
                  onClick={() => void retryMessage('withoutImages')}
                >
                  确认去掉图片重试
                </button>
                <button
                  type="button"
                  disabled={!!retrying}
                  onClick={() => {
                    setConfirming(undefined);
                    setRetryError('');
                  }}
                >
                  取消
                </button>
              </div>
            )}
            {confirming === 'withoutReadImage' && retryWithoutReadImage && (
              <div className="pi-retry-confirm" role="alertdialog" aria-label="确认禁用读图工具并重试">
                <span>
                  须确认：新分支将禁用 read_image 工具，缺失本轮 read_image
                  已读取的图片和工具回执证据；原会话不变。
                </span>
                <button
                  type="button"
                  disabled={!!retrying}
                  onClick={() => void retryMessage('withoutReadImage')}
                >
                  确认禁用读图工具并重试
                </button>
                <button
                  type="button"
                  disabled={!!retrying}
                  onClick={() => {
                    setConfirming(undefined);
                    setRetryError('');
                  }}
                >
                  取消
                </button>
              </div>
            )}
            {retryError && <span role="alert">{retryError}</span>}
          </div>
        )}
      {message.role === 'user' && reference}
      {message.role === 'user' && message.replyTo && <MessageQuoteCard quote={message.replyTo} />}
      {message.role === 'user' && message.taskOrigin && (
        <span className="pi-task-origin">
          <Icon
            name={
              message.taskOrigin === 'assistant'
                ? 'smart'
                : message.taskOrigin === 'retry'
                  ? 'history'
                  : 'schedule'
            }
            size={13}
          />
          {{ assistant: '由助理发送', scheduled: '定时触发', retry: '任务补跑', folder: '目录变化', calendar: '历史触发', feishu: '飞书角标增加', wechat: '微信角标增加' }[message.taskOrigin]}
        </span>
      )}
      <div className="pi-message-body" ref={body} hidden={refused && personal}
        onMouseUp={editing || message.error || message.running ? undefined : read}
        onKeyUp={editing || message.error || message.running ? undefined : read}>
        {message.role === 'assistant' && message.error ? (
          !(refused && personal) && <details className="pi-model-error">
            <summary>{refused ? '查看错误详情' : '本次回复中断，查看错误详情'}</summary>
            <pre>{refused ? 'HTTP 403' : message.text}</pre>
          </details>
        ) : message.role === 'assistant' ? (
          reportSource && message.personalDelivery?.verification && message.personalDelivery.id === message.id ?
            <VerificationReceipt report={message.personalDelivery} /> :
          message.planDocument ? <PlanSummary document={message.planDocument} receipt={message} /> :
          delivery ? <PersonalDeliveryReceipt delivery={delivery} {...markdownLinks} /> : (
            <>
              {message.personalDelivery ? (
                <DeliveryFigure message={message}>
                  <Markdown text={message.text} chapterNavigation {...markdownLinks} />
                </DeliveryFigure>
              ) : <OutgoingReply id={message.id}><Markdown text={message.text} chapterNavigation {...markdownLinks} /></OutgoingReply>}
              {message.personalDelivery?.id === message.id && <ReviewNotes report={message.personalDelivery} />}
            </>
          )
        ) : (
          <>
            {message.materials?.map((material, i) => (
              <SentMaterial key={i} material={material} />
            ))}
            {editing ? (
              <div className="pi-message-editor">
                <textarea
                  ref={editor}
                  aria-label="编辑消息"
                  value={editText}
                  maxLength={180000}
                  rows={Math.min(8, Math.max(3, (editText ?? '').split('\n').length))}
                  readOnly={sendingEdit}
                  onChange={(e) => {
                    setEditError('');
                    setEditText(e.target.value);
                  }}
                  onCompositionStart={() => {
                    composing.current = true;
                  }}
                  onCompositionEnd={() => {
                    composing.current = false;
                  }}
                  onKeyDown={(e) => {
                    if (composing.current || e.nativeEvent.isComposing || e.keyCode === 229) {
                      e.stopPropagation();
                      return;
                    }
                    if (e.key !== 'Escape' && e.key !== 'Enter') return;
                    e.stopPropagation();
                    if (e.key === 'Escape') {
                      e.preventDefault();
                      cancelEdit();
                    } else if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey) {
                      e.preventDefault();
                      if (!e.repeat) void submitEdit();
                    }
                  }}
                />
                {editError && (
                  <div className="pi-message-editor-error" role="alert">
                    {editError}
                  </div>
                )}
                {!edit && !sendingEdit && <small>请在会话空闲时发送当前最后一条消息。</small>}
                <div className="pi-message-editor-controls">
                  <button type="button" className="pi-button" disabled={sendingEdit} onClick={cancelEdit}>
                    取消
                  </button>
                  <button
                    type="button"
                    className="pi-button pi-primary"
                    disabled={!canSend}
                    onClick={() => void submitEdit()}
                  >
                    {sendingEdit ? '正在创建分支…' : '在新分支发送'}
                  </button>
                </div>
              </div>
            ) : (
              message.text && <UserText text={message.text} plain={plainTextInput} onOpenUrl={openUrl} />
            )}
          </>
        )}
        <Evidence message={message} openFile={openFile} openUrl={openUrl} />
      </div>
      {reactionMode === 'assistant' && <ReactionBadges {...reactionProps} />}
      {reactionError && (
        <small className="pi-reaction-error" role="alert">
          {reactionError}
        </small>
      )}
      {quoteError && <small role="status">{quoteError}</small>}
      {feedbackOpen && reactionMode && <ReplyFeedback sessionId={sessionId} messageId={message.id}
        saved={feedback} onClose={() => setFeedbackOpen(false)} />}
      {selection && !editing && (
        <div className="pi-selection-actions" role="group" aria-label="选中文字操作"
          style={{ left: 'clamp(118px, ' + selection.x + 'px, 100vw - 118px)', top: selection.y }} onMouseDown={event => event.preventDefault()}>
          <CopyButton text={selection.text} floating label="复制选中文字" />
          <button type="button" onClick={requestQuote} title="引用选中文字"><Icon name="reply" size={15} />引用</button>
          {feedbackButton}
        </div>
      )}
      {!editing && (
        <div
          className={'pi-message-actions' + (reactionMode === 'assistant' ? '' : ' pi-message-toolbar')}
          role={reactionMode === 'assistant' ? undefined : 'group'}
          aria-label={
            reactionMode === 'assistant'
              ? undefined
              : message.role === 'assistant'
                ? '回复操作'
                : '用户消息操作'
          }
        >
          {message.role !== 'assistant' && <time>{formatTime(message.at)}</time>}
          {reactionMode === 'assistant' ? (
            <>
              <ReactionPicker {...reactionProps} />
              {feedbackButton}
              <CopyButton text={message.text} floating />
              {message.text.trim() && !message.error && (
                <button
                  title="引用消息或选中的文本"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={requestQuote}
                >
                  <Icon name="reply" size={14} />
                  引用
                </button>
              )}
              {edit && (
                <button
                  ref={editButton}
                  onClick={() => {
                    setEditError('');
                    setEditText(message.text);
                  }}
                >
                  编辑
                </button>
              )}
              {message.role === 'user' && message.entryId && rewind && !priorWorkspace && (
                <button title="从此处回退会话及文件" onClick={() => rewind(message)}>
                  从此处回退
                </button>
              )}
              {message.entryId && fork && (
                <>
                  <button title="从此消息创建分支" onClick={() => fork(message, false)}>
                    分支
                  </button>
                  {allowSideFork !== false && (
                    <button title="在侧边继续讨论" onClick={() => fork(message, true)}>
                      侧聊
                    </button>
                  )}
                </>
              )}
            </>
          ) : message.role === 'assistant' ? (
            <>
              <CopyButton text={refused && !personal ? requestRefusedHint + '\nHTTP 403' : message.text} iconOnly label="复制" />
              {reactionMode === 'feedback' && <FeedbackButtons {...reactionProps} />}
              {feedbackButton}
              {message.entryId && fork && (
                <button
                  type="button"
                  className="pi-message-icon-button"
                  aria-label="复制为新会话"
                  title="复制为新会话"
                  onClick={() => fork(message, false)}
                >
                  <Icon name="chat" size={15} />
                </button>
              )}
              {message.text.trim() && !message.error && (
                <button
                  type="button"
                  className="pi-message-icon-button"
                  aria-label="引用"
                  title="引用"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={requestQuote}
                >
                  <Icon name="reply" size={15} />
                </button>
              )}
              {message.entryId && fork && allowSideFork !== false && (
                <button
                  type="button"
                  className="pi-message-icon-button"
                  aria-label="侧聊"
                  title="侧聊"
                  onClick={() => fork(message, true)}
                >
                  <Icon name="sidebar" size={15} />
                </button>
              )}
            </>
          ) : (
            <>
              {message.role === 'user' && message.entryId && rewind && !priorWorkspace && (
                <button
                  type="button"
                  className="pi-message-icon-button"
                  aria-label="从此处回退"
                  title="从此处回退"
                  onClick={() => rewind(message)}
                >
                  <Icon name="history" size={15} />
                </button>
              )}
              {edit && (
                <button
                  ref={editButton}
                  type="button"
                  className="pi-message-icon-button"
                  aria-label="编辑"
                  title="编辑"
                  onClick={() => {
                    setEditError('');
                    setEditText(message.text);
                  }}
                >
                  <Icon name="compose" size={15} />
                </button>
              )}
              <CopyButton text={message.text} iconOnly label="复制" />
              {message.text.trim() && !message.error && (
                <button
                  type="button"
                  className="pi-message-icon-button"
                  aria-label="引用"
                  title="引用"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={requestQuote}
                >
                  <Icon name="reply" size={15} />
                </button>
              )}
              {message.entryId && fork && (
                <>
                  <button
                    type="button"
                    className="pi-message-icon-button"
                    aria-label="分支"
                    title="分支"
                    onClick={() => fork(message, false)}
                  >
                    <BranchIcon />
                  </button>
                  {allowSideFork !== false && (
                    <button
                      type="button"
                      className="pi-message-icon-button"
                      aria-label="侧聊"
                      title="侧聊"
                      onClick={() => fork(message, true)}
                    >
                      <Icon name="sidebar" size={15} />
                    </button>
                  )}
                </>
              )}
            </>
          )}
        </div>
      )}
    </article>
  );
}

type TimelineGroup =
  | { kind: 'message'; message: Message }
  | { kind: 'turn-end'; turnId: string }
  | { kind: 'tools'; key: string; messages: Message[]; start: number; end: number; current?: boolean };
function timeline(messages: Message[], awaitingRetry: boolean): TimelineGroup[] {
  const groups: TimelineGroup[] = [];
  let trace: Extract<TimelineGroup, { kind: 'tools' }> | undefined;
  let start = 0;
  let turn = '';
  let userTurn = 'initial';
  for (const [index, message] of messages.entries()) {
    if (message.backgroundStart !== undefined) {
      trace = undefined;
      start = message.backgroundStart;
      turn = `background:${start}`;
    }
    if (message.role === 'user') {
      groups.push({ kind: 'turn-end', turnId: userTurn });
      userTurn = message.id;
      trace = undefined;
      start = message.at;
      turn = message.id;
    }
    // Pi stores each failed attempt. Keep partial text and the final unresolved
    // failure, without repeating red banners for a successful retry in this turn.
    if (message.emptyFailure) {
      const next = messages[index + 1];
      if (next ? next.role !== 'user' && next.backgroundStart === undefined : awaitingRetry) continue;
    }
    if (trace) trace.end = message.at;
    if (message.role === 'tool') {
      if (!trace) {
        trace = {
          kind: 'tools',
          key: `${turn}:${message.callId || message.id}`,
          messages: [],
          start: start || message.at,
          end: message.at,
        };
        groups.push(trace);
      }
      trace.messages.push(message);
    } else if (message.text || message.materials?.length || message.file || message.sources?.length) {
      groups.push({ kind: 'message', message });
    }
  }
  if (trace) trace.current = true;
  groups.push({ kind: 'turn-end', turnId: userTurn });
  return groups;
}
function ToolTrace({
  cardAnswers,
  grouped,
  recovered,
  onQuote,
  onDraft,
  initiallyOpen,
  live,
  messages,
  start,
  end,
  view,
  openFile,
  openUrl,
  onSelectSession,
  sessions,
}: {
  cardAnswers: ReadonlyMap<string, Message>;
  grouped?: ReadonlySet<Message>;
  recovered?: ReadonlySet<Message>;
  onDraft?: (text: string) => void;
  onQuote: (message: Message, selection: string) => void;
  initiallyOpen?: boolean;
  live?: boolean;
  messages: Message[];
  start: number;
  end: number;
  view: View;
  openFile: (path: string, messageId?: string) => void;
  openUrl: (url: string) => void;
  onSelectSession?: (id: string) => void;
  sessions: Session[];
}) {
  // The headline can reflect a later recovery. Keep raw receipts, counts and filters intact below it.
  const activity = traceActivity(messages, view.pending);
  const { active, waiting, failures } = activity;
  const remaining = recovered ? messages.filter((message) => !recovered.has(message)) : messages;
  const resumed = remaining.length !== messages.length;
  const headline = resumed ? traceActivity(remaining, view.pending) : activity;
  const [failuresOnly, setFailuresOnly] = useState(false);
  const filtering = failuresOnly && failures > 0;
  const chronology = useRef<HTMLDivElement>(null);
  const [allOpen, setAllOpen] = useState(false);
  const visibleSteps = () =>
    Array.from(
      chronology.current?.querySelectorAll<HTMLDetailsElement>(
        ':scope > .pi-tool-card:not([hidden]) > details',
      ) ?? [],
    );
  const syncAllOpen = () => {
    const steps = visibleSteps();
    setAllOpen(steps.length > 0 && steps.every((step) => step.open));
  };
  useEffect(() => {
    if (failures === 0) setFailuresOnly(false);
  }, [failures]);
  useLayoutEffect(() => {
    const node = chronology.current;
    if (!node || !filtering) return;
    const reveal = (event: Event) => {
      const card = event.target instanceof Element ? event.target.closest('.pi-tool-card[hidden]') : null;
      if (card?.parentElement === node) setFailuresOnly(false);
    };
    node.addEventListener(REVEAL_FILTERED_STEP, reveal);
    return () => node.removeEventListener(REVEAL_FILTERED_STEP, reveal);
  }, [filtering]);
  useEffect(() => {
    syncAllOpen();
  }, [messages.length, filtering, failures]);
  const toggleAllSteps = () => {
    const steps = visibleSteps();
    const next = !steps.every((step) => step.open);
    for (const step of steps) step.open = next;
    syncAllOpen();
  };
  const ordinary = view.session.kind === 'chat';
  const { personal } = useContext(DeliverySession);
  const pending = active && view.pending.find((item) => item.callId && item.callId === active.callId);
  const running = messages.filter((message) => message.running).length;
  const last = messages.at(-1);
  const publicPath = active?.file || (pending?.risk !== 'execute' && pending?.target);
  // The full plan target includes its integrity hash. Keep that exact value in
  // the approval disclosure, not in the collapsed progress label.
  const target = ordinary && pending?.risk === 'plan' && pending.tool === 'confirm_plan'
    ? nameOf(view.session.workspace)
    : publicPath ? nameOf(publicPath) : undefined;
  const [located, setLocated] = useState<string>();
  const jump = (id: string) => {
    const card = chronology.current?.querySelector<HTMLElement>('[data-message-id="' + CSS.escape(id) + '"]');
    const detail = card?.querySelector('details');
    if (!card || !detail) return;
    if (card.hidden) setFailuresOnly(false);
    setLocated(id);
    detail.open = true;
    requestAnimationFrame(() => {
      if (!card.isConnected) return;
      card.querySelector('summary')?.scrollIntoView({ block: 'center', behavior: 'instant' });
    });
  };
  // Native disclosure retains user selections on stream updates and applies changed defaults.
  const summary = active
    ? waiting || '正在' + toolName(active.tool)
    : live
      ? view.delta
        ? '正在回复'
        : '正在处理'
      : '共执行 ' + duration(Math.max(0, end - start));
  const operations = traceOperations(messages);
  const overview = traceOverview(messages, view.pending);
  const summaryDetail = resumed ? traceOverview(remaining, view.pending) : active
    ? (waiting ? toolName(active.tool) : '') + (target ? (waiting ? ' · ' : '') + target : '')
    : live && last ? '最近 · ' + toolName(last.tool) + ' ' + toolStatus(last)
    : messages.length === 1 && !failures ? toolName(last?.tool) : overview;
  const children = !personal && onSelectSession ? delegatedReceipts(messages, view.session.id, sessions) : [];
  return (
    <section className={personal ? 'pi-chat-materials' : 'pi-tool-trace pi-execution-trace'} data-ordinary={ordinary}>
      {!personal && <details className="pi-tool-trace-collapse" open={initiallyOpen}>
        <summary>
          <span className="pi-trace-heading">
            {(live || active) && (
              <span className={'pi-status-dot ' + (waiting ? 'is-warning' : 'is-running')} />
            )}
            {summary}
            {live && <Elapsed since={start} />}
            {ordinary && <span className="pi-trace-count">{messages.length} 步{running > 1 && ' · ' + running + ' 项并行'}</span>}
            {resumed && <span> · 等待中断后已汇总</span>}
            {headline.stop && !active && <span> · {toolStatus(headline.stop)}</span>}
            {headline.failures > 0 && <span className="pi-tool-error-count"> · {headline.failures} 项失败</span>}
          </span>
          {ordinary && summaryDetail && (live || failures || !messages.some(m => grouped?.has(m))) && <span className="pi-trace-brief" title={summaryDetail.slice(0, 500)}>
            {summaryDetail.slice(0, 180)}
          </span>}
        </summary>
        <div className="pi-tool-trace-body">
          <details className="pi-trace-steps" open>
            <summary
              className="pi-trace-operations"
              title={overview + '\n调用次数 · ' + operations}
              hidden={messages.length === 1}
            >
              {overview}
            </summary>
            {messages.length > 1 && (
              <div className="pi-trace-filter-row" role="group" aria-label="执行记录筛选">
                {ordinary && <TraceNavigation messages={messages} pending={view.pending} onLocate={jump} onClose={() => setLocated(undefined)} />}
                {ordinary && active && (
                  <button type="button" onClick={() => jump(active.id)}>定位当前步骤</button>
                )}
                {failures > 0 && (
                  <button
                    type="button"
                    aria-label="仅看失败"
                    aria-pressed={filtering}
                    onClick={() => setFailuresOnly((value) => !value)}
                  >
                    仅看失败 · {failures}
                  </button>
                )}
                <button
                  type="button"
                  aria-label={allOpen ? '收起全部步骤' : '展开全部步骤'}
                  onClick={toggleAllSteps}
                >
                  {allOpen ? '收起全部步骤' : '展开全部步骤'}
                </button>
              </div>
            )}
            <div className="pi-trace-chronology" ref={chronology}>
              {messages.map((message, index) => (
                <ToolMessage
                  pending={view.pending}
                  key={`${message.callId || message.id}:${index}`}
                  message={message}
                  hidden={filtering && !toolFailed(message)}
                  located={message.id === located}
                  onToggle={syncAllOpen}
                  openFile={openFile}
                  openUrl={openUrl}
                />
              ))}
            </div>
          </details>
        </div>
      </details>}
      {view.session.kind === 'task' && messages.filter(m => !m.running && !m.priorWorkspace &&
        m.projectChange?.recoveryRecord && m.projectChange.totalChanges > 0 &&
        ['conflict', 'retained'].includes(m.projectChange.status)).map(m => (
          <button type="button" key={m.id} className="pi-candidate-open" onClick={() => {
            const steps = chronology.current?.closest('details');
            const trace = steps?.closest('.pi-tool-trace-collapse');
            if (trace instanceof HTMLDetailsElement) trace.open = true;
            if (steps) steps.open = true;
            jump(m.id);
          }}>
            {m.outcome === 'unknown' ? '定位待核对记录' : '定位保留候选'} · {m.projectChange!.changes[0]?.path}
            {m.projectChange!.totalChanges > 1 && ` 等 ${m.projectChange!.totalChanges} 项`}
          </button>
        ))}
      {messages
        .filter((m) => m.role === 'tool' && (m.tool === 'show_ui' || m.tool === 'show_widget') && !m.error && !m.running)
        .map((m) => m.tool === 'show_ui' ? (
          <GeneratedUI key={m.id} sessionId={view.session.id} message={m} reply={cardAnswers.get(m.id)} onDraft={onDraft} />
        ) : m.widget ? (
          <LivingCard key={m.id} spec={m.widget} review={m.widgetReview} sessionId={view.session.id} messageId={m.id} onDraft={onDraft} onEdit={(selection) => onQuote(m, selection)} />
        ) : <p key={m.id}>{m.text}</p>)}
      {ordinary && !personal && messages.map(m => m.tool === 'confirm_plan' && !m.running && m.planDocument &&
        <PlanSummary key={m.id} document={m.planDocument} receipt={m} />)}
      {messages.map(m => m.tool === 'ask_user' && !m.running && !m.error && m.automaticChoice &&
        <AutomaticAnswer key={m.id} choice={m.automaticChoice} onDraft={onDraft} />)}
      {!personal && live && <LivePlan messages={messages} />}
      {messages.some((m) => m.resultStatus === 'empty' && (m.searchAttempts?.length ?? 0) < 2) && (
        <small className="pi-net-notice">本轮有检索未命中结果</small>
      )}
      {messages.some((m) => m.truncated && m.sources?.length) && (
        <small className="pi-net-notice">部分网页只读取了节选</small>
      )}
      {[
        ...new Set(
          messages
            .filter(
              (m) =>
                m.error &&
                toolStatus(m) === '失败' &&
                ['fetch_url', 'academic_search', 'web_search'].includes(m.tool ?? '') &&
                // A summarized fallback already explains these failures without repeating them.
                (m.searchAttempts?.length ?? 0) < 2,
            )
            .map(
              (m) =>
                toolName(m.tool) +
                ' · ' +
                (m.failureKind === 'rate_limited'
                  ? '接口限流，本轮已停止重复请求'
                  : m.failureKind === 'verification'
                    ? '服务要求人机验证，已暂停重复请求。请稍后再试或更换检索来源'
                    : m.text.slice(0, 140)),
            ),
        ),
      ].map((notice) => (
        <small className="pi-net-notice" key={notice}>
          {notice}
        </small>
      ))}
      {messages.map((message) => (
        <SearchFallback key={'fallback:' + message.id} message={message} />
      ))}
      <Citations messages={messages} openUrl={openUrl} />
      {messages.map((message) => (
        <Fragment key={message.id}>
          {!grouped?.has(message) && (isAppliedFileChange(message) || isPriorFileSnapshot(message)) && (
            <Evidence message={message} openFile={openFile} openUrl={openUrl} />
          )}
          {(message.tool === 'show_chart' || message.tool === 'show_image') && (
            <DisplayCard id={view.session.id} message={message} />
          )}
        </Fragment>
      ))}
      {!personal && onSelectSession &&
        (view.session.kind === 'chat' ? (
          <DelegatedTaskGroup
            receipts={children}
            optional={optionalWaitPeers(view, messages, recovered)}
            onSelectSession={onSelectSession}
          />
        ) : (
          children.map((receipt) => (
            <DelegatedTaskCard key={receipt.session.id} receipt={receipt} onSelectSession={onSelectSession} />
          ))
        ))}
    </section>
  );
}
function managerActivity(messages: Message[]) {
  const last = messages.at(-1);
  if (last?.role === 'user') return '已收到，正在整理思路';
  if (last?.role === 'tool' && last.running) return '正在' + toolName(last.tool);
  if (last?.role === 'tool' && !last.error) {
    if (last.tool === 'task_inspect' || last.tool === 'task_review') return '正在核对任务结果';
    if (last.tool === 'task_create' || last.tool === 'task_continue') {
      try {
        const receipt = JSON.parse(last.text);
        if (receipt.status === 'waitingForProject') return '等待选择项目';
        if (receipt.taskId && receipt.sessionId && receipt.runId) return '已派发，正在跟进';
      } catch { /* A partial receipt does not confirm dispatch. */ }
    }
  }
  return '正在处理';
}
export function Conversation({
  workReview,
  act,
  onTrace,
  onDraft,
  plainTextInput,
  expandTools,
  view,
  personalMainChat,
  readingMemory,
  readingCache,
  onQuote,
  onFork,
  onRewind,
  onEdit,
  onModelSettings,
  onRetry,
  onRetryWithoutImages,
  onRetryWithoutReadImage,
  onOpenFile,
  onOpenChanges,
  onOpenUrl,
  onNewProject,
  renderExtra,
  renderReference,
  renderCompanionReference,
  companionTimeline,
  renderMention,
  renderRelated,
  reportReceipts,
  handoffCards,
  renderHandoff,
  reportJump,
  onReportMissing,
  allowSideFork,
  sessions = [],
  onSelectSession,
}: {
  workReview?: ReviewActions;
  act: Act;
  onTrace?: (id: string) => void;
  onDraft?: (text: string) => void;
  expandTools?: boolean;
  view: View;
  personalMainChat?: boolean;
  readingMemory?: { current: ConversationReading | undefined };
  readingCache?: Map<string, ConversationReading>;
  plainTextInput?: boolean;
  onQuote: (message: Message, text: string) => void;
  onFork?: (message: Message, side: boolean) => void;
  onRewind?: (message: Message) => void;
  onEdit?: (message: Message, text: string) => Promise<void>;
  onModelSettings?: () => void;
  onRetry?: (message: Message) => Promise<void>;
  onRetryWithoutImages?: (message: Message) => Promise<void>;
  onRetryWithoutReadImage?: (message: Message) => Promise<void>;
  onOpenFile: (path: string, messageId?: string, line?: number) => void;
  onOpenChanges?: (turnId: string) => void;
  onOpenUrl: (url: string) => void;
  onNewProject?: () => void;
  renderExtra?: (message: Message) => ReactNode;
  renderCompanionReference?: (ref: NonNullable<Message['companionRef']>) => ReactNode;
  companionTimeline?: { messages: Message[]; render: (id: string) => ReactNode };
  renderRelated?: (message: Message) => ReactNode;
  renderMention?: (message: Message, part: string) => ReactNode;
  reportReceipts?: ReadonlyMap<string, ReceiptCard[]>;
  handoffCards?: ReadonlyMap<string, import('../shared').Task>;
  renderHandoff?: (task: import('../shared').Task) => ReactNode;
  reportJump?: { owner: string; id: string; textOnly?: true };
  onReportMissing?: () => void;
  allowSideFork?: boolean;
  renderReference?: (ref: NonNullable<Message['taskReference']>) => ReactNode;
  sessions?: Session[];
  onSelectSession?: (id: string) => void;
}) {
  const sideChat = useContext(SideChatMessages);
  const scroll = useRef<HTMLDivElement>(null);
  const column = useRef<HTMLDivElement>(null);
  const lastJumpWasUp = useRef(false);
  const gesture = useRef(false);
  const hidden = useRef(false);
  const localReading = useRef(new Map<string, ConversationReading>());
  const positions = readingCache ?? localReading.current;
  const [scrolledAway, setScrolledAway] = useState(false);
  const [previousReading, setPreviousReading] = useState<ConversationReading>();
  const [newContent, flagNew] = useState(false);
  const [unread, setUnread] = useState(0);
  const [longAnswer, setLongAnswer] = useState(false);
  const [currentTurn, setCurrentTurn] = useState(-1);
  const displayMessages = personalMainChat && companionTimeline ? companionTimeline.messages : view.messages;
  const newest = view.messages.at(-1);
  const lastUser = view.messages.findLast((message) => message.role === 'user');
  const submitting =
    view.submission && !view.submission.recorded
      ? view.queue.find((item) => item.id === view.submission?.id && item.status === 'queued')
      : undefined;
  const since = view.submission?.at ?? (view.session.status === 'starting' ? undefined : lastUser?.at);
  const session = view.session;
  const editable =
    !!onEdit &&
    session.kind === 'chat' &&
    !session.managed &&
    !session.taskId &&
    !session.isChild &&
    !session.takeover &&
    !session.archived &&
    !session.delegationRoot &&
    !isBusy(view) &&
    !view.pending.length &&
    !view.queue.length &&
    !view.unresolved?.length &&
    lastUser?.entryId &&
    lastUser.id === lastUser.entryId &&
    !lastUser.taskReference &&
    !lastUser.taskOrigin;
  const lastUserIndex = lastUser ? view.messages.lastIndexOf(lastUser) : -1;
  const toolsAfterLastUser =
    lastUserIndex >= 0
      ? view.messages.slice(lastUserIndex + 1).filter((message) => message.role === 'tool')
      : [];
  const hasToolsAfterLastUser = toolsAfterLastUser.length > 0;
  const readImageOnlyAfterLastUser =
    hasToolsAfterLastUser &&
    toolsAfterLastUser.every((message) => message.tool === 'read_image' && !message.error);
  const retryAllowed = editable && session.status === 'failed' && !session.quota && !hasToolsAfterLastUser;
  const retryUser = onRetry && retryAllowed ? lastUser : undefined;
  const lastUserHasImage = !!lastUser?.materials?.some((material) => material.image);
  const lastUserHasTextAfterImages =
    !!lastUser?.text.trim() ||
    !!lastUser?.materials?.some((material) => !material.image) ||
    !!lastUser?.replyTo;
  const retryWithoutImagesUser =
    onRetryWithoutImages && retryAllowed && lastUserHasImage && lastUserHasTextAfterImages
      ? lastUser
      : undefined;
  const retryWithoutReadImageUser =
    onRetryWithoutReadImage &&
    editable &&
    session.status === 'failed' &&
    !session.quota &&
    readImageOnlyAfterLastUser &&
    !!newest &&
    isHttp413Error(newest) &&
    !retryWithoutImagesUser
      ? lastUser
      : undefined;
  const awaitingRetry = !!session.quota || isBusy(view);
  const groups = useMemo(() => timeline(displayMessages, awaitingRetry).filter(group =>
    !(group.kind === 'message' && group.message.role === 'assistant' && reportReceipts &&
      group.message.personalDelivery?.id === group.message.id && !reportReceipts.has(group.message.id))),
  [displayMessages, awaitingRetry, reportReceipts]);
  const replies = useMemo(() => groups.flatMap(group =>
    group.kind === 'message' && group.message.role === 'assistant' ? [group.message] : []), [groups]);
  const cardLinks = useMemo(() => cardReplies(view.messages), [view.messages]);
  const sources = useMemo(() => personalMainChat ? undefined : replySources(view.messages), [personalMainChat, view.messages]);
  const recovered = useMemo(() => recoveredWaitSteps(view), [view]);
  const traceUnderway =
    view.session.status !== 'starting' &&
    isBusy(view) &&
    groups.some((group) => group.kind === 'tools' && group.current);
  const turns = useMemo(
    () => (session.kind === 'assistant' ? [] : changeTurns(view.messages)),
    [session.kind, view.messages],
  );
  const executions = useMemo(() => workReview ? executionTurns(view.messages).turns : undefined, [!!workReview, view.messages]);
  const summaries = useMemo(() => new Map(turns.map((turn) => [turn.id, turn])), [turns]);
  const fileReceipts = useMemo(() => turns.flatMap((turn) => turn.changes), [turns]);
  const lookupDiff = useSnapshotDiffs(fileReceipts);
  const grouped = useMemo(() => {
    const cards = new Set<Message>();
    if (!workReview) return cards;
    for (const turn of turns) {
      const entry = focusReceipt(turn);
      if (entry && (turn !== turns[0] || (!awaitingRetry && !isBusy(view)))) cards.add(entry);
    }
    return cards;
  }, [turns, !!workReview, awaitingRetry, isBusy(view)]);
  function turnSummary(turnId: string) {
    const turn = summaries.get(turnId);
    if (!turn?.changes.length || (turn === turns[0] && isBusy(view))) return null;
    const user = view.messages.find(
      (message) => message.id === turnId && message.role === 'user' && message.entryId,
    );
    const entry = turn.changes[0];
    if (workReview && grouped.has(entry)) {
      return <WorkReview key={view.session.id + ':focus:' + turnId} view={view} turn={turn}
        lookup={lookupDiff} actions={workReview} latest={turn.id === lastUser?.id}
        grouped={{
          file: <Evidence message={entry} openFile={onOpenFile} openUrl={onOpenUrl} />,
          openFile: () => onOpenFile(entry.file!, entry.id),
          changes: onOpenChanges ? () => onOpenChanges(turnId) : undefined,
          rewind: user && !isPriorWorkspaceMessage(user) && onRewind ? () => onRewind(user) : undefined,
        }} />;
    }
    return (
      <Fragment key={view.session.id + ':files:' + turnId}>
        <TurnFileSummary
          compact={!!workReview}
          turn={turn}
          lookup={lookupDiff}
          openFile={onOpenFile}
          openChanges={onOpenChanges}
          rewind={user && !isPriorWorkspaceMessage(user) && onRewind ? () => onRewind(user) : undefined}
        />
        {workReview && turn.id === lastUser?.id && (
          <WorkReview view={view} turn={turn} lookup={lookupDiff} actions={workReview} />
        )}
      </Fragment>
    );
  }
  const questions = useMemo(() => view.messages.filter(isTurnQuestion), [view.messages]);
  function measure(outer: HTMLDivElement) {
    if (!outer.clientHeight) return;
    const top = outer.getBoundingClientRect().top;
    const questionNodes = outer.querySelectorAll<HTMLElement>('.pi-message-user[data-message-id]');
    const atBottom = outer.scrollHeight - outer.scrollTop - outer.clientHeight < 2;
    setCurrentTurn(
      activeTurn(
        Array.from(questionNodes, (node) => node.getBoundingClientRect().top - top),
        outer.clientHeight * 0.28,
        atBottom,
      ),
    );
    const replies = outer.querySelectorAll<HTMLElement>('.pi-message-assistant');
    const last = Array.from(replies).findLast(reply => reply.getClientRects().length > 0);
    setLongAnswer(!!last && last.offsetHeight > outer.clientHeight * 0.9);
  }
  function position() {
    return readingMemory ? readingMemory.current : positions.get(session.id);
  }
  const releasedTable = useRef<string | undefined>(undefined);
  function syncPosition(outer: HTMLDivElement, change: ReadingChange, saved = position()) {
    if (outer !== scroll.current) return;
    if (!outer.clientHeight) {
      hidden.current = true;
      return;
    }
    if (hidden.current && (change === 'layout' || change === 'scroll')) change = 'restore';
    hidden.current = false;
    // Keep the newest table header visible on arrival while following this
    // turn. The first deliberate navigation releases the cap for this reply.
    const tail = newest?.role === 'assistant' && cardLinks.tables.has(newest.id) ? newest.id : undefined;
    if (tail && (gesture.current || change === 'navigate' || change === 'latest')) releasedTable.current = tail;
    const table = tail && releasedTable.current !== tail && (saved?.latest ?? true)
      ? outer.querySelector<HTMLElement>('[data-generated-answer="' + CSS.escape(tail) + '"]') : undefined;
    const cap = table ? Math.max(0, outer.scrollTop + table.getBoundingClientRect().top -
      outer.getBoundingClientRect().top - 8) : undefined;
    const next = reconcileReading(outer, session.id, saved, change, replies.at(-1), gesture.current, cap);
    if (!next) return;
    if (change !== 'layout' || saved?.top !== next.top) gesture.current = false;
    if (readingMemory) readingMemory.current = next;
    else {
      if (positions.size >= 80 && !positions.has(session.id)) positions.delete(positions.keys().next().value!);
      positions.set(session.id, next);
    }
    if (next.latest || change === 'restore') flagNew(false);
    setUnread(unreadReplies(next, replies, !!view.delta));
    setScrolledAway(!next.latest);
    if (!next.latest || change === 'restore') setPreviousReading(undefined);
    measure(outer);
  }
  useLayoutEffect(() => {
    gesture.current = lastJumpWasUp.current = false;
    if (scroll.current) syncPosition(scroll.current, 'restore');
  }, [session.id, readingMemory]);
  useLayoutEffect(() => {
    if (scroll.current) syncPosition(scroll.current, 'layout');
  }, [groups, submitting?.id, view.delta, session.status]);
  const onLayout = useEffectEvent((outer: HTMLDivElement, added = false) => {
    syncPosition(outer, 'layout');
    if (added && !position()?.latest) flagNew(true);
  });
  const onNavigate = useEffectEvent((outer: HTMLDivElement) => syncPosition(outer, 'navigate'));
  useLayoutEffect(() => {
    const outer = scroll.current;
    if (!outer) return;
    const slot = column.current?.querySelector<HTMLElement>('.pi-next-step-slot');
    let slotHeight = slot?.clientHeight ?? 0;
    const resize = new ResizeObserver(() => {
      const height = slot?.clientHeight ?? 0;
      onLayout(outer, !hidden.current && height > slotHeight);
      slotHeight = height;
    });
    resize.observe(outer);
    if (column.current) resize.observe(column.current);
    if (slot) resize.observe(slot);
    const navigate = () => onNavigate(outer);
    const disclosure = (e: Event) => {
      if (e.target instanceof HTMLDetailsElement && !e.target.open &&
          outer.scrollHeight - outer.clientHeight - outer.scrollTop < 2) navigate();
    };
    outer.addEventListener('toggle', disclosure, true);
    outer.addEventListener('pi-quote-located', navigate);
    return () => {
      outer.removeEventListener('toggle', disclosure, true);
      outer.removeEventListener('pi-quote-located', navigate);
      resize.disconnect();
    };
  }, [session.id, !!displayMessages.length, !!view.delta, session.status]);
  function jumpTo(outer: HTMLDivElement, node?: Element) {
    outer.scrollTop = node
      ? outer.scrollTop + node.getBoundingClientRect().top - outer.getBoundingClientRect().top - 14
      : 0;
    syncPosition(outer, 'navigate');
  }
  const reportReturn = useRef<ConversationReading | undefined>(undefined);
  const lastReportJump = useRef<typeof reportJump>(undefined);
  useLayoutEffect(() => {
    const outer = scroll.current;
    if (!reportJump) {
      if (outer && personalMainChat && reportReturn.current?.sessionId === session.id)
        syncPosition(outer, 'restore', reportReturn.current);
      lastReportJump.current = reportReturn.current = undefined;
      return;
    }
    if (!outer || !personalMainChat || reportJump.owner !== session.id || lastReportJump.current === reportJump) return;
    const { id } = reportJump;
    const message = displayMessages.find((m) => m.id === id &&
      ((reportJump.textOnly && m.role !== 'tool' && !m.running && !m.error) ||
        m.personalDelivery?.id === id || m.localDeliveryReport?.id === id || (m.role === 'assistant' && reportReceipts?.has(id))));
    const node = message && outer.querySelector<HTMLElement>('[data-message-id="' + CSS.escape(id) + '"]');
    if (!node || !node.getClientRects().length) {
      onReportMissing?.();
      return;
    }
    reportReturn.current ??= position();
    lastReportJump.current = reportJump;
    // Use the same synchronous reader anchor as the turn rail. A smooth outer
    // scroll can race the initial resize observer and bring us back to the end.
    jumpTo(outer, node);
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    node.animate?.([
      { outline: '2px solid #2988e3', outlineOffset: '4px' },
      { outline: '2px solid #2988e3', outlineOffset: '4px', offset: 0.75 },
      { outline: '2px solid transparent', outlineOffset: '4px' },
    ], { duration: 2200 });
  }, [reportJump, personalMainChat, view.session.id, displayMessages, reportReceipts, onReportMissing]);
  function jumpToQuestion(id: string) {
    const outer = scroll.current;
    const node = outer?.querySelector('#msg-' + CSS.escape(id));
    if (outer && node) jumpTo(outer, node);
  }
  const hasNews = scrolledAway && (unread > 0 || newContent);
  const news = unread ? unread + ' 条新消息' : '有新内容';
  // A compaction record can outlast its turn. Personal's trace records automatic
  // compactions, and its chat shows the result of an explicit compression command.
  const compaction = personalMainChat && view.compaction?.reason !== 'manual' ? undefined : view.compaction;
  const showQuota = !!session.quota && (personalMainChat || !view.hidePersonalActivity);
  const showSessionError = !stoppedChat(view) && conversationNotice(view, !!personalMainChat, reportReceipts);
  const empty = !displayMessages.length && !view.delta && !isBusy(view) && !compaction && !showQuota && !showSessionError;
  return (
    <DeliverySession.Provider value={{
      onTrace,
      onDraft,
      id:session.id,
      personal: personalMainChat,
      workspace:session.workspace,
      canRetryCheckpoint:session.kind==='chat' && !session.managed && !session.takeover &&
        !session.archived && !session.taskId && !session.isChild && session.agentMode==='ptc' &&
        session.workMode!=='plan' && session.goal?.status!=='active' && session.status==='idle' &&
        !session.quota && !view.queue.length && !view.pending.length
    }}>
      <div className="pi-scroll-shell" data-side-thread={sideChat || undefined}>
        <div
          className="pi-chat-scroll"
          ref={scroll}
          role="region"
          aria-label={sideChat ? '侧聊消息' : '会话消息'}
          tabIndex={0}
          onWheel={(e) => {
            const outer = e.currentTarget;
            gesture.current = !e.ctrlKey && (e.deltaY < 0 ? outer.scrollTop > 0 :
              e.deltaY > 0 && outer.scrollTop + outer.clientHeight < outer.scrollHeight);
          }}
          onTouchMove={() => { gesture.current = true; }}
          onPointerDown={(e) => { if (e.target === e.currentTarget) gesture.current = true; }}
          onPointerUp={() => { gesture.current = false; }}
          onKeyDown={(e) => {
            if (e.target === e.currentTarget && ['ArrowUp', 'ArrowDown', 'Home', 'End', 'PageUp', 'PageDown', ' '].includes(e.key))
              gesture.current = true;
          }}
          onScroll={(e) => syncPosition(e.currentTarget, 'scroll')}
          onScrollEnd={() => { gesture.current = false; }}
          onLoadCapture={(e) => {
            if (e.target instanceof HTMLImageElement) syncPosition(e.currentTarget, 'layout');
          }}
        >
          {empty && !sideChat && !personalMainChat ? (
            <div className="pi-empty pi-chat-empty">
              {view.session.kind === 'assistant' ? (
                <DoroWelcome
                  onDraft={onDraft}
                  workspace={
                    !view.session.temporary && view.session.workspace
                      ? nameOf(view.session.workspace)
                      : undefined
                  }
                />
              ) : (
                <div>
                  <FriendMark size={54} />
                  <h1>开始新的会话</h1>
                  <p>发送消息、引用文件，或打开项目。</p>
                  {view.session.workspace && (
                    <div
                      className="pi-current-workspace"
                      title={view.session.delegationRoot || view.session.workspace}
                    >
                      <Icon name="folder" size={15} />
                      <span>
                        {view.session.delegationRoot
                          ? nameOf(view.session.delegationRoot)
                          : view.session.temporary
                            ? '临时工作区'
                            : nameOf(view.session.workspace)}
                      </span>
                      {onNewProject && <button onClick={onNewProject}>选择项目</button>}
                    </div>
                  )}
                </div>
              )}
            </div>
          ) : (
            <div className="pi-message-column" ref={column}>
              {foldReplies(view, groups.map((group) => {
                const companion = personalMainChat && group.kind === 'message' && companionTimeline?.render(group.message.id);
                if (companion && group.kind === 'message') return <Fragment key={group.message.id}>{companion}</Fragment>;
                return (
                group.kind === 'tools' ? (
                  <ToolTrace
                    cardAnswers={cardLinks.byTool}
                    grouped={grouped}
                    recovered={recovered}
                    onQuote={onQuote}
                    onDraft={onDraft}
                    initiallyOpen={expandTools}
                    live={group.current && traceUnderway}
                    key={view.session.id + ':' + group.key}
                    start={group.start}
                    end={group.end}
                    messages={group.messages}
                    view={view}
                    openFile={onOpenFile}
                    openUrl={onOpenUrl}
                    sessions={sessions}
                    onSelectSession={onSelectSession}
                  />
                ) : group.kind === 'turn-end' ? (
                  <Fragment key={view.session.id + ':turn:' + group.turnId}>
                    {turnSummary(group.turnId)}
                    {workReview && !(group.turnId === lastUser?.id && awaitingRetry) &&
                      <WorkExecutionResult view={view} turn={executions?.get(group.turnId)} inspect={workReview.checks} />}
                  </Fragment>
                ) : personalMainChat && handoffCards?.has(group.message.id) ? (
                  <Fragment key={group.message.id}>{renderHandoff?.(handoffCards.get(group.message.id)!)}</Fragment>
                ) : (
                  <Fragment key={view.session.id + ':' + group.message.id}>
                    {!personalMainChat && renderRelated?.(group.message)}
                    <ChatMessage
                      initialEstimate={cardLinks.estimates.has(group.message.id)}
                      sourceReceipts={sources?.get(group.message.id)}
                      plainTextInput={personalMainChat || plainTextInput}
                      renderMention={renderMention}
                      allowSideFork={allowSideFork}
                      reference={
                        group.message.companionRef ? renderCompanionReference?.(group.message.companionRef) :
                          group.message.taskReference && renderReference?.(group.message.taskReference)
                      }
                      message={personalMainChat
                        ? personalReportMessage(group.message, reportReceipts?.get(group.message.id))
                        : group.message}
                      refused={isRefusedReply(group.message)}
                      openModelSettings={onModelSettings}
                      reportSource={personalMainChat && group.message.personalDelivery ? group.message : undefined}
                      delivery={reportReceipts?.get(group.message.id)?.[0]?.presentation}
                      reactionMode={
                        !session.archived &&
                        group.message.role === 'assistant' &&
                        !group.message.error &&
                        !group.message.running &&
                        group.message.text.trim()
                          ? session.kind === 'assistant'
                            ? 'assistant'
                            : session.kind === 'chat' && !session.taskId
                              ? 'feedback'
                              : undefined
                          : undefined
                      }
                      reactions={view.reactions?.[group.message.id]}
                      feedback={view.replyFeedback?.[group.message.id]}
                      quote={onQuote}
                      fork={onFork}
                      rewind={onRewind}
                      edit={editable && group.message === lastUser ? onEdit : undefined}
                      retry={
                        retryUser && newest?.id === group.message.id && group.message.error
                          ? () => onRetry!(retryUser)
                          : undefined
                      }
                      retryWithoutImages={
                        retryWithoutImagesUser && newest?.id === group.message.id && group.message.error
                          ? () => onRetryWithoutImages!(retryWithoutImagesUser)
                          : undefined
                      }
                      retryWithoutReadImage={
                        retryWithoutReadImageUser && newest?.id === group.message.id && group.message.error
                          ? () => onRetryWithoutReadImage!(retryWithoutReadImageUser)
                          : undefined
                      }
                      openFile={onOpenFile}
                      openUrl={onOpenUrl}
                    />
                    {renderExtra?.(group.message)}
                    {!personalMainChat && group.message.role === 'user' && (
                      <AdvisorNotes reviews={view.reviews?.[group.message.id]} />
                    )}
                  </Fragment>
                )
                );
              }))}
              {compaction && <CompactionCard compaction={compaction} />}
              {submitting && (
                <article className="pi-message pi-message-user pi-submitting" aria-label="正在发送的消息">
                  {submitting.replyTo && <MessageQuoteCard quote={submitting.replyTo} />}
                  <div className="pi-message-body">
                    {submitting.attachments.map((path, index) => (
                      <span key={index} className="pi-submitting-file">
                        <Icon name="file" size={14} />
                        {nameOf(path)}
                      </span>
                    ))}
                    {submitting.text && <UserText text={submitting.text} plain />}
                  </div>
                </article>
              )}
              {session.kind !== 'task' && <div className="pi-next-step-slot" />}
              {view.delta && (
                <article className="pi-message pi-message-assistant is-streaming">
                  <div className="pi-reply-heading"><FriendMark size={27} /><strong>Friend</strong></div>
                  <div className="pi-message-body">
                    <Markdown text={view.delta} onOpenUrl={onOpenUrl} onOpenFile={onOpenFile} />
                    <span className="pi-stream-cursor" aria-hidden="true" />
                  </div>
                </article>
              )}
              {view.widgetPreview && <WidgetPreview {...view.widgetPreview} />}
              {isBusy(view) && !view.hidePersonalActivity && !view.widgetPreview && !traceUnderway && !view.delta && !view.pending.length && (
                <div className="pi-thinking" role="status">
                  <span className="pi-status-dot is-running" />
                  {view.session.status === 'starting'
                    ? '正在启动会话'
                    : submitting
                      ? '正在发送消息'
                      : view.submission?.recorded
                        ? '正在等待模型回复'
                        : view.session.kind === 'assistant' && !personalMainChat
                          ? managerActivity(view.messages)
                          : '正在处理'}
                  …{!!since && <Elapsed since={since} />}
                </div>
              )}
              {showQuota && <QuotaStatus session={session} act={act} />}
              {showSessionError && (
                <div className="pi-conversation-error" role="status">
                  {showSessionError}
                </div>
              )}
            </div>
          )}
        </div>
        {supportsTurnPreviews(session)
          ? questions.length > 0 && (
              <TurnRail
                key={session.id}
                view={view}
                questions={questions}
                currentTurn={currentTurn}
                onJump={jumpToQuestion}
              />
            )
          : questions.length > 1 && (
              <nav className="pi-turns" aria-label="跳转到问题">
                {questions.map((m, i) => (
                  <button
                    key={m.id}
                    aria-current={currentTurn === i ? 'location' : undefined}
                    aria-label={'跳转到第 ' + (i + 1) + ' 条对话'}
                    title={m.text.slice(0, 100) || m.materials?.[0]?.name}
                    onClick={() => jumpToQuestion(m.id)}
                  />
                ))}
              </nav>
            )}
        <span className="pi-stream-announcement" role="status" aria-live="polite" aria-atomic="true">
          {hasNews ? news + '，可回到最新消息' : ''}
        </span>
        {(scrolledAway || (longAnswer && !workReview)) && (
          <button
            type="button"
            className={'pi-jump-latest pi-reading-jump' + (hasNews ? ' has-new' : '')}
            aria-description={hasNews ? news : undefined}
            aria-label={
              scrolledAway ? '回到最新消息' : '回到回答开头'
            }
            title={scrolledAway ? (hasNews ? news + ' · 回到最新消息' : '回到最新消息') : '单击回到回答开头，双击回到对话顶部'}
            onClick={(event) => {
              const outer = scroll.current;
              if (!outer) return;
              if (event.detail === 2 && lastJumpWasUp.current) {
                jumpTo(outer);
                return;
              }
              lastJumpWasUp.current = !scrolledAway;
              if (scrolledAway) {
                reportReturn.current = undefined;
                if (hasNews) setPreviousReading(position());
                syncPosition(outer, 'latest');
              } else {
                const replies = outer.querySelectorAll('.pi-message-assistant');
                const last = Array.from(replies).findLast(reply => reply.getClientRects().length > 0);
                if (last) jumpTo(outer, last);
              }
            }}
          >
            <span aria-hidden="true">{scrolledAway ? '↓' : '↑'}</span>
            {hasNews && <span>{unread || '•'}</span>}
          </button>
        )}
        {!scrolledAway && previousReading?.sessionId === session.id && (
          <button type="button" className="pi-previous-reading" onClick={() => {
            const outer = scroll.current;
            if (outer) syncPosition(outer, 'restore', { ...previousReading, seen: position()?.seen });
          }}>返回上次阅读位置</button>
        )}
      </div>
    </DeliverySession.Provider>
  );
}

const compactionReasons: Record<NonNullable<View['compaction']>['reason'] & string, string> = {
  manual: '手动压缩',
  threshold: '接近上下文上限',
  overflow: '上下文溢出恢复',
};
function CompactionCard({ compaction }: { compaction: NonNullable<View['compaction']> }) {
  const label =
    compaction.reason === 'manual' ? '上下文已压缩' : compaction.reason ? '上下文已自动压缩' : '上下文已压缩';
  const at = compaction.at ? new Date(compaction.at) : undefined;
  return (
    <details
      className="pi-compaction-card"
      aria-label="上下文压缩记录"
      data-compaction-at={compaction.at}
      data-compaction-reason={compaction.reason ?? ''}
    >
      <summary>
        <Icon name="context" size={15} />
        <strong>{label}</strong>
        {compaction.reason && (
          <span className="pi-compaction-reason">{compactionReasons[compaction.reason]}</span>
        )}
        {at && Number.isFinite(at.getTime()) && (
          <time dateTime={at.toISOString()}>
            {at.toLocaleString('zh-CN', { dateStyle: 'medium', timeStyle: 'short', hour12: false })}
          </time>
        )}
        <span className="pi-compaction-expand">展开摘要</span>
      </summary>
      <pre className="pi-compaction-summary">{compaction.summary}</pre>
    </details>
  );
}
const risks: Record<string, string> = {
  write: '文件写入',
  execute: '命令执行',
  external: '外部访问',
  delete: '删除',
  plan: '计划确认',
};
function ApprovalCard({
  pending,
  sessionId,
  act,
  replaced,
  allowAlways,
  onRevisePlan,
  personal,
}: {
  personal: boolean;
  pending: Pending;
  sessionId: string;
  act: Act;
  replaced: boolean;
  allowAlways?: boolean;
  onRevisePlan?: (text: string) => void;
}) {
  const plan = !personal && pending.risk === 'plan' && pending.tool === 'confirm_plan';
  const [editingPlan, editPlan] = useState(false);
  const [adjustment, adjust] = useState('');
  const once = singleUseApproval(pending);
  const review = !personal && pending.kind === 'approval' && pending.risk === 'write' && pending.after !== undefined;
  const labels = personal && pending.kind === 'approval' ? approvalLabels(pending) : undefined;
  const [expanded, setExpanded] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [reply, setReply] = useState('');
  const [error, setError] = useState('');
  const responding = useRef(false);
  async function respond(value: boolean | string, alwaysAllowTool = false, revision?: string) {
    if (responding.current) return;
    responding.current = true;
    setSubmitting(true);
    setError('');
    try {
      await act({
        type: 'answer',
        id: sessionId,
        requestId: pending.id,
        value,
        ...(alwaysAllowTool ? { alwaysAllowTool: true } : {}),
      });
      if (revision && value === false && plan)
        onRevisePlan?.('请先修改上一版计划，重新提交给我确认，暂不执行。\n' + revision);
    } catch (e) {
      responding.current = false;
      setError(e instanceof Error ? e.message : String(e));
      setSubmitting(false);
    }
  }
  return (
    <div className="pi-pending-card" data-write-review={review || undefined} data-work-plan={(!personal && pending.risk === 'plan') || undefined} data-request-id={pending.id}>
      <button className="pi-pending-heading" onClick={() => setExpanded((x) => !x)} aria-expanded={expanded}>
        <Icon name={pending.kind === 'approval' ? 'shield' : 'chat'} size={16} />
        <strong>{pending.kind === 'approval' ? '等待批准' : '需要你的回复'}</strong>
        <span>{pending.risk ? risks[pending.risk] : pending.title}</span>
        <span>{expanded ? '▴' : '▾'}</span>
      </button>
      {expanded && (
        <div className="pi-pending-body">
          {(personal || (once && !review)) && pending.kind === 'approval' && <ApprovalImpact pending={pending} />}
          {!review && <strong title={pending.target}>{pending.title}</strong>}
          {review ? (
            <WriteApproval request={pending} replaced={replaced} />
          ) : pending.risk === 'write' && pending.after !== undefined ? (
            <>
              {replaced && <span className="pi-withdrawn">旧稿已撤回 · 新稿待批准</span>}
              <FileDelta before={pending.before} after={pending.after} />
            </>
          ) : (
            <>
              {!personal && pending.risk === 'plan' ? (
                <div className="work-plan-steps">
                  {pending.planDocument ? <PlanSummary document={pending.planDocument} /> : pending.detail.split(/\n(?=\d+\. )/).map((item, i) => {
                    const step = /^(\d+)\. ([\s\S]+)$/.exec(item);
                    return step ? <p key={i}><b>{step[1]}</b>{step[2]}</p> : <p key={i}>{item}</p>;
                  })}
                  <PlanScope document={pending.planDocument} />
                  {pending.target && <details><summary>工作目录与计划标识</summary><code className="pi-pending-target">{pending.target}</code></details>}
                </div>
              ) : <p>{pending.detail}</p>}
              {(personal || pending.risk !== 'plan') && pending.target && pending.target !== pending.detail && (
                <code className="pi-pending-target">{pending.target}</code>
              )}
            </>
          )}
          {!review && (pending.before !== undefined || pending.after !== undefined) && (
            <details className="pi-pending-preview">
              <summary>完整内容与写入位置</summary>
              {personal && pending.risk === 'write' && pending.detail && <p>{pending.detail}</p>}
              {pending.target && <code className="pi-pending-target">{pending.target}</code>}
              <div className="pi-code-diff">
                {pending.before !== undefined && (
                  <div>
                    <small>修改前</small>
                    <pre>{pending.before}</pre>
                  </div>
                )}
                {pending.after !== undefined && (
                  <div>
                    <small>拟写入 · 尚未执行</small>
                    <pre>{pending.after}</pre>
                  </div>
                )}
              </div>
            </details>
          )}
          {error && <p className="pi-danger">{error}</p>}
          {pending.kind === 'approval' ? (
            <div className="pi-pending-actions">
              {plan && editingPlan ? (
                <>
                  <label className="work-plan-amend">
                    退回这版计划，修改要求会加入输入框，确认发送后再重新规划。
                    <textarea aria-label="修改要求" value={adjustment} disabled={submitting}
                      placeholder="哪些内容需要调整？" onChange={event => adjust(event.target.value)} />
                  </label>
                  <button className="pi-button" disabled={submitting} onClick={() => editPlan(false)}>取消</button>
                  <button className="pi-button pi-primary" disabled={submitting || !adjustment.trim()}
                    onClick={() => void respond(false, false, adjustment.trim())}>退回并加入草稿</button>
                </>
              ) : <>
              {plan && onRevisePlan && <button className="pi-button work-plan-edit" disabled={submitting}
                onClick={() => editPlan(true)}>修改计划</button>}
              {once && <small className="work-once">仅本次生效 · 需本人确认</small>}
              {allowAlways && !once && (
                <SessionPermission tool={pending.tool} disabled={submitting} approve={() => void respond(true, true)} />
              )}
              <button className="pi-button" disabled={submitting} onClick={() => void respond(false)}>
                {labels?.cancel ?? '拒绝'}
              </button>
              <button
                className="pi-button pi-primary"
                disabled={submitting}
                onClick={() => void respond(true)}
              >
                {labels?.confirm ?? (plan ? '按计划执行' : once && review ? '批准本次写入' : replaced ? '批准新稿' : '批准本次')}
              </button>
              </> }
            </div>
          ) : (
            <div className="pi-question-options">
              <QuestionCountdown pending={pending} sessionId={sessionId} act={act} />
              {pending.options?.map((option) => (
                <button
                  className="pi-button"
                  key={option}
                  disabled={submitting}
                  onClick={() => void respond(option)}
                >
                  {option}
                </button>
              ))}
              <div className="pi-question-text">
                <input
                  placeholder="输入你的回答"
                  value={reply}
                  onChange={(e) => setReply(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !e.nativeEvent.isComposing && reply.trim() && !submitting) {
                      e.preventDefault();
                      void respond(reply.trim());
                    }
                  }}
                />
                <button
                  className="pi-button pi-primary"
                  disabled={submitting || !reply.trim()}
                  onClick={() => void respond(reply.trim())}
                >
                  回复
                </button>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
export function PendingRequests({ view, act, onRevisePlan }: {
  view: View; act: Act; onRevisePlan?: (text: string) => void;
}) {
  if (view.session.kind !== 'assistant' && isManagedSession(view.session)) return null;
  const pending = view.pending;
  const allowAlways = (request: Pending) =>
    !isManagedSession(view.session) &&
    view.session.kind === 'chat' &&
    !view.session.taskId &&
    !view.session.takeover &&
    !view.session.isChild &&
    request.kind === 'approval' &&
    request.risk === 'write' &&
    !request.previousProject &&
    (request.tool === 'write' || request.tool === 'edit');
  return pending.length ? (
    <div className="pi-pending-list" aria-live="polite">
      {pending.map((request) => (
        <ApprovalCard
          key={JSON.stringify([view.session.id, request.id, request.revision])}
          pending={request}
          personal={view.session.kind === 'assistant'}
          sessionId={view.session.id}
          act={act}
          allowAlways={allowAlways(request)}
          onRevisePlan={onRevisePlan}
          replaced={
            request.risk === 'write' &&
            view.messages.findLast(
              (m) => m.role === 'tool' && !m.running && m.file && request.target?.endsWith('/' + m.file),
            )?.outcome === 'superseded'
          }
        />
      ))}
    </div>
  ) : null;
}
