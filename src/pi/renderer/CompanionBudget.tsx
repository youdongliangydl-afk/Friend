import { useState } from 'react';
import type { CompanionView } from '../companion-contract';
import { budgetResetAt, millions, parseMillions, remainingTokens } from '../companion-budget';
import './companion-budget.css';

type Props = {
  view: CompanionView;
  disabled: boolean;
  save: (tokens?: number) => void;
};

const day = (at: Date) => at.getMonth() + 1 + ' 月 ' + at.getDate() + ' 日';

export function CompanionBudget({ view, disabled, save }: Props) {
  const { used, reserved = 0, resetAt = budgetResetAt(Date.now()) } = view;
  const saved = view.prefs.monthlyLimit;
  const initial = saved === undefined ? '' : millions(saved);
  const [draft, setDraft] = useState(initial);
  const [remove, setRemove] = useState(false);
  const amount = parseMillions(draft);
  const invalid = amount === undefined && (draft !== '' || saved !== undefined);
  const dirty = amount !== saved || invalid;
  const total = amount ?? saved;
  const left = remainingTokens(total, view);
  const reset = new Date(resetAt);
  const end = new Date(resetAt - 1);
  const occupied = used + reserved;
  return (
    <section className="pref-block cmp-group cmp-budget" data-pref-anchor="每月总预算" aria-label="主动工作月预算">
      <h2>每月总预算<small>{end.getMonth() + 1} 月 1 日 – {day(end)}</small></h2>
      <div className="pref-block-rows cmp-card">
        <form className="cmp-budget-edit" onSubmit={event => {
          event.preventDefault();
          if (!disabled && dirty && amount !== undefined) save(amount);
        }}>
          <input type="number" inputMode="decimal" aria-label="每月总预算" aria-invalid={invalid}
            min="0" step="any" placeholder="未设置" value={draft} disabled={disabled}
            onChange={event => { setRemove(false); setDraft(event.target.value); }}
            onKeyDown={event => {
              if (event.key === 'Escape' && dirty) {
                event.preventDefault();
                event.stopPropagation();
                setDraft(initial);
              }
            }} />
          <strong>百万 Token / 月</strong>
          {dirty ? <>
            <button className="cmp-button cmp-primary" type="submit" disabled={disabled || invalid}>保存</button>
            <button className="cmp-button cmp-quiet" type="button" disabled={disabled} onClick={() => setDraft(initial)}>取消</button>
          </> : saved !== undefined && !remove &&
            <button type="button" className="cmp-button cmp-quiet" disabled={disabled} onClick={() => setRemove(true)}>取消上限</button>}
        </form>
        {invalid && <p role="alert">请输入非负数，最多保留 6 位小数。</p>}
        {remove && <div className="cmp-inline-form">
          <span>取消上限可能产生额外费用</span>
          <button className="cmp-button" type="button" disabled={disabled} onClick={() => setRemove(false)}>保留</button>
          <button className="cmp-button" type="button" disabled={disabled} onClick={() => save()}>确认取消上限</button>
        </div>}
        {total !== undefined &&
          <progress className="cmp-progress" max={total || 1} value={Math.min(total, occupied)}
            aria-label="本月已用和预留" aria-valuetext={millions(occupied) + ' 百万 Token'} />}
        <div className="cmp-budget-stats" aria-live="polite">
          <span>已用 <b>{millions(used)}</b>{total === undefined && ' 百万 Token'}</span>
          {reserved > 0 && <span>预留 <b>{millions(reserved)}</b></span>}
          <span>{dirty && !invalid ? '剩余预览' : '剩余'} <b>{total === undefined ? '不限' : millions(left)}</b>{total !== undefined && ' 百万 Token'}</span>
          <span>{day(reset)}重置</span>
        </div>
        {left === 0 && <p className="cmp-budget-warning" role="status">
          {total === 0 ? '主动工作已暂停 · 预算为 0'
            : used >= (total ?? Infinity) ? '本月预算已用完'
            : '剩余额度已全部预留'}
        </p>}
      </div>
    </section>
  );
}
