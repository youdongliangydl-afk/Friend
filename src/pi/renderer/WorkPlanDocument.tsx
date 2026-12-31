import { createContext, useContext, useRef, useState } from 'react';
import { MAX_PLAN_STEPS } from '../../contracts';
import { Icon } from '../../renderer/Icons';
import { Markdown } from '../../renderer/ui';
import type { Message, Pending, PlanDocument, Session, View } from '../shared';
import type { Act } from './Conversation';
import './work-plan-document.css';

export const OpenWorkPlan = createContext<((id: string) => void) | undefined>(undefined);

type Decision = { session: Session; act: Act; onRevisePlan?: (text: string) => void };
// A reader without an active Work owner (e.g. restored history) is always read-only.
export const WorkPlanDecision = createContext<Decision | undefined>(undefined);

function decision(message: Message) {
  if (message.role === 'assistant') return '草稿 · 尚未提交审批';
  if (message.outcome === 'superseded') return '已撤回';
  if (message.outcome === 'rejected') return '未批准';
  return !message.error && message.outcome === 'ok' ? '计划已批准' : '未确认';
}

function preview(title: string, summary: string, status?: string) {
  return <>
    <Icon name="file" size={19} />
    <span className="work-plan-description">
      <strong>{title}</strong>
      {status && <span>{status}</span>}
      <span className="work-plan-abstract">{summary}</span>
    </span>
    <span className="work-plan-link">查看完整计划 <Icon name="forward" size={14} /></span>
  </>;
}

export function PlanSummary({ document, receipt }: { document: PlanDocument; receipt?: Message }) {
  const open = useContext(OpenWorkPlan);
  const status = receipt && decision(receipt);
  const body = preview(document.title, document.summary, status);
  if (!open) return <details className="work-plan-inline">
    <summary className="work-plan-summary">{body}</summary>
    <Markdown text={document.markdown} />
  </details>;
  return (
    <button type="button" className="work-plan-summary" data-plan-id={document.id}
      aria-label="查看完整计划" aria-description={[document.title, status].filter(Boolean).join(' · ')}
      onClick={() => open(document.id)}>{body}</button>
  );
}

function writable(session: Session) {
  return !session.archived && !session.privateAssignmentHistory && (!session.managed || session.takeover);
}

