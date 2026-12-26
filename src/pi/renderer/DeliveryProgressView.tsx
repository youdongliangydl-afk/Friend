import { jointFailureLabel, rejectedJointVersion } from '../joint-delivery-result';
import { useState } from 'react';
import { deliveryEditText, type DeliveryEdit } from '../delivery-change';
import type { Task } from '../shared';
import type { WorkExecutionLink } from '../personal-board-contract';
import type { DeliveryExecutionState, DeliveryProgress, SyncState } from '../delivery-journal';
import type { PersonalBoardActivity, PersonalExecution } from '../personal-board-contract';
import { formatDeskTime } from './local-desk-model';

const receipt: Record<SyncState, string> = {
  pending: '等待投递',
  sent: '已发送，待收件',
  received: '已收件，待采用',
  adopted: '已采用',
  verified: '已核验',
  unknown: '结果待核对',
  failed: '投递失败',
  suspended: '已暂停',
};

const executionLabels: Record<DeliveryExecutionState, string> = {
  running: '执行中',
  waiting: '等待继续',
  review: '待核验',
  'awaiting-delivery': '等待开发提交',
  done: '',
  failed: '执行失败',
  interrupted: '已中断',
  stopped: '已停止',
};

type OpenFile = (sourceId: string, path: string, version: string, name: string) => void;

function SavedFiles({ label, files, priority = [], status, onOpen }: {
  label: string;
  files?: DeliveryProgress['partial'];
  priority?: string[];
  status?: '待验收' | '未验收';
  onOpen: OpenFile;
}) {
  if (!files?.length) return null;
  return (
    <div className="pi-progress-files">
      <span>{label}{status && ' · ' + status}</span>
      {files.map(({ path, sessionId, version, items }) => (
        <button type="button" className="pi-progress-link" key={sessionId + version + path}
          aria-label={'查看' + label + '：' + path}
          onClick={() => onOpen(sessionId, path, version, path.split('/').at(-1) ?? path)}>
          {path}{items?.length ? ' · ' + items.join('、') : ''}
          {items?.some((item) => priority.includes(item)) && '（优先项）'}
        </button>
      ))}
    </div>
  );
}

export function DeliveryProgressView({ delivery, onOpenFile }: {
  delivery: DeliveryProgress;
  onOpenFile: OpenFile;
}) {
  const { priority, excluded, required, changes, outstanding, verified } = delivery;
  const rejected = rejectedJointVersion(delivery);
  const failedStage = delivery.roles.some((role) => role.execution &&
    ['failed', 'stopped', 'interrupted'].includes(role.execution.state));
  const stageStatus = verified ? undefined : failedStage ? '未验收' : '待验收';
  const change = changes.find((item) => item.version === delivery.version);
  const facts = verified && [
    verified.files + ' 份文件',
    verified.tests + ' 条独立核验记录',
    verified.pages ? 'PDF 共 ' + verified.pages + ' 页' : '',
    verified.footers.length ? '第 ' + verified.footers.join('、') + ' 页已检查页脚' : '',
  ].filter(Boolean);
  return (
    <section className="pi-delivery-progress" aria-label="本版交付与验收">
      <div className="pi-progress-heading">
        <span className="pi-progress-number">第 {delivery.version} 版</span>
        <h3>本版交付 {required.join('、')}</h3>
      </div>
      {!!delivery.revisionOf?.items.length && <p>修订第 {delivery.revisionOf.version} 版的{delivery.revisionOf.items.join('、')}，本版全部交付项重新验收。</p>}
      {!!priority.length && <p>优先要求 {priority.join('、')}</p>}
      {!!outstanding?.length && <p>尚缺 {outstanding.join('、')}</p>}
      {!!excluded.length && <p>{excluded.join('、')} 已移出本版，已有工作保留。</p>}
      {delivery.version > 1 && change && <p className="pi-progress-source">最新要求　{change.text}</p>}
      <SavedFiles label={verified ? '优先阶段成果' : '阶段成果'} files={delivery.partial}
        priority={priority} status={stageStatus} onOpen={onOpenFile} />
      <SavedFiles label="保留副本" files={delivery.preserved} onOpen={onOpenFile} />
      <ol className="pi-progress-roles" aria-label="分工执行状态">
        {delivery.roles.map(({ role, state, plan, issue, execution }) => {
          const executionLabel = execution && executionLabels[execution.state];
          const receiptLabel = state !== 'verified' || verified ? receipt[state]
            : rejected ? '分工已结束，' + jointFailureLabel : '待联合核验';
          const detail = execution?.reason || issue || plan;
          return (
            <li key={role} data-receipt={state} data-execution={execution?.state}>
              <span className="pi-progress-role">{role === 'check' ? '独立测试' : '开发'}</span>
              <span className="pi-progress-state">
                <span>{receiptLabel}</span>{executionLabel && <span> · {executionLabel}</span>}
              </span>
              {detail && <span className="pi-progress-plan">{detail}</span>}
            </li>
          );
        })}
      </ol>
      {facts && <p className="pi-progress-facts">{facts.join(' · ')}</p>}
      {delivery.issues.map((problem, index) =>
        <p className="pi-progress-issue" key={index}>{problem}</p>)}
      <details className="pi-progress-history">
        <summary>原始委托{delivery.version > 1 ? '与版本记录' : ''}</summary>
        <ol>
          {changes.map((item) => (
            <li key={item.version}>
              <time>{formatDeskTime(item.at)}</time>
              <span>第 {item.version} 版</span>
              <span>{item.text}</span>
            </li>
          ))}
          {!changes.some((item) => item.version === 1) &&
            <li><span>原始委托</span><span>{delivery.initialGoal}</span></li>}
        </ol>
      </details>
    </section>
  );
}

