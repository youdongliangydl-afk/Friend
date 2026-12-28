import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { Icon } from '../../renderer/Icons';
import type { CompanionRun, CompanionView } from '../companion-contract';
import {
  companionOutgoingBodyLimit, companionOutgoingSubjectLimit, type CompanionOutgoingCommand,
  type CompanionOutgoingKind, type CompanionOutgoingReceipt,
} from '../companion-outgoing-contract';
import { errorText } from './personal-bridge';

const channel: Record<CompanionOutgoingKind, string> = { mail: 'Apple Mail', lark: '飞书' };
const label: Record<CompanionOutgoingReceipt['status'], string> = {
  sending: '正在提交', accepted: '飞书已接收', queued: 'Apple Mail 已接手',
  unknown: '结果待核实', rejected: '未发送',
};
const timestamp = new Intl.DateTimeFormat('zh-CN', {
  month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});

const blank = { kind: 'mail' as CompanionOutgoingKind, from: '', to: '', subject: '', body: '' };

function Receipt({ item, busy, run }: {
  item: CompanionOutgoingReceipt; busy: boolean; run: (command: CompanionOutgoingCommand) => void;
}) {
  const waiting = item.status === 'queued' || item.status === 'unknown';
  return <article className="companion-outgoing-receipt">
    <header>
      <strong>{channel[item.kind]} · {label[item.status]}</strong>
      <time dateTime={new Date(item.at).toISOString()}>{timestamp.format(item.at)}</time>
    </header>
    {item.status === 'queued' && <p>Apple Mail 已接受本次发送请求，投递还待核实。</p>}
    {item.status === 'accepted' && <p>飞书消息 ID <code>{item.providerId}</code></p>}
    {item.status === 'unknown' && <p>本次操作结果还待核实，相同内容已暂停重发。</p>}
    {item.status === 'rejected' && <p>请核对发件账户、收件人和应用连接后重新预览。</p>}
    {item.verification === 'matching' && <p>已查到发件人、对象和内容一致的记录，本次请求仍待核实。</p>}
    {item.verification === 'missing' && <p>在已授权范围内暂未查到一致的记录，发送结果仍待核实。</p>}
    {item.verification === 'unavailable' && <p>暂时无法读取核实记录，请在{channel[item.kind]}中查看。</p>}
    {waiting && (item.stopped ? <p>已停止跟进。</p> : <div className="companion-outgoing-actions">
      <button type="button" className="companion-button" disabled={busy}
        onClick={() => run({ op: 'outgoingVerify', id: item.id })}>重新核实记录</button>
      <button type="button" className="companion-button is-plain" disabled={busy}
        onClick={() => run({ op: 'outgoingStop', id: item.id })}>停止跟进</button>
    </div>)}
  </article>;
}

