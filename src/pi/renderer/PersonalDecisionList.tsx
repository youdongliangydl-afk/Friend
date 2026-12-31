import { useId, useRef, useState, type FormEvent } from 'react';
import type { PersonalBoardItem, PersonalDecision, PersonalDecisionResponse, PersonalDecisionResult } from '../personal-board-contract';
import { Icon } from '../../renderer/Icons';
import { FileReviewTarget } from './PersonalFileApproval';
import { displayName } from './personal-matter-view';
import { missingLocation, PersonalDecisionContext } from './PersonalDecisionContext';
import { errorText, personalTasksApi } from './personal-bridge';
import { countPendingDecisions, type PersonalDecisionFeed } from './personal-decision-feed';

type Action = PersonalDecisionResponse | 'revealProject' | 'stopChecking';
type Submit = (decision: PersonalDecision, response?: Action) => Promise<PersonalDecisionResult>;
type Feedback = { message: string; error?: boolean; status?: PersonalDecisionResult['status'] };
type MissingActions = { matter: string; pick?: () => void; close: () => void };
type RelatedMatters = { items?: PersonalBoardItem[]; onOpenDetail?: (id: string) => void; missing?: MissingActions };

function ticketKey({ id, token, version, compare, updated }: PersonalDecision) {
  return JSON.stringify([id, token, version, compare?.revision, updated]);
}

// A resolved decision confirms the answer only. File writes and execution outcomes
// are shown only when the host has supplied their receipt.
export function decisionFeedback(result: PersonalDecisionResult, action?: Action) {
  if (result.message?.trim()) return result.message;
  if (result.status === 'uncertain') return '提交结果待核实，暂不重复操作。';
  if (action === 'revealProject') return '已请求在访达中显示文件夹，仍在等待补齐资料。';
  if (result.status === 'pending') return '这项决定仍待处理，请核对最新内容。';
  if (action === 'stopChecking') return '已结束等待，结果仍未知。';
  if (!action) return '已核对这次提交的结果。';
  return '已收到你的决定。';
}

function DecisionOption({ name, label, detail, effect, checked, select }: {
  name: string; label: string; detail?: string; effect?: string; checked: boolean; select: () => void;
}) {
  const id = useId();
  return <label className="pi-board-decision-option">
    <input type="radio" name={name} checked={checked} onChange={select}
      aria-label={label} aria-describedby={detail || effect ? id : undefined} />
    <span>{label}
      {(detail || effect) && <span id={id}>
        {detail && <small>{detail}</small>}
        {effect && effect !== detail && <small>{effect}</small>}
      </span>}
    </span>
  </label>;
}

type CardProps = {
  decision: PersonalDecision; submit: Submit; visible: boolean; refreshing: boolean;
  missing?: MissingActions; openMatter?: () => void; feedback?: Feedback; notify: (value?: Feedback) => void;
};

// The host can change the ticket before this window has even seen the question.
// Remember only whether this window picked an option. Never carry the option or
// any draft across a new ticket, even for the same decision.
function DecisionCard(props: CardProps) {
  const [chosenFor, setChosenFor] = useState<string>();
  const ticket = ticketKey(props.decision);
  return <DecisionForm key={ticket} {...props}
    expired={!!chosenFor && chosenFor !== ticket && props.decision.state === 'pending'}
    onChoose={() => setChosenFor(ticket)} />;
}

