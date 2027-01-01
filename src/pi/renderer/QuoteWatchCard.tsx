import { useRef, useState, type ReactNode } from 'react';
import { Icon } from '../../renderer/Icons';
import type { QuoteWatchAction, QuoteWatchCard as View } from '../quote-watch-contract';

const date = new Intl.DateTimeFormat('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
const amount = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 2 });
const yuan = (minor: number) => amount.format(minor / 100) + ' 元';
const labels = {
  scheduled: '盯价中', checking: '核对中', unstable: '暂未核实', paused: '已暂停',
  revoked: '来源授权已失效', expired: '已到期', ended: '盯价已结束',
} as const;
type WithoutToken<T> = T extends unknown ? Omit<T, 'token'> : never;
type Command = WithoutToken<QuoteWatchAction>;

function moneyInput(input: string) {
  const parts = /^(\d{1,12})(?:\.(\d{1,2}))?$/u.exec(input.trim());
  if (!parts) return;
  return Number(parts[1]) * 100 + Number((parts[2] ?? '').padEnd(2, '0'));
}

function Item({ label, children }: { label: string; children: ReactNode }) {
  return <div className="quote-watch__detail"><dt>{label}</dt><dd>{children}</dd></div>;
}

export function QuoteWatchCard({ card, act }: { card: View; act: (action: QuoteWatchAction) => Promise<void> }) {
  const [budget, setBudget] = useState<string>();
  const [deadline, setDeadline] = useState('');
  const [dialog, setDialog] = useState<{ kind: 'budget' | 'end'; token: string }>();
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<{ token: string; message: string }>();
  const pending = useRef(false);

  async function submit(command: Command) {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setFailure(undefined);
    try {
      await act({ ...command, token: card.token } as QuoteWatchAction);
      setDialog(undefined);
    } catch (error) {
      const message = error instanceof Error ? error.message : '';
      const known = /^(?:报价明细已变更|报价明细无法核对|报价金额无法核对|请选择原报价表|请选择报价 CSV 或 TSV|报价表已变更，请重新选择|请核对报价表、预算和截止时间|截止时间已过|盯价操作已失效|盯价状态已变更)$/u.exec(message.split(/Error: /u).at(-1) ?? '');
      setFailure({ token: card.token, message: known?.[0] ?? '操作未完成' });
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }

  const error = failure?.token === card.token && <p className="quote-watch__error" role="alert">{failure.message}</p>;
  const button = (label: string, action: () => void, kind?: 'primary' | 'danger', disabled = false) =>
    <button type="button" disabled={busy || disabled} data-kind={kind} onClick={action}>{label}</button>;

  if (card.stage === 'ready') {
    return <div className="quote-watch quote-watch--ready">{button('设置盯价', () => {
      setBudget(undefined); setDeadline(''); void submit({ op: 'start' });
    })}{error}</div>;
  }

  if (card.stage === 'setup') {
    const existing = card.deadline !== undefined;
    const proposedBudget = existing ? card.budgetMinor : moneyInput(budget ?? String(card.budgetMinor / 100));
    const proposedDeadline = existing ? card.deadline! : new Date(deadline).getTime();
    return <section className="quote-watch" aria-label="限时盯价">
      <strong>限时盯价</strong>
      <dl>
        <Item label="只读来源">{button(card.sourceSelected ? card.source! : '选择报价表', () => void submit({ op: 'pick' }))}</Item>
        <Item label="预算（元）">
          <input aria-label="预算（元）" inputMode="decimal" maxLength={15} disabled={busy || existing}
            value={existing ? String(card.budgetMinor / 100) : budget ?? String(card.budgetMinor / 100)}
            onChange={event => setBudget(event.currentTarget.value)}/>
        </Item>
        <Item label="截止时间">{existing ? date.format(proposedDeadline) :
          <input type="datetime-local" aria-label="截止时间" value={deadline}
            disabled={busy}
            onChange={event => setDeadline(event.currentTarget.value)}/>}</Item>
        <Item label="核对频率">每小时</Item>
        <Item label="超支提醒">仅通知本人一次</Item>
      </dl>
      {error}
      <div className="quote-watch__actions">
        {button('取消', () => void submit({ op: 'dismiss' }))}
        {button('确认只读盯价', () => {
          if (proposedBudget !== undefined) void submit({ op: 'confirm', budgetMinor: proposedBudget, deadline: proposedDeadline });
        }, 'primary', !card.sourceSelected || !proposedBudget || !Number.isFinite(proposedDeadline))}
      </div>
    </section>;
  }

  if (card.stage === 'triggered' && card.trigger) {
    const { overMinor, previousTotalMinor, totalMinor, increases, at } = card.trigger;
    return <section className="quote-watch quote-watch--triggered" aria-label="盯价结果">
      <div className="quote-watch__heading">
        <strong role="status">超出预算 {yuan(overMinor)}</strong><small>盯价已结束</small>
      </div>
      {!!increases.length && <dl className="quote-watch__increases">
        {increases.map(change => <Item key={change.label} label={change.label}>
          {change.fromMinor === undefined ? '新增 ' + yuan(change.toMinor) : '+' + yuan(change.toMinor - change.fromMinor)}
        </Item>)}
      </dl>}
      <dl className="quote-watch__totals">
        <Item label="合计">{yuan(totalMinor)}</Item>
        <Item label="预算">{yuan(card.budgetMinor)}</Item>
      </dl>
      {card.source && <div className="quote-watch__source"><Icon name="file" size={17}/>{card.source}</div>}
      <details className="quote-watch__changes">
        <summary className="quote-watch__heading">
          <small>{date.format(at)}</small><span>查看明细</span>
        </summary>
        <dl>
          {increases.map(change => <Item key={change.label} label={change.label}>
            {change.fromMinor !== undefined ? yuan(change.fromMinor) + ' → ' : '新增 · '}{yuan(change.toMinor)}
          </Item>)}
          <Item label="合计">{yuan(previousTotalMinor)} → {yuan(totalMinor)}</Item>
          {card.offline && <Item label="离线未核对">{date.format(card.offline.from)} 至 {date.format(card.offline.to)}</Item>}
        </dl>
      </details>
    </section>;
  }
  if (card.stage === 'triggered') return null;

  const active = card.stage === 'scheduled' || card.stage === 'checking' || card.stage === 'unstable';
  const manageable = active || card.stage === 'paused';
  const currentDialog = dialog?.token === card.token ? dialog.kind : undefined;
  const editedBudget = moneyInput(budget ?? '');
  const status = card.stage === 'unstable' && card.unavailable
    ? (card.unavailable === 'changing' ? '文件写入中' : '报价金额无法读取')
    : labels[card.stage];
  return <section className="quote-watch" aria-label="限时盯价">
    <strong role="status">{status}</strong>
    <dl>
      {card.source && <Item label="报价表">{card.source}</Item>}
      <Item label="预算">{yuan(card.budgetMinor)}</Item>
      {card.deadline && <Item label="截止时间">{date.format(card.deadline)}</Item>}
      {card.checked && <Item label={'上次核对 · ' + date.format(card.checked.at)}>{yuan(card.checked.totalMinor)}</Item>}
      {card.offline && <Item label="离线未核对">{date.format(card.offline.from)} 至 {date.format(card.offline.to)}</Item>}
    </dl>
    {error}
    {currentDialog === 'budget' ? <div className="quote-watch__decision">
      <label>新预算（元）<input inputMode="decimal" maxLength={15} value={budget ?? ''} disabled={busy}
        onChange={event => setBudget(event.currentTarget.value)}/></label>
      <div className="quote-watch__actions">
        {button('取消', () => setDialog(undefined))}
        {button('保存', () => {
          if (editedBudget !== undefined) void submit({ op: 'budget', budgetMinor: editedBudget });
        }, 'primary', !editedBudget || editedBudget === card.budgetMinor)}
      </div>
    </div> : currentDialog === 'end' ? <div className="quote-watch__decision">
      <strong>停止核对这份报价？</strong>
      <div className="quote-watch__actions">
        {button('取消', () => setDialog(undefined))}
        {button('确认结束', () => void submit({ op: 'end' }), 'danger')}
      </div>
    </div> : (manageable || card.stage === 'revoked') && <div className="quote-watch__actions">
      {card.canSkip && active && button('停止本轮', () => void submit({ op: 'skip' }))}
      {active && button('暂停盯价', () => void submit({ op: 'pause' }))}
      {card.stage === 'paused' && button('恢复盯价', () => void submit({ op: 'resume' }), 'primary')}
      {card.stage === 'revoked' && button('重新核对授权', () => void submit({ op: 'reauthorize' }), 'primary')}
      {manageable && button('修改预算', () => {
        setBudget(String(card.budgetMinor / 100));
        setDialog({ kind: 'budget', token: card.token });
      })}
      {manageable && button('撤回来源授权', () => void submit({ op: 'revoke' }))}
      {button('结束盯价', () => setDialog({ kind: 'end', token: card.token }))}
    </div>}
  </section>;
}