/** Explicit composition in the Personal main chat. Its fields never join chat or model input. */
export function CompanionOutgoing({ view, run }: { view: CompanionView; run: CompanionRun }) {
  const [mode, setMode] = useState<'closed' | 'compose' | 'receipts'>('closed');
  const [form, setForm] = useState(blank);
  const [error, setError] = useState('');
  const [pending, setPending] = useState(false);
  const [now, setNow] = useState(Date.now);
  const alive = useRef(false);
  const inFlight = useRef(false);
  const outgoing = view.outgoing;
  const preview = outgoing?.preview;
  const expires = preview?.expires;
  const region = useId();
  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);
  useEffect(() => {
    if (expires === undefined) return;
    setNow(Date.now());
    const timer = window.setTimeout(() => setNow(Date.now()), Math.max(0, expires - Date.now()));
    return () => window.clearTimeout(timer);
  }, [expires]);

  if (!outgoing) return null;
  const available = outgoing.available;
  const kind = available.includes(form.kind) ? form.kind : available[0];
  const larkTo = outgoing.larkChats.includes(form.to) ? form.to : '';
  const expired = expires !== undefined && now >= expires;

  function execute(command: CompanionOutgoingCommand, done?: () => void) {
    if (inFlight.current) return;
    inFlight.current = true;
    setPending(true);
    setError('');
    void run(command).then(() => {
      if (alive.current) done?.();
    }, cause => {
      if (alive.current) setError(errorText(cause));
    }).finally(() => {
      inFlight.current = false;
      if (alive.current) setPending(false);
    });
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (kind === 'mail') {
      const { from, to, subject, body } = form;
      execute({ op: 'outgoingPreview', draft: { kind, to, subject, body, ...(from.trim() && { from }) } });
    } else if (kind === 'lark') {
      execute({ op: 'outgoingPreview', draft: { kind, to: larkTo, body: form.body } });
    }
  }

  function close() {
    setForm(blank);
    setError('');
    setMode('closed');
  }

  const unsettled = outgoing.receipts.filter(item => !item.stopped && (item.status === 'unknown' || item.status === 'queued')).length;
  return <section className="companion-outgoing" aria-label="对外消息" aria-busy={pending}>
    {preview ? <div className="companion-outgoing-card" id={region}>
      <header>
        <h3><Icon name={preview.draft.kind === 'mail' ? 'compose' : 'chat'} size={18} />
          {preview.draft.kind === 'mail' ? '确认发送邮件' : '确认发送飞书消息'}</h3>
        <span className="companion-outgoing-chip">{expired ? '预览已过期' : '尚未发送'}</span>
      </header>
      <dl className="companion-outgoing-fields">
        <dt>发件人</dt><dd>{preview.senderLabel} · {preview.sender}</dd>
        <dt>{preview.draft.kind === 'mail' ? '收件人' : '收件会话'}</dt><dd>{preview.draft.to}</dd>
        {preview.draft.kind === 'mail' && <><dt>主题</dt><dd>{preview.draft.subject}</dd></>}
      </dl>
      <div className="companion-outgoing-body" role="region" aria-label="完整正文" tabIndex={0}>{preview.draft.body}</div>
      <footer>
        <span>无附件 · 仅授权这一次</span>
        <div className="companion-outgoing-actions">
          <button className="companion-button is-plain" type="button" disabled={pending}
            onClick={() => execute({ op: 'outgoingCancel', id: preview.id }, close)}>取消</button>
          <button className="companion-button" type="button" disabled={pending} onClick={() => {
            const draft = preview.draft;
            execute({ op: 'outgoingCancel', id: preview.id }, () => {
              setForm({ ...blank, ...draft, ...(draft.kind === 'mail' && { from: preview.sender }) });
              setMode('compose');
            });
          }}>修改</button>
          <button className="companion-button is-primary" type="button" disabled={pending || expired} onClick={() =>
            execute({ op: 'outgoingConfirm', id: preview.id }, () => { setForm(blank); setMode('receipts'); })}>
            {pending ? '处理中…' : '确认发送'}
          </button>
        </div>
      </footer>
    </div> : mode === 'compose' ? <form className="companion-outgoing-card" id={region} onSubmit={submit}>
      <header><h3><Icon name="compose" size={18} />拟消息</h3></header>
      {kind ? <>
        <div className="companion-outgoing-form">
          <label>发送渠道
            <select value={kind} disabled={pending} onChange={event =>
              setForm({ ...form, kind: event.target.value as CompanionOutgoingKind, to: '' })}>
              {available.map(option => <option key={option} value={option}>{channel[option]}</option>)}
            </select>
          </label>
          {kind === 'mail' ? <>
            <label>发件地址（有多个地址时填写）<input type="email" maxLength={254} value={form.from} disabled={pending}
              onChange={event => setForm({ ...form, from: event.target.value })} /></label>
            <label>收件人邮箱<input type="email" required maxLength={254} value={form.to} disabled={pending}
              onChange={event => setForm({ ...form, to: event.target.value })} /></label>
            <label>主题<input maxLength={companionOutgoingSubjectLimit} required value={form.subject} disabled={pending}
              onChange={event => setForm({ ...form, subject: event.target.value })} /></label>
          </> : <label>收件会话
            <select required value={larkTo} disabled={pending} onChange={event => setForm({ ...form, to: event.target.value })}>
              <option value="" disabled>请选择已授权的会话</option>
              {outgoing.larkChats.map(chat => <option value={chat} key={chat}>{chat}</option>)}
            </select>
          </label>}
          <label className="companion-outgoing-text">正文<textarea rows={4} value={form.body} required
            maxLength={companionOutgoingBodyLimit} disabled={pending} onChange={event => setForm({ ...form, body: event.target.value })} /></label>
        </div>
      </> : <p className="companion-outgoing-note">请先在「应用与服务」中确认 Apple Mail 账户或飞书会话。</p>}
      <footer>
        <button className="companion-button is-plain" type="button" disabled={pending} onClick={close}>关闭</button>
        {kind && <button className="companion-button is-primary" type="submit" disabled={pending}>
          {pending ? '核对发件账户…' : '预览完整消息'}
        </button>}
      </footer>
    </form> : <>
      <div className="companion-outgoing-actions">
        <button className="companion-button is-plain" type="button" onClick={() => { setError(''); setMode('compose'); }}>
          <Icon name="compose" size={15} />拟消息
        </button>
        {!!outgoing.receipts.length && <button className="companion-button is-plain" type="button" aria-controls={region}
          aria-expanded={mode === 'receipts'} disabled={pending} onClick={() => { setError(''); setMode(mode === 'receipts' ? 'closed' : 'receipts'); }}>
          {unsettled ? `外发回执 · ${unsettled} 条待核实` : '外发回执'}
        </button>}
      </div>
      {mode === 'receipts' && <div className="companion-outgoing-ledger" id={region} aria-live="polite">
        {outgoing.receipts.map(item => <Receipt key={item.id} item={item} busy={pending} run={execute} />)}
      </div>}
    </>}
    {error && <p className="companion-outgoing-error" role="alert">{error}</p>}
  </section>;
}
