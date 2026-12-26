import { useRef, useState, type FormEvent } from 'react';
import type { PersonalDecision, PersonalDecisionResponse, PersonalDecisionResult } from '../personal-board-contract';
import { errorText, personalTasksApi } from './personal-bridge';
import { countPendingDecisions, type PersonalDecisionFeed } from './personal-decision-feed';

type Action = PersonalDecisionResponse | 'revealProject' | 'stopChecking';
type Submit = (decision: PersonalDecision, response?: Action) => Promise<PersonalDecisionResult>;

function DecisionCard({ decision, submit }: { decision: PersonalDecision; submit: Submit }) {
  const [selection, setSelection] = useState<PersonalDecisionResponse>();
  const [supplement, setSupplement] = useState('');
  const [error, setError] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const inFlight = useRef(false);
  const busy = submitting || decision.state === 'submitting';

  async function send(response?: Action) {
    if (inFlight.current || busy) return;
    inFlight.current = true;
    setSubmitting(true);
    setError('');
    try {
      await submit(decision, response);
    } catch (error) {
      setError(errorText(error));
    } finally {
      inFlight.current = false;
      setSubmitting(false);
    }
  }

  function submitSelection(event: FormEvent) {
    event.preventDefault();
    if (!selection) return;
    if (selection.kind === 'supplement') {
      const text = supplement.trim();
      if (!text) return;
      void send({ kind: 'supplement', text });
    } else void send(selection);
  }

  const name = `decision-${decision.id}`;
  return (
    <li className="pi-board-decision">
      <h3>{decision.title}</h3>
      {decision.detail && <p className="pi-board-text">{decision.detail}</p>}
      {decision.state === 'uncertain' ? (
        <div className="pi-board-decision-status">
          <p>{decision.canStopChecking ? '未核实收件。结束等待会保留未知结果，不会重发。' : '提交结果待核实。'}</p>
          {decision.canCheck && <button type="button" className="pi-button" disabled={busy} onClick={() => void send()}>
            核对结果
          </button>}
          {decision.canStopChecking && <button type="button" className="pi-button" disabled={busy}
            onClick={() => void send('stopChecking')}>结束等待</button>}
        </div>
      ) : decision.canRevealProject && decision.choices.length===1 && decision.choices[0].id==='ready' ? (
        <div className="pi-board-input-actions">
          <button type="button" className="pi-button" disabled={busy} onClick={()=>void send('revealProject')}>
            在访达中显示项目
          </button>
          <button type="button" className="pi-button pi-primary" disabled={busy}
            onClick={()=>void send({kind:'choice',choiceId:'ready'})}>{decision.choices[0].label}</button>
          {decision.allowReject && <button type="button" className="pi-button" disabled={busy}
            onClick={()=>void send({kind:'reject'})}>停止等待</button>}
        </div>
      ) : (
        <form onSubmit={submitSelection} className="pi-board-decision-form">
          <fieldset disabled={busy} aria-label={`处理${decision.title}`}>
            {decision.choices.map((choice) => (
              <label key={choice.id} className="pi-board-decision-option">
                <input type="radio" name={name}
                  checked={selection?.kind === 'choice' && selection.choiceId === choice.id}
                  onChange={() => setSelection({ kind: 'choice', choiceId: choice.id })} />
                <span>{choice.label}{choice.detail && <small>{choice.detail}</small>}</span>
              </label>
            ))}
            {decision.allowReject && (
              <label className="pi-board-decision-option">
                <input type="radio" name={name} checked={selection?.kind === 'reject'}
                  onChange={() => setSelection({ kind: 'reject' })} />
                <span>拒绝</span>
              </label>
            )}
            {decision.allowSupplement && (
              <label className="pi-board-decision-option">
                <input type="radio" name={name} checked={selection?.kind === 'supplement'}
                  onChange={() => setSelection({ kind: 'supplement', text: '' })} />
                <span>补充要求</span>
              </label>
            )}
            {decision.allowSupplement && selection?.kind === 'supplement' && (
              <textarea aria-label="补充要求" maxLength={4000} rows={3} value={supplement}
                onChange={(event) => setSupplement(event.target.value)} />
            )}
          </fieldset>
          <button type="submit" className="pi-button pi-primary"
            disabled={busy || !selection || (selection.kind === 'supplement' && !supplement.trim())}>
            {busy ? '正在提交…' : '提交决定'}
          </button>
        </form>
      )}
      {error && <p className="pi-board-decision-error" role="alert">{error}</p>}
    </li>
  );
}

export function DecisionCards({ decisions, submit }: { decisions: PersonalDecision[]; submit: Submit }) {
  if (!decisions.length) return null;
  const count = countPendingDecisions(decisions);
  const label = count ? `待我处理 ${count}` : '待核实决定';
  return (
    <section className="pi-board-decisions" aria-label={label}>
      <h2>{label}</h2>
      <ul className="pi-board-rows">
        {decisions.map((decision) => <DecisionCard decision={decision} key={decision.token} submit={submit} />)}
      </ul>
    </section>
  );
}

export function PersonalDecisionList({ ownerId, feed }: { ownerId: string; feed: PersonalDecisionFeed }) {
  async function submit(decision: PersonalDecision, response?: Action) {
    const api = personalTasksApi();
    if (!api) throw Error('个人事项的决定入口暂不可用。');
    const request = { ownerId, decisionId: decision.id, token: decision.token };
    if (response === 'revealProject') return api({op:'revealDecisionProject',...request});
    try {
      if (response === 'stopChecking') return await api({ op: 'stopDecisionCheck', ...request });
      return response ? await api({ op: 'resolveDecision', ...request, response })
        : await api({ op: 'checkDecision', ...request });
    } finally {
      feed.reload();
    }
  }
  if (feed.status === 'unavailable') return (
    <section className="pi-board-decisions" aria-label="待处理决定暂不可用">
      <p className="pi-board-hint">待处理决定暂不可用。</p>
      <div><button type="button" className="pi-button" onClick={feed.reload}>重试</button></div>
    </section>
  );
  if (feed.status === 'loading' || !feed.decisions)
    return <p className="pi-board-hint">正在读取待处理决定…</p>;
  return <DecisionCards decisions={feed.decisions} submit={submit} />;
}
