import { useId, useRef, useState } from 'react';
import { Icon } from '../../renderer/Icons';
import type { QuoteWatchAction, QuoteWatchCard as WatchCard } from '../quote-watch-contract';
import type { WorkDeskRow } from '../work-desk-contract';
import type { WorkQuoteAction, WorkQuoteCard as QuoteCard } from '../work-quote-contract';
import { QuoteWatchCard } from './QuoteWatchCard';

type Props = {
  row: WorkDeskRow<QuoteCard>;
  act: (action: WorkQuoteAction) => Promise<void>;
  watch?: WatchCard;
  watchAct?: (action: QuoteWatchAction) => Promise<void>;
};

function amount(cents: number, currency: string): string {
  const value = cents / 100;
  const precision = { minimumFractionDigits: cents % 100 ? 2 : 0, maximumFractionDigits: 2 };
  if (currency === 'CNY') return `${value.toLocaleString('zh-CN', precision)} 元`;
  return value.toLocaleString('zh-CN', { ...precision, style: 'currency', currency, currencyDisplay: 'code' });
}

function QuoteRows({ rows, compact = false }: { rows: { label: string; value: string }[]; compact?: boolean }) {
  if (!rows.length) return null;
  return <dl className={compact ? "work-quote__rows work-quote__totals" : "work-quote__rows"}>
    {rows.map(({ label, value }, index) => <div key={index}>
      <dt>{label}</dt><dd>{value}</dd>
    </div>)}
  </dl>;
}

export function WorkQuoteCard({ row, act, watch, watchAct }: Props) {
  return <>
    <QuoteReply key={JSON.stringify([row.owner, row.request, row.card.version, row.card.state])}
      card={row.card} act={act}/>
    {watch && watchAct && (watch.stage !== 'ready' || row.card.state === 'ready') &&
      <QuoteWatchCard card={watch} act={watchAct}/>}
  </>;
}

