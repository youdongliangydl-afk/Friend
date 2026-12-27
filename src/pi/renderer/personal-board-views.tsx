import type { ComponentType, ReactNode, Ref } from 'react';
import type { PersonalBoardItem } from '../personal-board-contract';
import type { RunMilestone, RunProgress } from '../run-progress';
import type { ReviewProgress, ReviewProgressReason } from '../review-progress';
import { duration } from './progress';
import { DeliveryActivities, DeliveryProgressView } from './DeliveryProgressView';
import { formatDeskTime, textOrUnknown } from './local-desk-model';
import {
  boardGroupLabels,
  boardGroups,
  executionCountLabel,
  executionFiles,
  groupItems,
  itemTone,
  phaseRowLabel,
  messageAuthor,
  noExecutionsLabel,
  sortExecutions,
  statusTone,
  type BoardDetail,
  type BoardThread,
  type LoadStatus,
} from './personal-board-model';

// Presentational views for the Personal task board: props in, markup out. No bridge, no
// state and no stylesheet import, so the labels and roles can be asserted directly.
// Identifiers stay in React keys and state only; nothing here prints an id.

export type BoardSnapshotView = {
  status: 'loading' | 'ready' | 'error';
  name: string;
  text: string;
  truncated: boolean;
  message: string;
};

export type BoardListViewProps = {
  status: LoadStatus;
  refreshing: boolean;
  items: PersonalBoardItem[];
  dropped: number;
  message: string;
  /** The list's own entries, shown right under the title and nowhere else. */
  actions?: ReactNode;
  onOpenDetail: (itemId: string) => void;
  onRetry: () => void;
  headingRef?: Ref<HTMLHeadingElement>;
};

