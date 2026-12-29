import { useState, type FormEvent } from 'react';
import { Icon } from '../../renderer/Icons';
import type { CompanionPrefs, CompanionProps } from '../companion-contract';
import { errorText } from './personal-bridge';

const labels = { focus: '重点关注', exclude: '不推荐' };
type Field = keyof typeof labels;
const keyOf = (topic: string) => topic.normalize('NFKC').trim().replace(/\s+/gu, ' ').toLocaleLowerCase();
const date = new Intl.DateTimeFormat('zh-CN', {dateStyle: 'medium', timeStyle: 'short'});

// Update one list at a time. Contradictory changes need an explicit decision,
// and an old editor must not overwrite a rule from another window.
export function changeRule(prefs: Pick<CompanionPrefs, Field>, field: Field, before: string, next?: string) {
  const list = prefs[field];
  if (before && !list.includes(before)) throw Error('这条规则已经更新，重新打开后再试。');
  if (next === undefined) return { [field]: list.filter(value => value !== before) };
  const value = next.trim();
  if (!value || value.length > 512) throw Error('请输入 1 到 512 个字符。');
  if (list.some(item => item !== before && keyOf(item) === keyOf(value))) throw Error('这条规则已经存在。');
  const other = field === 'focus' ? 'exclude' : 'focus';
  if (prefs[other].some(item => keyOf(item) === keyOf(value)))
    throw Error('「' + labels[other] + '」中已有这个主题，请先核对并移除冲突的规则。');
  return { [field]: before ? list.map(item => item === before ? value : item) : [...list, value] };
}

type Draft = { field: Field; before: string; value: string; confirm?: boolean };

export function FocusRules({ view, run }: Pick<CompanionProps, 'view' | 'run'>) {
  const { prefs } = view;
  const [draft, setDraft] = useState<Draft>();
  const [open, setOpen] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  function edit(field: Field, before = '') {
    setDraft({ field, before, value: before });
    setOpen(undefined);
    setError('');
    setNotice('');
  }
  async function save(event: FormEvent) {
    event.preventDefault();
    if (!draft || busy) return;
    setBusy(true);
    setError('');
    try {
      const patch = changeRule(prefs, draft.field, draft.before, draft.confirm ? undefined : draft.value);
      await run({ op: 'update', patch });
      setDraft(undefined);
      setNotice(draft.confirm ? '已删除这条规则，其他规则保留。' : '已更新「' + labels[draft.field] + '」。');
    } catch (reason) {
      setError(errorText(reason));
    } finally {
      setBusy(false);
    }
  }
  const editor = draft && (
    <form className="memory-source-panel memory-form" onSubmit={save}>
      {draft.confirm ? <p>删除「{draft.before}」？只移除这条{labels[draft.field]}规则，其他偏好和记忆保留。</p> :
        <input aria-label={(draft.before ? '修改' : '添加') + labels[draft.field]} autoFocus maxLength={512}
          value={draft.value} placeholder="输入主题" disabled={busy} onChange={e => setDraft({ ...draft, value: e.target.value })} />}
      {error && <p role="alert" className="memory-danger">{error}</p>}
      <div className="memory-buttons memory-align-end">
        {draft.before && !draft.confirm && <button type="button" className="memory-link memory-danger" disabled={busy}
          onClick={() => { setDraft({...draft, confirm:true}); setError(''); }}>删除这一条</button>}
        <button type="button" className="pi-button" disabled={busy} onClick={() => {
          setDraft(draft.confirm ? {...draft, confirm:false} : undefined);
          setError('');
        }}>取消</button>
        <button type="submit" className={'pi-button ' + (draft.confirm ? 'memory-danger' : 'pi-primary')}
          disabled={busy || (!draft.confirm && (!draft.value.trim() || draft.value.trim() === draft.before))}>
          {draft.confirm ? '删除本条' : draft.before ? '保存修改' : '添加'}
        </button>
      </div>
    </form>
  );
  return (
    <>
      {notice && <p className="memory-notice" role="status">{notice}</p>}
      {(['focus', 'exclude'] as const).map(field => (
        <section className="memory-group" key={field}>
          <div className="memory-rule-header">
            <h3>{labels[field]}</h3>
            <button className="memory-link" type="button" disabled={!!draft} aria-label={'添加' + labels[field]}
              title={'添加' + labels[field]} onClick={() => edit(field)}><Icon name="plus" size={16} /></button>
          </div>
          {draft?.field === field && !draft.before && editor}
          {prefs[field].map((value, index) => {
            const source = prefs.preferenceOrigins?.find(origin => origin.field === field && origin.index === index);
            const id = field + ':' + value;
            const expanded = open === id;
            const editing = draft?.field === field && draft.before === value;
            return (
              <article className="memory-row" key={id}>
                <div className="memory-row-main">
                  <p className="memory-row-text">{value}</p>
                  <div className="memory-buttons">
                    <span className="memory-badge" data-origin="explicit">{source?.quote ? '你明确说过' : '你已指定'}</span>
                    <button type="button" className="memory-link" aria-expanded={expanded} disabled={!!draft}
                      aria-label={'查看来源 ' + value} onClick={() => setOpen(expanded ? undefined : id)}>来源 {expanded ? '⌃' : '⌄'}</button>
                    <button type="button" className="memory-link memory-muted-link" disabled={!!draft}
                      aria-label={'修改或删除 ' + value} title="修改或删除这条记录" onClick={() => edit(field, value)}>
                      <Icon name="compose" size={16} />
                    </button>
                  </div>
                </div>
                {expanded && <div className="memory-source-panel">
                  <div className="memory-source-meta">
                    {source ? (source.quote ? '你的直接指令' : '个人助理设置') + ' · ' + date.format(source.at)
                      : '原有个人偏好，未保存设置时间和原句。'}
                  </div>
                  {source?.quote && <p>“{source.quote}”</p>}
                  <div className="memory-buttons memory-align-end">
                    <button type="button" className="pi-button" onClick={() => edit(field, value)}>纠正</button>
                  </div>
                </div>}
                {editing && editor}
              </article>
            );
          })}
          {draft?.field === field && draft.before && !prefs[field].includes(draft.before) &&
            <div className="memory-confirm" role="alert">这条规则已变化。
              <button type="button" className="pi-button" onClick={() => setDraft(undefined)}>返回清单</button>
            </div>}
          {!prefs[field].length && draft?.field !== field &&
            <p className="memory-hint">{field === 'focus' ? '还没有指定重点。' : '还没有排除规则。排除仅作用于主动推荐。'}</p>}
        </section>
      ))}
    </>
  );
}