function DecisionForm({ decision, submit, visible, refreshing, openMatter, missing, feedback, notify, expired, onChoose }:
  CardProps & { expired: boolean; onChoose(): void }) {
  const [selection, setSelection] = useState<PersonalDecisionResponse>();
  const [supplement, setSupplement] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const inFlight = useRef(false);
  const name = useId();
  const submittingDecision = submitting || decision.state === 'submitting';
  const busy = refreshing || submittingDecision;
  const uncertain = decision.state === 'uncertain' || decision.compare?.state === 'uncertain';

  function choose(value: PersonalDecisionResponse) {
    onChoose();
    setSelection(value);
  }

  async function send(response?: Action) {
    if (!visible || inFlight.current || busy) return;
    inFlight.current = true;
    setSubmitting(true);
    notify();
    try {
      const result = await submit(decision, response);
      notify({ message: decisionFeedback(result, response), status: result.status });
      if (response !== 'revealProject') setSelection(undefined);
    } catch (error) {
      notify({ message: errorText(error), error: true });
    } finally {
      inFlight.current = false;
      setSubmitting(false);
    }
  }

  function submitSelection(event: FormEvent) {
    event.preventDefault();
    if (!selection || uncertain) return;
    if (selection.kind === 'supplement') {
      const text = supplement.trim();
      if (!text) return;
      void send({ kind: 'supplement', text });
    } else void send(selection);
  }

  if (!visible) return null;
  const kind = decision.kind && {
    project: '选择文件夹', missing: '补齐资料', trash: '核对旧副本',
    conflict: decision.compare?.reason === 'changed' ? '共用文件确认' : '共用文件冲突',
  }[decision.kind];
  const ready = decision.choices.length === 1 && decision.choices[0].id === 'ready' &&
    (decision.canRevealProject || decision.kind === 'missing') ? decision.choices[0] : undefined;
  if (decision.kind === 'trash' && !uncertain) {
    const selected = selection?.kind === 'choice' ? selection.choiceId :
      decision.choices.length === 1 ? decision.choices[0].id : undefined;
    const copy = decision.choices.find(choice => choice.id === selected);
    const preview = copy && decision.trashPreviews?.[copy.id];
    return <li className="pi-board-decision pa-file-review" aria-busy={busy}>
      {expired && <p role="alert">副本已变化，请重新核对。</p>}
      <fieldset className="pi-board-decision-form" disabled={busy} aria-label="选择一个旧副本">
        {decision.choices.map((choice, index) => decision.choices.length === 1
          ? <FileReviewTarget key={choice.id} path={choice.label} detail={choice.detail}/>
          : <label className="pi-board-decision-option" key={choice.id}>
            <input type="radio" name={name} checked={selected === choice.id}
              aria-label={choice.label} aria-describedby={choice.detail ? name + '-' + index : undefined}
              onChange={() => choose({ kind: 'choice', choiceId: choice.id })} />
            <FileReviewTarget path={choice.label} detail={choice.detail} detailId={name + '-' + index}/>
          </label>)}
      </fieldset>
      {preview !== undefined && <details key={selected}>
        <summary>预览</summary>
        <pre tabIndex={0} aria-label="旧副本预览">{preview || '（空文件）'}</pre>
      </details>}
      <p className="pi-board-text">保留原文件和最新副本。旧副本移到本机废纸篓，清空前可还原。</p>
      <div className="pi-pending-actions">
        <button type="button" className="pi-button pa-file-destructive" disabled={busy || !copy}
          onClick={() => copy && void send({ kind: 'choice', choiceId: copy.id })}>移到废纸篓</button>
        {decision.allowReject && <button type="button" className="pi-button"
          disabled={busy} onClick={() => void send({ kind: 'reject' })}>取消</button>}
      </div>
      {feedback && <p role={feedback.error ? 'alert' : 'status'}>{feedback.message}</p>}
    </li>;
  }
  if (missing && decision.kind === 'missing' && decision.state === 'pending' && !uncertain && ready) {
    const paths = decision.paths ?? [];
    return <li className="pi-board-decision pa-missing" aria-busy={busy}>
      <div className="pa-missing-header">
        <strong>{missing.matter} · {paths.length ? '还缺 ' + paths.length + ' 个文件' : '还缺资料'}</strong>
        {decision.allowReject && <button type="button" title={decision.rejectEffect} disabled={busy}
          onClick={() => void send({kind:'reject'})}>停止等待</button>}
        <button type="button" aria-label="收起待办详情" onClick={missing.close}>收起</button>
      </div>
      <div className="pa-missing-pick">
        <Icon name="file" size={22}/>
        <div>
          {paths.map(path => {
            const location = missingLocation(decision, path);
            const filename = displayName(path);
            return <div key={path}><b>{filename}</b>
              {location !== filename && <small><bdi>{location}</bdi></small>}</div>;
          })}
          <small>{missing.pick ? '所选文件先加入对话草稿，核对后再发送。' : '已加入草稿，请核对后发送。'}</small>
        </div>
        {missing.pick && <button type="button" className="pi-button pi-primary" disabled={busy} onClick={missing.pick}>
          <Icon name="plus" size={14}/>{paths.length === 1 ? '选择这份文件' : '选择文件'}
        </button>}
      </div>
      <div className="pa-missing-recheck">
        <div>
          也可以放回原文件夹
          {decision.canRevealProject && <button type="button" disabled={busy} onClick={() => void send('revealProject')}>
            <Icon name="folder" size={14}/>显示文件夹
          </button>}
          <small>{paths.length === 1 ? '只核对这份文件，补齐后继续。' : '只核对这些文件，补齐后继续。'}</small>
        </div>
        <button type="button" disabled={busy} onClick={() => void send({kind:'choice',choiceId:ready.id})}>
          已放回，重新检查
        </button>
      </div>
      {expired && <p>内容已变更，请重新核对。</p>}
      {busy && <small role="status">正在核对…</small>}
      {feedback && <p role={feedback.error ? 'alert' : 'status'}>{feedback.message}</p>}
    </li>;
  }
  return (
    <li className="pi-board-decision" aria-busy={busy}>
      {(kind || openMatter) && <div className="pi-decision-meta">
        {kind && <strong>{kind}</strong>}
        {decision.version !== undefined && <span>第 {decision.version} 版</span>}
        {openMatter && <button type="button" onClick={openMatter} disabled={busy}>查看关联事项</button>}
      </div>}
      <h3>{decision.title}</h3>
      {expired && !uncertain && <p className="pi-decision-updated">内容有变化，原选择已失效。请核对后重新选择。</p>}
      <PersonalDecisionContext decision={decision} />
      {uncertain ? (
        <div className="pi-board-decision-status">
          {feedback?.status === 'uncertain'
            ? <p role="status">{feedback.message}{decision.canStopChecking && '结束等待会保留未知结果，不会重发。'}</p>
            : <p>{decision.canStopChecking ? '未核实收件。结束等待会保留未知结果，不会重发。'
              : decision.canCheck ? '提交结果待核实。只核对已有结果，不会重复操作。' : '提交结果待核实，暂时不能重复提交。'}</p>}
          {decision.canCheck && <button type="button" className="pi-button" disabled={busy} onClick={() => void send()}>
            核对结果
          </button>}
          {decision.canStopChecking && <button type="button" className="pi-button" disabled={busy}
            onClick={() => void send('stopChecking')}>结束等待</button>}
        </div>
      ) : ready ? (
        <div className="pi-decision-input-actions">
          {decision.canRevealProject && <div>
            <button type="button" className="pi-button" disabled={busy} aria-describedby={name + '-reveal'}
              onClick={() => void send('revealProject')}>在访达中显示文件夹</button>
            <small id={name + '-reveal'}>仅打开目录，任务继续等待。</small>
          </div>}
          <div>
            <button type="button" className="pi-button pi-primary" disabled={busy} aria-describedby={name + '-ready'}
              onClick={() => void send({ kind: 'choice', choiceId: ready.id })}>{ready.label}</button>
            <small id={name + '-ready'}>{ready.effect || ready.detail || '重新检查所需文件，齐全后继续原任务。'}</small>
          </div>
          {decision.allowReject && <div>
            <button type="button" className="pi-button" disabled={busy} aria-describedby={name + '-reject'}
              onClick={() => void send({ kind: 'reject' })}>停止等待</button>
            <small id={name + '-reject'}>{decision.rejectEffect || '停止等待补件的步骤。'}</small>
          </div>}
        </div>
      ) : (
        <form onSubmit={submitSelection} className="pi-board-decision-form">
          <fieldset disabled={busy} aria-label={`处理${decision.title}`}>
            {decision.choices.map(choice => {
              const destination = choice.id === 'copy' && decision.compare?.destination;
              const effect = destination && !choice.detail?.includes(destination) && !choice.effect?.includes(destination)
                ? [choice.effect, '另存至 ' + destination].filter(Boolean).join(' ') : choice.effect;
              return <DecisionOption key={choice.id} name={name} label={choice.label} detail={choice.detail} effect={effect}
                checked={selection?.kind === 'choice' && selection.choiceId === choice.id}
                select={() => choose({ kind: 'choice', choiceId: choice.id })} />;
            })}
            {decision.allowReject && <DecisionOption name={name} label="拒绝" effect={decision.rejectEffect}
              checked={selection?.kind === 'reject'} select={() => choose({ kind: 'reject' })} />}
            {decision.allowSupplement && <DecisionOption name={name} label="补充要求" effect={decision.supplementEffect}
              checked={selection?.kind === 'supplement'} select={() => choose({ kind: 'supplement', text: '' })} />}
            {decision.allowSupplement && selection?.kind === 'supplement' && (
              <textarea aria-label="补充要求" maxLength={4000} rows={3} value={supplement}
                onChange={(event) => setSupplement(event.target.value)} />
            )}
          </fieldset>
          <button type="submit" className="pi-button pi-primary"
            disabled={busy || !selection || (selection.kind === 'supplement' && !supplement.trim())}>
            {submittingDecision ? '正在提交…' : refreshing ? '正在刷新…' : '提交决定'}
          </button>
        </form>
      )}
      {submittingDecision && (ready || uncertain) && <p className="pi-board-hint">正在处理…</p>}
      {feedback && !(uncertain && feedback.status === 'uncertain') && <p className={feedback.error ? 'pi-board-decision-error' : 'pi-board-text'}
        role={feedback.error ? 'alert' : 'status'}>{feedback.message}</p>}
    </li>
  );
}