export function BoardListView({
  status,
  refreshing,
  items,
  dropped,
  message,
  actions,
  onOpenDetail,
  onRetry,
  headingRef,
}: BoardListViewProps) {
  const groups = groupItems(items);
  // The three groups always show; the unfinished group appears only when it has entries.
  const shown = boardGroups.filter((group) => group !== 'unfinished' || groups.unfinished.length > 0);
  return (
    <section className="pi-board-list" aria-label="任务面板">
      <h2 className="pi-board-view-title" ref={headingRef} tabIndex={-1}>
        任务面板
      </h2>
      {actions}
      {refreshing && <p className="pi-board-hint">正在更新…</p>}
      {status === 'loading' && <p className="pi-board-empty">正在读取任务…</p>}
      {status === 'unsupported' && <p className="pi-board-empty">当前版本没有提供任务面板接口。</p>}
      {status === 'error' && (
        <p className="pi-board-error" role="alert">
          {message || '任务暂时无法读取'}
          <button type="button" className="pi-button" onClick={onRetry}>
            重新读取
          </button>
        </p>
      )}
      {status === 'ready' && (
        <>
          {!items.length && <p className="pi-board-empty">还没有任务委托。可在主对话交办，或先新建事项。</p>}
          {shown.map((group) => (
            <section className="pi-board-group" key={group} aria-label={boardGroupLabels[group]}>
              <h3>
                {boardGroupLabels[group]}
                <span className="pi-board-count">{groups[group].length}</span>
              </h3>
              {groups[group].length ? (
                <ul className="pi-board-rows">
                  {groups[group].map((item) => (
                    <li key={item.id}>
                      <button
                        type="button"
                        className="pi-board-row"
                        aria-label={'查看任务详情：' + item.title}
                        aria-description={typeof item.scopeSummary === 'string' ? item.scopeSummary : undefined}
                        onClick={() => onOpenDetail(item.id)}
                      >
                        <span className="pi-board-row-title">{item.title}</span>
                        <span className={'pi-board-status tone-' + itemTone(item)}>
                          {textOrUnknown(item.statusLabel)}
                        </span>
                        {typeof item.scopeSummary === 'string' && item.scopeSummary &&
                          <span className="pi-board-row-scope">{item.scopeSummary}</span>}
                        <span className="pi-board-row-meta">
                          <span>
                            <span className="pi-board-field-label">负责人</span>
                            {textOrUnknown(item.owner)}
                          </span>
                          <span>
                            <span className="pi-board-field-label">最近更新</span>
                            {formatDeskTime(item.updated)}
                          </span>
                          <span>
                            <span className="pi-board-field-label">执行会话</span>
                            {executionCountLabel(item.executionCount)}
                          </span>
                        </span>
                      </button>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="pi-board-group-empty">无</p>
              )}
            </section>
          ))}
          {dropped > 0 && <p className="pi-board-hint">有 {dropped} 条记录无法识别，未显示。</p>}
        </>
      )}
    </section>
  );
}

const reviewStatus: Record<ReviewProgress['state'], [string, string]> = {
  checking: ['正在核验', '只核对本轮已提交的成果。'],
  waiting: ['等待续核', '等待核验条件恢复，已有成果保留。'],
  blocked: ['自动续核已停止', '如需你决定，请返回任务面板查看「待我处理」。'],
  completed: ['核验结论已记录', '交付结果以本轮汇报为准。'],
  ended: ['已结束 · 未完成验收', '已有成果和执行记录已保留。'],
  invalid: ['原核验已失效', '本轮不能沿用此前的核验结论。'],
};

const reviewReason: Record<ReviewProgressReason, string> = {
  transport: '上次核验时服务连接中断。',
  receipt: '上次核验请求的收件情况待核对。',
  configuration: '需要在设置中恢复助理模型。',
  budget: '这一步的自动续核次数已用完。',
  expired: '已超过自动续核截止时间。',
  changed: '原材料或核验范围已变化。',
  authority: '原核验授权已失效。',
  uncertain: '上次操作的结果尚未核实。',
  paused: '核验已暂停。',
  stopped: '已停止本轮核验。',
  restart: '应用重启后需要核对上次记录。',
  manual: '已按你的选择处理本轮核验。',
};

const milestones: Record<RunMilestone['kind'], [string, string]> = {
  created: ['已创建执行记录', '等待执行会话确认启动。'],
  dispatched: ['已派发', '执行会话已启动。'],
  revised: ['执行要求已更新', '按本轮最新要求继续核对。'],
  waiting: ['等待子任务结果', '等待本次委派的子任务返回。'],
  ready: ['子任务结果已就绪', '等待执行会话确认收件。'],
  pending: ['子任务需要确认', '子任务仍有未处理的请求。'],
  timeout: ['本次等待已超时', '迟到的结果不会重新开启本次等待。'],
  cancelled: ['本次等待已取消', '本次等待已关闭。'],
  interrupted: ['本次等待中断', '请核对已有记录。'],
  invalid: ['原等待条件已失效', '请以当前任务的有效记录为准。'],
  received: ['执行会话已收到子任务结果', '执行会话将结合实际结果继续处理。'],
  attention: ['等待确认', '如需你决定，任务面板会显示「待我处理」。'],
  decision: ['等待你的决定', '请返回任务面板查看「待我处理」。'],
  resumed: ['已继续执行', '正在处理本轮任务。'],
  generated: ['已生成文件', '已有文件写入记录，仍需核验。'],
  review: ['待核验', '核对本轮提交的成果。'],
  recovering: ['正在恢复只读核验', '只续核原有交付，不重新派工。'],
  checked: ['已完成分项核对', '等待本轮核验结论。'],
  blocked: ['核验已暂停', '请核对本轮核验状态及已有结果。'],
  done: ['已记录通过结论', '本分工的核验结论已保存，最终交付以汇报为准。'],
  ended: ['执行已结束', '请核对已有记录。'],
  failed: ['未完成验收', '已保留本轮执行记录。'],
  stopped: ['已停止执行', '已保留停止前的记录。'],
  withdrawn: ['发布前复核未通过', '请查看本轮汇报，先前的核验结论已失效。'],
};

function RunProgressDetails({ progress }: { progress: RunProgress }) {
  const last = progress.milestones.at(-1)!;
  const [label, next] = milestones[last.kind];
  return (
    <details className="pi-board-run" data-run-progress={progress.seq}>
      <summary aria-label="执行进度" aria-description={label}>执行进度 · {label}</summary>
      <ol aria-label="已记录的步骤">
        {progress.milestones.map(row => (
          <li key={row.seq} data-run-seq={row.seq} data-run-kind={row.kind}>
            <time dateTime={new Date(row.at).toISOString()}>{formatDeskTime(row.at)}</time>
            <span>
              {milestones[row.kind][0]}
              {row.version !== undefined && ` · 第 ${row.version} 版`}
              {row.total !== undefined && ` · ${row.finished} / ${row.total}`}
              {row.reason && row.reason in reviewReason && (
                <small>{reviewReason[row.reason as ReviewProgressReason]}</small>
              )}
            </span>
          </li>
        ))}
      </ol>
      <p>{next}</p>
    </details>
  );
}

function ReviewDetails({ progress }: { progress: ReviewProgress }) {
  const { state, reason, finished, total, autoUsed, autoLimit, deadline, requests,
    transportRetries, knownTokens, missingUsage, elapsedMs } = progress;
  const [label, next] = reviewStatus[state];
  const expires = deadline === undefined ? undefined : new Date(deadline);
  return (
    <details className="pi-board-review" data-review-progress={state}>
      <summary>
        只读核验 · {label}{' '}
        <span data-review-finished={finished} data-review-total={total}>
          {total ? `已核对 ${finished} / ${total} 项` : '核验项数待确认'}
        </span>
      </summary>
      <p>{reason==='budget' && autoLimit!==undefined && autoUsed>=autoLimit
        ? '这次委托的自动续核次数已用完。'
        : reason && reviewReason[reason]}{next}</p>
      <dl>
        <div>
          <dt>委托续核次数</dt>
          <dd data-review-auto-used={autoUsed} data-review-auto-limit={autoLimit}>
            {autoLimit === undefined ? `已用 ${autoUsed} 次` : `已用 ${autoUsed} / ${autoLimit} 次`}
          </dd>
        </div>
        {expires && (
          <div>
            <dt>自动续核截止</dt>
            <dd data-review-deadline={deadline}>
              <time dateTime={expires.toISOString()}>
                {expires.toLocaleString('zh-CN', { dateStyle: 'short', timeStyle: 'medium', hour12: false })}
              </time>
            </dd>
          </div>
        )}
        <div><dt>模型请求</dt><dd data-review-requests={requests}>{requests} 次</dd></div>
        <div><dt>传输重试</dt><dd data-review-transport-retries={transportRetries}>{transportRetries} 次</dd></div>
        <div>
          <dt>Token 用量</dt>
          <dd data-review-known-tokens={knownTokens}>
            {!requests || (missingUsage && !knownTokens) ? '未知' : (missingUsage ? '已知 ' : '') + knownTokens.toLocaleString('zh-CN')}
          </dd>
        </div>
        <div><dt>用量未知</dt><dd data-review-missing-usage={missingUsage}>{missingUsage} 次请求</dd></div>
        <div><dt>请求总耗时</dt><dd data-review-elapsed-ms={elapsedMs}>{duration(elapsedMs)}</dd></div>
      </dl>
    </details>
  );
}

export type BoardDetailViewProps = {
  status: LoadStatus;
  refreshing: boolean;
  data?: BoardDetail;
  dropped: number;
  message: string;
  /** Why a reference could not open anything; the detail stays. */
  notice?: string;
  snapshot?: BoardSnapshotView;
  onBack: () => void;
  onOpenThread: (sessionId: string) => void;
  onOpenWork?: (sessionId: string, token: string) => void;
  onOpenReport?: (id: string, version?: number) => void;
  candidateActions?: ComponentType<{ sessionId: string; messageId: string }>;
  onOpenFile: (sourceId: string, path: string, version: string, name: string) => void;
  onCloseSnapshot: () => void;
  onRetry: () => void;
  headingRef?: Ref<HTMLHeadingElement>;
};

export function BoardDetailView({
  status,
  refreshing,
  data,
  dropped,
  message,
  notice,
  snapshot,
  onBack,
  onOpenThread,
  onOpenWork,
  onOpenReport,
  candidateActions: CandidateActions,
  onOpenFile,
  onCloseSnapshot,
  onRetry,
  headingRef,
}: BoardDetailViewProps) {
  const item = data?.item;
  const phaseLabel = item ? phaseRowLabel(item) : undefined;
  const executions = data ? sortExecutions(data.executions) : [];
  const deliveryHistory = new Set(data?.closedDeliveryIds);
  const candidates = status === 'ready' && onOpenWork && CandidateActions
    ? executions.flatMap(run => run.workToken && run.candidates
      ? run.candidates.map(receipt => ({run, receipt})) : [])
      .sort((left,right) => right.receipt.at - left.receipt.at).slice(0,8)
    : [];
  return (
    <section className="pi-board-detail" aria-label="任务详情">
      <div className="pi-board-nav">
        <button type="button" className="pi-button" onClick={onBack}>
          返回任务面板
        </button>
      </div>
      <h2 className="pi-board-view-title" ref={headingRef} tabIndex={-1}>
        {item ? item.title : '任务详情'}
      </h2>
      {notice && (
        <p className="pi-board-notice" role="status">
          {notice}
        </p>
      )}
      {refreshing && <p className="pi-board-hint">正在更新…</p>}
      {status === 'loading' && !item && <p className="pi-board-empty">正在读取任务详情…</p>}
      {status === 'error' && (
        <p className="pi-board-error" role="alert">
          {message || '任务详情暂时无法读取'}
          <button type="button" className="pi-button" onClick={onRetry}>
            重新读取
          </button>
        </p>
      )}
      {item && data && (
        <>
          <dl className="pi-board-meta">
            <div>
              <dt>状态</dt>
              <dd>
                <span className={'pi-board-status tone-' + itemTone(item)}>{textOrUnknown(item.statusLabel)}</span>
              </dd>
            </div>
            {phaseLabel && (
              <div>
                <dt>阶段</dt>
                <dd>{phaseLabel}</dd>
              </div>
            )}
            <div>
              <dt>负责人</dt>
              <dd>{textOrUnknown(item.owner)}</dd>
            </div>
            <div>
              <dt>最近更新</dt>
              <dd>{formatDeskTime(item.updated)}</dd>
            </div>
          </dl>
          {data.currentWork?.map(({ sessionId, goal }) => {
            const run = executions.find(execution => execution.sessionId === sessionId);
            return run && (
              <section key={sessionId} className="pi-board-block" aria-label="当前分工">
                <h3>{run.title} · {run.statusLabel}</h3>
                <p className="pi-board-text">{goal}</p>
              </section>
            );
          })}
          {data.deliveries?.length ? <>
            {data.deliveries.filter(delivery => !deliveryHistory.has(delivery.id)).map(delivery =>
              <DeliveryProgressView key={delivery.id} delivery={delivery} onOpenFile={onOpenFile} />)}
            {data.deliveries.filter(delivery => deliveryHistory.has(delivery.id)).map(delivery =>
              <details key={delivery.id} className="pi-board-closed-delivery">
                <summary>已结束的交付 · {delivery.required.join('、')} · 第 {delivery.version} 版 · {delivery.verified ? '核验通过' : '未完成验收'}</summary>
                <DeliveryProgressView delivery={delivery} onOpenFile={onOpenFile} />
              </details>)}
          </> : (
            <>
              <section className="pi-board-block" aria-label="任务目标">
                <h3>目标</h3>
                <p className="pi-board-text">{data.goal.trim() ? data.goal : '暂无目标说明'}</p>
              </section>
              <section className="pi-board-block" aria-label="任务进展">
                <h3>进展</h3>
                <p className="pi-board-text">{data.summary.trim() ? data.summary : '暂无进展记录'}</p>
              </section>
            </>
          )}
          {!!data.activities?.length && <DeliveryActivities activities={data.activities} executions={executions} onOpenReport={onOpenReport} />}
          {onOpenReport && !!data.reports?.length && (
            <section className="pi-board-block" aria-label="交付汇报">
              <h3>交付汇报</h3>
              <ul className="pi-board-rows pi-board-reports">
                {data.reports.map((report) => {
                  const version = data.deliveries?.flatMap((d) => d.report ?? []).find((entry) =>
                    report.files.some((file) => file.sessionId === entry.sessionId &&
                      file.path === entry.path && file.version === entry.fileVersion))?.version;
                  return (
                    <li key={report.id}>
                      <button type="button" className="pi-board-row is-link" onClick={() => onOpenReport(report.id, version)}>
                        <span className="pi-board-row-title">
                          查看交付汇报{version ? ' · 第 ' + version + ' 版' : ''}
                          {report.outcome === 'partial' ? ' · 部分完成' : report.outcome === 'failed' ? ' · 未完成' : ''}
                        </span>
                        <span className="pi-board-row-meta">{formatDeskTime(report.at)}</span>
                        <span className="pi-board-row-go" aria-hidden="true" />
                      </button>
                      {report.transfers?.map(file => {
                        const consumer = executions.find(run => run.taskId === file.consumerId);
                        const source = executions.find(run => run.sessionId === file.sessionId);
                        if (!source || !consumer) return null;
                        return (
                          <div className="pi-board-files" key={[consumer.taskId,source.sessionId,file.path,file.version].join('/')}>
                            <span className="pi-board-field-label">{consumer.title} 收到的版本</span>
                            <button type="button" className="pi-progress-link" title={'来自'+source.title}
                              aria-label={'查看'+consumer.title+'收到的'+file.path+'，来自'+source.title}
                              onClick={() => onOpenFile(file.sessionId,file.path,file.version,file.path)}>
                              {file.path}
                            </button>
                          </div>
                        );
                      })}
                      {version && report.files.map((file) => (
                        <button key={file.version} type="button" className="pi-progress-link"
                          aria-label={'打开第 ' + version + ' 版成果：' + file.path}
                          onClick={() => onOpenFile(file.sessionId,file.path,file.version,file.path)}>
                          {file.path}
                        </button>
                      ))}
                    </li>
                  );
                })}
              </ul>
            </section>
          )}
          {CandidateActions && candidates.length > 0 && (
            <details key={item.id} className="pi-board-candidates">
              <summary>保留的项目改动</summary>
              <p>按分工选择回执，核对候选与当前项目的差异。写回后仍需复验，原交付记录不变。</p>
              <ol>
                {candidates.map(({run, receipt}, index) => {
                  const label = '回执 ' + (index + 1) + ' · ' + run.title;
                  return (
                    <li key={JSON.stringify([run.taskId,run.sessionId,run.workToken,receipt.messageId,receipt.at])}>
                      <div className="pi-board-candidate" role="group" aria-label={label}>
                        <div>
                          <strong>{label}</strong>
                          <span>{formatDeskTime(receipt.at)} · {receipt.state === 'conflict' ? '写回冲突' : '已保留候选'} · {receipt.count} 项改动</span>
                        </div>
                        <CandidateActions sessionId={run.sessionId} messageId={receipt.messageId} />
                      </div>
                    </li>
                  );
                })}
              </ol>
            </details>
          )}
          <section className="pi-board-block" aria-label="执行会话">
            <h3>
              执行会话
              <span className="pi-board-count">{executions.length}</span>
            </h3>
            {executions.length ? (
              <ul className="pi-board-rows">
                {executions.map((run) => {
                  const files = executionFiles(run).filter((file) => !data.deliveries?.some((d) =>
                    d.report?.some((entry) => entry.fileVersion === file.version && entry.sessionId === run.sessionId) &&
                    data.reports?.some((report) => report.files.some((saved) => saved.version === file.version &&
                      saved.path === file.path && saved.sessionId === run.sessionId))));
                  return (
                    <li key={run.sessionId} className="pi-board-execution">
                      <button
                        type="button"
                        className="pi-board-row is-link"
                        aria-label={'查看执行会话：' + run.title}
                        onClick={() => onOpenThread(run.sessionId)}
                      >
                        <span className="pi-board-row-title">{run.title}</span>
                        <span className={'pi-board-status tone-' + statusTone(run.statusLabel)}>
                          {textOrUnknown(run.statusLabel)}
                        </span>
                        <span className="pi-board-row-meta">
                          <span>
                            <span className="pi-board-field-label">负责人</span>
                            {textOrUnknown(run.owner)}
                          </span>
                          {run.dependencyState && (
                            <span>{run.dependencyState === 'waiting' ? '验收通过后自动开始' :
                              run.dependencyState === 'pinned' ? '使用已核验的前置版本' : '前置成果需重新核对'}</span>
                          )}
                          <span>
                            <span className="pi-board-field-label">最近更新</span>
                            {formatDeskTime(run.updated)}
                          </span>
                        </span>
                        <span className="pi-board-row-go" aria-hidden="true" />
                      </button>
                      {run.workToken && onOpenWork && (
                        <button
                          type="button"
                          className="pi-button pi-board-work-link"
                          aria-label={'在 Work 打开：' + run.title}
                          onClick={() => onOpenWork(run.sessionId, run.workToken!)}
                        >
                          在 Work 打开
                        </button>
                      )}
                      {run.runProgress && <RunProgressDetails key={run.runProgress.runId} progress={run.runProgress} />}
                      {run.reviewProgress && <ReviewDetails progress={run.reviewProgress} />}
                      {files.length > 0 && (
                        <div className="pi-board-files">
                          <span className="pi-board-field-label">可见成果</span>
                          {files.map((file) =>
                            file.openable ? (
                              <button
                                key={file.key}
                                type="button"
                                className="pi-button"
                                aria-label={'查看成果快照：' + file.name}
                                onClick={() => onOpenFile(run.sessionId, file.path, file.version, file.name)}
                              >
                                {file.name}
                              </button>
                            ) : (
                              <span key={file.key} className="pi-board-file-plain">
                                {file.name}（没有可检视的版本快照）
                              </span>
                            ),
                          )}
                        </div>
                      )}
                    </li>
                  );
                })}
              </ul>
            ) : (
              <p className="pi-board-empty">{noExecutionsLabel(item)}</p>
            )}
            {dropped > 0 && <p className="pi-board-hint">有 {dropped} 条执行记录无法识别，未显示。</p>}
          </section>
          {snapshot && (
            <section className="pi-board-snapshot" aria-label="成果快照">
              <h3>成果快照 · {snapshot.name}</h3>
              {snapshot.status === 'loading' && <p className="pi-board-empty">正在读取快照…</p>}
              {snapshot.status === 'error' && (
                <p className="pi-board-error" role="alert">
                  {snapshot.message || '快照暂时无法读取'}
                </p>
              )}
              {snapshot.status === 'ready' && (
                <>
                  {snapshot.truncated && <p className="pi-board-hint">内容较长，只显示开头部分。</p>}
                  <pre className="pi-board-snapshot-text">{snapshot.text}</pre>
                </>
              )}
              <button type="button" className="pi-button" onClick={onCloseSnapshot}>
                关闭快照
              </button>
            </section>
          )}
        </>
      )}
    </section>
  );
}

export type BoardThreadViewProps = {
  status: LoadStatus;
  refreshing: boolean;
  data?: BoardThread;
  message: string;
  notice?: string;
  onBackToList: () => void;
  onBackToDetail: () => void;
  onOpenWork?: (sessionId: string, token: string) => void;
  onRetry: () => void;
  headingRef?: Ref<HTMLHeadingElement>;
};

export function BoardThreadView({
  status,
  refreshing,
  data,
  message,
  notice,
  onBackToList,
  onBackToDetail,
  onOpenWork,
  onRetry,
  headingRef,
}: BoardThreadViewProps) {
  return (
    <section className="pi-board-thread" aria-label="执行会话内容">
      <div className="pi-board-nav">
        <button type="button" className="pi-button" onClick={onBackToList}>
          返回任务面板
        </button>
        <button type="button" className="pi-button" onClick={onBackToDetail}>
          返回任务详情
        </button>
        {data?.workToken && onOpenWork && (
          <button type="button" className="pi-button" onClick={() => onOpenWork(data.sessionId, data.workToken!)}>
            在 Work 打开
          </button>
        )}
      </div>
      <h2 className="pi-board-view-title" ref={headingRef} tabIndex={-1}>
        {data ? data.title : '执行会话'}
      </h2>
      {notice && <p className="pi-board-notice" role="status">{notice}</p>}
      {refreshing && <p className="pi-board-hint">正在更新…</p>}
      {status === 'loading' && !data && <p className="pi-board-empty">正在读取执行会话…</p>}
      {status === 'error' && (
        <p className="pi-board-error" role="alert">
          {message || '执行会话暂时无法读取'}
          <button type="button" className="pi-button" onClick={onRetry}>
            重新读取
          </button>
        </p>
      )}
      {data && (
        <>
          {data.truncated && <p className="pi-board-hint">内容较长，只显示最近的部分。</p>}
          {data.messages.length ? (
            <ol className="pi-board-messages">
              {data.messages.map((entry) => (
                <li key={entry.id} className={'pi-board-message role-' + entry.role}>
                  <p className="pi-board-message-head">
                    <span className="pi-board-author">{messageAuthor(entry)}</span>
                    <span className="pi-board-time">{formatDeskTime(entry.at)}</span>
                  </p>
                  <p className="pi-board-message-text">{entry.text}</p>
                </li>
              ))}
            </ol>
          ) : (
            <p className="pi-board-empty">这个执行会话还没有可显示的消息。</p>
          )}
        </>
      )}
    </section>
  );
}
