import { useState } from 'react';
import type { WorkDeskRow } from '../work-desk-contract';
import {
  workLookupResultText, type WorkLookupAction, type WorkLookupCard as Lookup, type WorkLookupTarget,
} from '../work-lookup-contract';
import type { WorkCheckResult } from '../work-check-contract';
import './work-lookup.css';

function localTime(at: number) {
  return new Intl.DateTimeFormat('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }).format(at);
}

function Target({ target }: { target: WorkLookupTarget }) {
  return <div className="work-lookup-target"><span>{target.project}</span><span>{target.worktree}</span><span>{target.subject}</span></div>;
}

function TestFacts({ check }: { check: WorkCheckResult | null }) {
  if (!check) return null;
  const old = check.status === 'stale';
  const recorded = old && check.recorded ? (check.recorded === 'passed' ? '当时通过' : '当时未通过') : '';
  const measurement = check.measurement;
  const operator = { '=': '=', '<': '<', '>': '>', '<=': '≤', '>=': '≥' };
  return <>
    {!!check.at && <small>{localTime(check.at)}{recorded && ' · ' + recorded}</small>}
    {measurement && <dl>
      <dt>视口</dt><dd>{measurement.width} × {measurement.height} px</dd>
      <dt>要求</dt><dd>{operator[measurement.expected.operator]} {measurement.expected.value} {measurement.expected.unit}</dd>
      <dt>{old ? '当时实测' : '实测'}</dt><dd>{measurement.actual.value} {measurement.actual.unit}</dd>
    </dl>}
  </>;
}

export function WorkLookupCard({ row, act }: {
  row: WorkDeskRow<Lookup>;
  act: (action: WorkLookupAction) => Promise<void>;
}) {
  const [pending, setPending] = useState(false);
  const [errorToken, setErrorToken] = useState('');
  const card = row.card;
  const token = 'token' in card ? card.token : '';
  const action = (op: Exclude<WorkLookupAction['op'], 'choose'>, label: string, primary = false) =>
    <button type="button" className={primary ? 'work-lookup-primary' : undefined} disabled={pending && op !== 'cancel'}
      onClick={() => void submit({ op, token })}>{label}</button>;

  async function submit(value: WorkLookupAction) {
    if (pending && value.op !== 'cancel') return;
    setErrorToken('');
    setPending(true);
    try { await act(value); }
    catch { setErrorToken(value.token); }
    finally { setPending(false); }
  }

  let body;
  switch (card.state) {
    case 'choose':
      body = <><strong>选择项目会话</strong><div className="work-lookup-choices">
        {card.choices.map(choice => <button key={choice.choice} type="button" disabled={pending}
          onClick={() => void submit({ op: 'choose', token, choice: choice.choice })}>
          <Target target={choice} />
        </button>)}
      </div><div className="work-lookup-actions">{action('cancel', '取消')}</div></>;
      break;
    case 'permit':
      body = <><strong>核对{card.target.subject ? card.target.subject + '的' : '项目'}测试</strong><Target target={card.target} />
        <small>{card.file}{card.viewport && ' · ' + card.viewport.join(' × ') + ' px'}</small>
        <div className="work-lookup-actions">{action('cancel', '取消')}{action('permit', '仅允许这一次', true)}</div></>;
      break;
    case 'reading':
      body = <><strong>核对中</strong><Target target={card.target} />
        <div className="work-lookup-actions">{action('cancel', '取消')}</div></>;
      break;
    case 'result':
      body = <><strong role="status">{workLookupResultText(card.check)}</strong><Target target={card.target} />
        <TestFacts check={card.check} /></>;
      break;
    case 'expired':
      body = <><strong>核对已失效</strong><div className="work-lookup-actions">
        {action('cancel', '取消')}{card.reselect && action('reselect', '改选项目', true)}</div></>;
      break;
    case 'missing':
      body = <strong>未找到检查</strong>;
      break;
    case 'cancelled':
      body = <strong>已取消</strong>;
      break;
    case 'watchPermit':
      body = <><strong>测试提醒模拟</strong><Target target={card.target} />
        <small>新版通过 · 截至 {localTime(card.until)}</small>
        <div className="work-lookup-actions">{action('cancel', '取消')}{action('simulate', '模拟一次提醒', true)}</div></>;
      break;
    case 'watchResult':
      body = <><strong role="status">{card.passedAt ? '模拟 · 新版已通过' : '模拟 · 无新版通过记录'}</strong>
        <Target target={card.target} />{card.passedAt && <small>{localTime(card.passedAt)}</small>}</>;
      break;
  }

  return <section className="work-lookup-card" data-state={card.state}>
    {body}{token && errorToken === token && <p role="status">操作失败，请重试</p>}
  </section>;
}