export function DecisionCards({ decisions, submit, visible = true, refreshing = false, items, onOpenDetail, missing }: RelatedMatters & {
  decisions: PersonalDecision[]; submit: Submit; visible?: boolean; refreshing?: boolean;
}) {
  const [feedback, setFeedback] = useState(() => new Map<string, Feedback & { decisionId: string }>());
  function record(ticket: string, decisionId: string, value?: Feedback) {
    setFeedback(previous => {
      const next = new Map(previous);
      if (value) next.set(ticket, { ...value, decisionId });
      else {
        // A new attempt supersedes old errors for this question only.
        for (const [key, prior] of next) {
          if (key === ticket || (prior.decisionId === decisionId && prior.status !== 'resolved')) next.delete(key);
        }
      }
      return next;
    });
  }
  const count = countPendingDecisions(decisions);
  const label = count ? `待我处理 ${count}` : '待核实决定';
  // The feed can remove a card before its submit promise settles. Keep the
  // receipt in the owner-scoped list instead of moving it to another card.
  const active = new Set(decisions.map(ticketKey));
  const receipts = visible ? [...feedback].filter(([ticket, notice]) =>
    !active.has(ticket) && (notice.status === 'resolved' ||
      (notice.error && !decisions.some(item => item.id === notice.decisionId)))) : [];
  if (!decisions.length && !receipts.length) return null;
  return (
    <>
      {receipts.map(([ticket, receipt]) => <div className="pi-decision-receipt" key={ticket}>
        <p className={receipt.error ? 'pi-board-decision-error' : 'pi-board-text'}
          role={receipt.error ? 'alert' : 'status'}>{receipt.message}</p>
        <button type="button" onClick={() => record(ticket, receipt.decisionId)}>关闭提示</button>
      </div>)}
      {!!decisions.length && <section className={visible ? 'pi-board-decisions' : undefined} aria-label={visible ? label : undefined} hidden={!visible}>
        {visible && <h2>{label}</h2>}
        <ul className="pi-board-rows">
          {decisions.map(decision => {
            const id = decision.matterId;
            const openMatter = id && onOpenDetail && items?.some(item => item.id === id) ? () => onOpenDetail(id) : undefined;
            const ticket = ticketKey(decision);
            return <DecisionCard decision={decision} key={decision.id} submit={submit} missing={missing} visible={visible} refreshing={refreshing}
              openMatter={openMatter} feedback={feedback.get(ticket)} notify={value => record(ticket, decision.id, value)} />;
          })}
        </ul>
      </section>}
    </>
  );
}