function QuoteReply({ card, act }: { card: QuoteCard; act: Props['act'] }) {
  const [selected, select] = useState<string>();
  const [entry, setEntry] = useState('');
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);
  const busy = useRef(false);
  const sourceGroup = useId();
  const version = card.version;

  async function perform(action: WorkQuoteAction) {
    if (busy.current) return;
    busy.current = true;
    setPending(true);
    setFailed(false);
    try {
      await act(action);
    } catch {
      setFailed(true);
    } finally {
      busy.current = false;
      setPending(false);
    }
  }

  const cancel = (label = '取消制表') => <button type="button" disabled={pending}
    onClick={() => void perform({ op: 'cancel', version })}>{label}</button>;
  const primary = (label: string, action: WorkQuoteAction) =>
    <button type="button" className="work-quote__primary" disabled={pending}
      onClick={() => void perform(action)}>{label}</button>;

  let content;
  switch (card.state) {
    case 'working':
      content = <><h3 role="status">正在核算报价</h3><div className="work-quote__actions">{cancel()}</div></>;
      break;
    case 'choose': {
      const choice = card.sources.find(source => source.id === selected);
      content = <>
        <fieldset className="work-quote__choices" disabled={pending}>
          <legend>{card.sources.length ? '报价来源' : '未找到可用报价'}</legend>
          {card.sources.map(source => <label key={source.id}>
            <input type="radio" name={sourceGroup} checked={selected === source.id} onChange={() => select(source.id)}/>
            <span>{source.title}</span>
            {source.detail && <small>{source.detail}</small>}
          </label>)}
        </fieldset>
        <div className="work-quote__actions">
          {cancel()}
          {card.sources.length > 0 && <button type="button" className="work-quote__primary" disabled={pending || !choice}
            onClick={() => choice && void perform({ op: 'select', version, id: choice.id })}>使用这份报价</button>}
        </div>
      </>;
      break;
    }
    case 'needed': {
      const reply = entry.trim();
      content = <>
        <h3>{card.issue.message}</h3>
        <QuoteRows rows={card.issue.rows ?? []}/>
        <form onSubmit={event => {
          event.preventDefault();
          if (card.canReplace && reply) void perform({ op: 'supply', version, text: reply });
        }}>
          {card.canReplace && <textarea aria-label="补充报价" placeholder="例如：运输费 480 元" rows={2} maxLength={8000}
            value={entry} disabled={pending} onChange={event => setEntry(event.target.value)}/>}
          <div className="work-quote__actions">
            {cancel()}
            {card.canReplace && <button type="submit" className="work-quote__primary" disabled={pending || !reply}>
              核算报价
            </button>}
          </div>
        </form>
      </>;
      break;
    }
    case 'route': {
      const fee = card.cost?.trim() || '未知';
      const quotaReason = /^(?:当前)?套餐额度(?:已)?用尽[。！!]?$/u.test(fee) ? '套餐额度用尽' :
        /^(?:(?:5 小时|当前时段)(?:及本周)?|本周)额度已用尽$/u.test(fee) ? fee : undefined;
      content = <>
        <div className="work-quote__heading">
          <h3>{quotaReason ?? '制表已暂停'}</h3>
          {quotaReason && <small>制表已暂停</small>}
        </div>
        <QuoteRows rows={[
          { label: '账号', value: card.account }, { label: '资料', value: card.scope },
          ...(!quotaReason ? [{ label: '费用', value: fee }] : []),
        ]}/>
        <div className="work-quote__actions">
          {cancel()}
          {card.canConfirm && primary('核对账号与费用', { op: 'confirmRoute', version })}
        </div>
      </>;
      break;
    }
    case 'paused':
      content = <>
        <h3>{card.title}</h3>
        <QuoteRows rows={[
          ...(card.checked ? [{ label: '已核对', value: card.checked }] : []),
          ...(card.pending ? [{ label: '待核对', value: card.pending }] : []),
        ]}/>
        <div className="work-quote__actions">
          {cancel('结束制表')}
          {card.resume && primary('核对窗口', { op: 'continue', version })}
        </div>
      </>;
      break;
    case 'unknown':
      content = <>
        <h3>写入结果未知</h3>
        <QuoteRows rows={[{ label: '表格', value: card.name }]}/>
        <div className="work-quote__actions">
          {cancel('结束制表')}
          {primary('只核对原文件', { op: 'check', version })}
        </div>
      </>;
      break;
    case 'mismatch':
      content = <>
        <h3>表格未通过核对</h3>
        <QuoteRows rows={[
          { label: '原报价合计', value: amount(card.expectedCents, card.currency) },
          ...(card.observedCents === undefined ? [] : [{ label: '表内合计', value: amount(card.observedCents, card.currency) }]),
        ]}/>
        {card.items.length > 0 && <details>
          <summary>原报价条目</summary>
          <QuoteRows rows={card.items.map(item => ({ label: item.name, value: amount(item.amountCents, card.currency) }))}/>
        </details>}
        <div className="work-quote__actions">{cancel('结束制表')}</div>
      </>;
      break;
    case 'ready': {
      const format = (value: number) => amount(value, card.currency);
      const balanceLabel = card.remainingCents < 0 ? '超出预算' : '预算余额';
      const previous = card.previous;
      const balance = balanceLabel + ' ' + format(Math.abs(card.remainingCents));
      const items = card.items ?? [];
      content = <>
        {items.length || previous ? <details className="work-quote__line-items">
          <summary className="work-quote__heading">
            <strong>{balance}</strong><span>明细</span>
          </summary>
          <QuoteRows rows={[
            ...items.map(item => ({ label: item.name, value: format(item.amountCents) })),
            ...(previous ? [{ label: '上版余额', value: format(previous.remainingCents) }] : []),
          ]}/>
        </details> : <h3>{balance}</h3>}
        <QuoteRows compact rows={[
          { label: '合计', value: format(card.totalCents) },
          { label: '预算', value: previous && previous.budgetCents !== card.budgetCents
            ? `${format(previous.budgetCents)} → ${format(card.budgetCents)}` : format(card.budgetCents) },
        ]}/>
        <button type="button" className="work-quote__file" disabled={pending}
          onClick={() => void perform({ op: 'open', version, fileVersion: card.file.version })}>
          <Icon name="file" size={17}/><span>{card.file.name}</span><small aria-hidden="true">↗</small>
        </button>
        {previous && <div className="work-quote__actions">
          <button type="button" disabled={pending} onClick={() => void perform({
            op: 'open', version, fileVersion: previous.version,
          })}>打开上一版</button>
        </div>}
      </>;
      break;
    }
    case 'cancelled':
      content = <p role="status">已取消制表</p>;
      break;
    case 'unavailable':
      content = <p role="status">报价资料已不可用</p>;
      break;
  }

  return <section className="work-quote" data-state={card.state} aria-label="报价制表" aria-busy={pending || undefined}>
    {content}
    {failed && <p role="alert">操作失败，请重试</p>}
  </section>;
}