export function DeliveryActivities({ activities, executions, onOpenReport }: {
  activities: PersonalBoardActivity[];
  executions: PersonalExecution[];
  onOpenReport?: (report: string) => void;
}) {
  return (
    <section className="pi-board-block" aria-label="电脑操作与本地代办">
      <h3>电脑操作与本地代办</h3>
      <ol className="pi-progress-activities">
        {activities.map(({ state, at, label, detail, reportId, local }, index) =>
          <li key={state + at + '-' + index}>
            <time>{formatDeskTime(at)}</time>
            <strong>{label}</strong>
            {detail && <span>{detail}</span>}
            {local && <div className="pi-local-delivery">
              {local.taskId && <div>关联分工　{executions.find(task => task.taskId === local.taskId)?.title}</div>}
              <div>模拟收件人　{local.recipient} · 仅限本机，未对外发送</div>
              <div>{local.note}</div>
              {local.receipt && <div>收件时间　{formatDeskTime(local.receipt.received)} · 回执 {local.receipt.id}</div>}
              <details>
                <summary>查看草稿全文 · 版本 {local.version.slice(0, 12)}</summary>
                <p className="pi-board-text">{local.body}</p>
              </details>
            </div>}
            {reportId && onOpenReport && (
              <button type="button" className="pi-progress-link" onClick={() => onOpenReport(reportId)}>
                {state === 'sent' && local?.receipt ? '查看回执' : state === 'draft' ? '查看草稿' : '查看处理结果'}
              </button>
            )}
          </li>)}
      </ol>
    </section>
  );
}

type WorkPlan = Pick<DeliveryProgress, 'id' | 'version' | 'required' | 'priority' | 'excluded' | 'canReturn'>;

// Work needs only the manifest of this pair. Never expose the Personal goal,
// sibling history, files or matter details through a project conversation.
export function workDeliveryPlan(tasks: Task[], links: WorkExecutionLink[], link: WorkExecutionLink): WorkPlan | undefined {
  const current = tasks.find(task => task.id === link.taskId && task.sessionId === link.sessionId);
  const plan = current?.deliveryProgress;
  if (!plan || current?.projectParticipation?.token !== link.token ||
      plan.roles.some(role => ['suspended','unknown','failed'].includes(role.state))) return;
  const members = tasks.filter(task => task.deliveryProgress?.id === plan.id);
  if (members.length !== 2 || members[0].sessionId === members[1].sessionId || members.some(task =>
      task.matterId !== current.matterId || task.deliveryProgress?.version !== plan.version ||
      task.projectParticipation?.withdrawn || task.projectParticipation?.ownerId !== link.ownerId ||
      !links.some(other => other.taskId === task.id && other.sessionId === task.sessionId &&
        other.ownerId === link.ownerId && other.token === task.projectParticipation?.token))) return;
  const { id, version, required, priority, excluded, canReturn } = plan;
  if (!canReturn && required.length + excluded.length < 2) return;
  return { id, version, required, priority, excluded, canReturn };
}

export function WorkDeliveryEditor({ plan, onSend }: {
  plan: WorkPlan;
  onSend: (edit: DeliveryEdit, text: string) => Promise<void>;
}) {
  const { id, version, required, priority, excluded, canReturn } = plan;
  const all = [...required,...excluded];
  const [kind, setKind] = useState<DeliveryEdit['kind']>(canReturn ? 'rework' : 'scope');
  const [items, setItems] = useState<string[]>(canReturn ? [] : required);
  const [note, setNote] = useState('');
  const [pending, setPending] = useState(false);
  const choices = kind === 'scope' ? all : required;
  const edit: DeliveryEdit = { id, version, kind, items, ...(kind === 'rework' && note.trim() && {note:note.trim()}) };
  let text = '';
  let error = '';
  try { text = deliveryEditText(plan,edit); }
  catch (reason) { error = reason instanceof Error ? reason.message : '请核对本版选择。'; }
  return (
    <details className="pi-work-delivery">
      <summary>调整交付 · 第 {version} 版 · {required.join('、')}{priority.length ? ' · 优先 ' + priority.join('、') : ''}</summary>
      <div className="pi-work-delivery-options">
        <label>操作
          <select aria-label="调整方式" value={kind} disabled={pending} onChange={event => {
            const value = event.target.value as DeliveryEdit['kind'];
            setKind(value);
            setItems(value === 'scope' ? required : []);
          }}>
            {all.length > 1 && <option value="scope">本版交付范围</option>}
            {!canReturn && required.length > 1 && <option value="priority">优先交付</option>}
            {canReturn && <option value="rework">退回返工</option>}
          </select>
        </label>
        {choices.map(name => <label key={name}>
          <input type="checkbox" checked={items.includes(name)} disabled={pending}
            onChange={() => setItems(items.includes(name) ? items.filter(item => item !== name) : [...items,name])} />
          {name}{excluded.includes(name) && '（已移出）'}
        </label>)}
        {kind === 'scope' && !!excluded.length &&
          <button type="button" className="pi-button" disabled={pending} onClick={() => setItems(all)}>恢复全部</button>}
        {kind === 'rework' &&
          <input type="text" aria-label="返工说明" maxLength={240} placeholder="返工说明（可选）"
            disabled={pending} value={note} onChange={e => setNote(e.target.value)} />}
        <span>{pending ? '已提交，等待确认版本' : text || (items.length ? error : '请至少选择一项。')}</span>
        <button type="button" className="pi-button pi-primary" disabled={pending || !text} onClick={async () => {
          if (pending || !text) return;
          setPending(true);
          try { await onSend(edit,text); }
          catch { setPending(false); } // The desktop action displays the admission error.
        }}>提交调整</button>
      </div>
    </details>
  );
}