// The composer offers one decision at a time. Only the affected files,
// consequences and choices belong here, never the other assignments.
function conversationDecision(d: PersonalDecision): PersonalDecision {
  const publicFields = { ...d, blockedSteps: undefined, independentSteps: undefined, inputProject: undefined };
  if (d.kind === 'project') return {
    ...publicFields, title: '选择文件夹',
    detail: d.choices.length ? '请核对本次要使用的文件夹。' : '当前没有可选的文件夹，请先核对原来的位置。',
    rejectEffect: '取消本次选择，其他事项不受影响。',
  };
  if (d.kind === 'missing') return {
    ...publicFields, title: '补充资料', inputProject: d.inputProject && displayName(d.inputProject),
    detail: '可以随消息附上文件，也可以放回原目录后继续。',
    rejectEffect: '结束本次等待，保留已有文件。',
  };
  return publicFields;
}

export function PersonalDecisionList({ ownerId, feed, items, onOpenDetail, selectedId, onResolved, missing }: RelatedMatters & {
  ownerId: string; feed: PersonalDecisionFeed; selectedId?: string; onResolved?: (receipt: string) => void;
}) {
  async function submit(decision: PersonalDecision, response?: Action) {
    const current = feed.status === 'ready' && !feed.refreshing &&
      feed.decisions?.find(item => ticketKey(item) === ticketKey(decision));
    const pendingAction = !!response && response !== 'stopChecking';
    if (!current || (pendingAction ? current.state !== 'pending' : current.state !== 'uncertain'))
      throw Error('请先核对当前待处理决定。');
    const api = personalTasksApi();
    if (!api) throw Error('个人事项的决定入口暂不可用。');
    const request = { ownerId, decisionId: decision.id, token: decision.token };
    try {
      if (response === 'revealProject') return await api({ op: 'revealDecisionProject', ...request });
      const result = response === 'stopChecking' ? await api({ op: 'stopDecisionCheck', ...request })
        : response ? await api({ op: 'resolveDecision', ...request, response })
        : await api({ op: 'checkDecision', ...request });
      if (selectedId && result.status === 'resolved') {
        const message = decision.kind === 'project' && response && response !== 'stopChecking'
          ? response.kind === 'reject' ? '已取消这次选择。' : '已收到你的选择。'
          : decisionFeedback(result, response);
        onResolved?.(message);
        return { ...result, message };
      }
      return result;
    } finally {
      feed.reload();
    }
  }
  const all = feed.status === 'ready' ? feed.decisions : feed.status === 'unavailable' ? feed.retainedDecisions : undefined;
  const decisions = selectedId ? all?.filter(d => d.id === selectedId).map(conversationDecision) : all;
  return (
    <>
      {feed.status === 'unavailable' ? (
        <section className="pi-board-decisions" aria-label="待处理决定暂不可用">
          <p className="pi-board-hint">待处理决定暂不可用。</p>
          <div><button type="button" className="pi-button" disabled={feed.refreshing} onClick={feed.reload}>
            {feed.refreshing ? '正在重试…' : '重试'}
          </button></div>
        </section>
      ) : !decisions && <p className="pi-board-hint">正在读取待处理决定…</p>}
      <DecisionCards key={JSON.stringify([ownerId, selectedId])} missing={missing} decisions={decisions ?? []} submit={submit} visible={feed.status === 'ready'}
        items={items} onOpenDetail={onOpenDetail} refreshing={feed.status === 'ready' && feed.refreshing === true} />
    </>
  );
}