function currentTarget(request: Pending, session: Session) {
  const path = request.target?.replace(/ #[a-f0-9]{64}$/, '');
  return !request.previousProject && (!path || path === session.workspace);
}

function submitted(document?: PlanDocument): document is PlanDocument {
  return typeof document?.id === 'string' && !!document.id.trim() &&
    typeof document.title === 'string' && !!document.title.trim() &&
    typeof document.summary === 'string' && !!document.summary.trim() &&
    Number.isInteger(document.stepCount) && document.stepCount > 0 && document.stepCount <= MAX_PLAN_STEPS &&
    typeof document.markdown === 'string' && document.markdown.startsWith('# ' + document.title + '\n') &&
    document.markdown.trim().length > document.title.length + 2;
}

function PlanActions({ session, act, onRevisePlan, request, invalid, onApproved }: Decision & {
  request: Pending; invalid?: boolean; onApproved?: () => void;
}) {
  const [editing, edit] = useState(false);
  const [adjustment, adjust] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');
  const responding = useRef(false);
  async function respond(value: boolean, revision?: string) {
    if (responding.current || (value && invalid)) return;
    responding.current = true;
    setSubmitting(true);
    setError('');
    try {
      await act({ type: 'answer', id: session.id, requestId: request.id, value });
    } catch (e) {
      responding.current = false;
      setError(e instanceof Error ? e.message : String(e));
      setSubmitting(false);
      return;
    }
    if (value) onApproved?.();
    else if (revision) onRevisePlan?.('请先修改上一版计划，重新提交给我确认，暂不执行。\n' + revision);
  }
  return <footer className="work-plan-actions" data-request-id={request.id}>
    {error && <p className="pi-danger" role="alert">{error}</p>}
    {invalid && <p role="status">计划不完整，请退回后重新提交。</p>}
    <div className="pi-pending-actions">
      {editing ? <>
        <label className="work-plan-amend">
          修改要求
          <textarea value={adjustment} disabled={submitting} autoFocus
            placeholder="哪些内容需要调整？" onChange={event => adjust(event.target.value)} />
        </label>
        <button type="button" className="pi-button" disabled={submitting} onClick={() => edit(false)}>取消</button>
        <button type="button" className="pi-button pi-primary" disabled={submitting || !adjustment.trim()}
          onClick={() => void respond(false, adjustment.trim())}>退回并加入草稿</button>
      </> : <>
        {onRevisePlan && <button type="button" className="pi-button work-plan-edit" disabled={submitting}
          onClick={() => edit(true)}>修改计划</button>}
        <button type="button" className="pi-button" disabled={submitting} onClick={() => void respond(false)}>拒绝</button>
        {!invalid && <button type="button" className="pi-button pi-primary" disabled={submitting}
          onClick={() => void respond(true)}>按计划执行</button>}
      </>}
    </div>
  </footer>;
}

// Older workers submitted numbered steps without a standalone document. Keep
// these reviewable inline. A malformed snapshot must not be approved as a legacy plan.
export function PlanRequest({ request, ...owner }: Decision & { request: Pending }) {
  const open = useContext(OpenWorkPlan);
  const document = request.planDocument;
  const valid = submitted(document);
  const legacy = !document && /^1\. \S/m.test(request.detail);
  const session = owner.session;
  const current = currentTarget(request, session);
  return <div className="pi-pending-card" data-work-plan data-request-id={request.id}>
    {open && session.kind === 'chat' && valid ? <PlanSummary document={document} /> :
      <details className="work-plan-inline">
        <summary className="work-plan-summary">
          {valid ? preview(document.title, document.summary) : preview(request.title, request.detail.split('\n')[0])}
        </summary>
        {valid ? <Markdown text={document.markdown} /> : <p className="work-plan-legacy">{request.detail}</p>}
        {!current && <p role="status">原项目的计划 · 只读</p>}
        {current && writable(session) && <PlanActions {...owner} request={request} invalid={!valid && !legacy} />}
      </details>}
  </div>;
}

/** Resolve only the requested version in the visible session. Reading, dismissing
 * and copying never invoke the permission action or read a path from the model. */
export function WorkPlanDocument({ view, id, back }: { view: View; id: string; back?: () => void }) {
  const owner = useContext(WorkPlanDecision);
  const reader = useRef<HTMLElement>(null);
  function revealChat() {
    // The host may have already replaced the pending request with its receipt.
    // Recheck the mounted reader and current layout after the async answer.
    const node = reader.current;
    if (node?.isConnected && node.dataset.planView === id && node.closest('[data-studio-drawer]') &&
        !node.closest('[hidden], [inert]')) back?.();
  }
  const [source, setSource] = useState(false);
  const [copyStatus, setCopyStatus] = useState('');
  const requests = view.pending.filter(item => item.kind === 'approval' && item.risk === 'plan' &&
    item.tool === 'confirm_plan' && item.planDocument?.id === id);
  const pending = requests.length === 1 ? requests[0] : undefined;
  const receipt = view.messages.find(item => !item.running && item.planDocument?.id === id &&
    (item.tool === 'confirm_plan' || item.role === 'assistant'));
  const document = receipt?.planDocument ?? pending?.planDocument;
  if (!id || typeof document?.markdown !== 'string' || !document.markdown.trim() || view.session.kind !== 'chat') return (
    <article ref={reader} data-plan-view={id} role="status">
      这版计划暂时不可用。{back && <button type="button" onClick={back}>返回对话</button>}
    </article>
  );
  const canDecide = !receipt && pending && submitted(document) && owner && owner.session.kind === 'chat' &&
    owner.session.id === view.session.id && owner.session.workspace === view.session.workspace &&
    writable(owner.session) && writable(view.session) && currentTarget(pending, view.session);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(document.markdown);
      setCopyStatus('已复制');
    } catch {
      setCopyStatus('复制失败，请选择原文复制');
    }
  };
  return (
    <article ref={reader} className="work-plan-document" data-plan-view={id} aria-label="完整计划" tabIndex={-1}>
      <header>
        <span><Icon name="file" size={16} />计划.md</span>
        <button type="button" onClick={() => setSource(value => !value)} aria-pressed={source}>
          {source ? '查看排版' : '查看原文'}
        </button>
        <button type="button" onClick={() => void copy()} title="复制 Markdown 原文">复制</button>
        {back && <button type="button" onClick={back}>返回对话</button>}
      </header>
      {(!canDecide || copyStatus) && <div className="work-plan-status" role="status">
        {!canDecide && <span>{receipt ? decision(receipt) + ' · ' : ''}只读</span>}
        {copyStatus && <span>{copyStatus}</span>}
      </div>}
      {source ? <pre>{document.markdown}</pre> : <Markdown text={document.markdown} />}
      {canDecide && <PlanActions key={JSON.stringify([view.session.id, id, pending.id, pending.revision])}
        {...owner} request={pending} onApproved={revealChat} />}
    </article>
  );
}
