import { useState } from 'react';
import './FreefallTicket.css';
import type { OverlayOperation } from '../companion-window-contract';
import type { FreefallTicketPermission } from '../doro-mac-types';
import { permissionDeadline, usePermissionExpired } from './DesktopScope';

export function TicketReview({ operation, allow, cancel }: {
  operation: OverlayOperation;
  allow: (remember?: true) => Promise<void>;
  cancel: () => Promise<void>;
}) {
  const [remember, setRemember] = useState(false);
  const [busy, setBusy] = useState(false);
  const expired = usePermissionExpired(operation.expiresAt);
  const ticket = operation.ticket!;
  const eligible = operation.allowOnce && operation.app.trim() && ticket.label.trim() &&
    operation.action?.trim() && operation.scopeLabel?.trim() && operation.modelLabel?.trim() &&
    !operation.allowSensitive && !operation.uncertain && !expired && !!operation.expiresAt;
  const deadline = permissionDeadline(operation.expiresAt);
  const repeat = eligible && ticket.canRemember === true;
  const approve = async () => {
    if (!eligible || !document.hasFocus() || Date.now() >= operation.expiresAt!) return;
    await respond(() => allow(repeat && remember ? true : undefined));
  };
  async function respond(action: () => Promise<void>) {
    if (busy) return;
    setBusy(true);
    try { await action(); } finally { setBusy(false); }
  }
  return <section className="companion-operation-review companion-ticket" aria-label="核对票务详情">
    <header className="companion-ticket-heading">
      <strong><bdi>{ticket.label}</bdi></strong>
      <small><bdi>{operation.app}</bdi>{operation.title && operation.title !== ticket.label && <> · <bdi>{operation.title}</bdi></>}</small>
    </header>
    {operation.scopeLabel && operation.modelLabel ? <div className="companion-ticket-read-scope">
      <bdi>{operation.modelLabel === '本机模型' ? '本机只读' : operation.modelLabel}</bdi> · <bdi>{operation.scopeLabel}</bdi>
    </div> : <div className="companion-ticket-read-scope">{operation.scopeLabel || operation.modelLabel || operation.action}</div>}
    {deadline && <div className="companion-ticket-deadline">有效至 <time>{deadline}</time></div>}
    {!eligible && <small role="status">{expired ? '请求已到期' : '无法核对查看范围'}</small>}
    {repeat && <label className="companion-ticket-remember">
      <input type="checkbox" checked={remember} disabled={busy} onChange={event => setRemember(event.currentTarget.checked)}/>
      <span>本次通话可再看这张票</span>
    </label>}
    <div className="companion-operation-actions">
      <button type="button" disabled={busy} onClick={() => void respond(cancel)}>拒绝</button>
      {eligible && <button type="button" className="companion-overlay-primary" disabled={busy}
        onClick={() => void approve()}>{repeat && remember ? '允许本次通话' : '仅允许这一次'}</button>}
    </div>
  </section>;
}

const permissionStatus = {
  revoked: '后续查看已撤销',
  expired: '后续查看已到期',
  windowChanged: '窗口已变化，许可失效',
  ended: '通话已结束，许可失效',
};

export function TicketPermission({ grant, revoke }: { grant: FreefallTicketPermission; revoke: () => Promise<void> }) {
  const expired = usePermissionExpired(grant.expiresAt);
  const deadline = permissionDeadline(grant.expiresAt);
  const [dismissedStatus, setDismissedStatus] = useState<string>();
  const [busy, setBusy] = useState(false);
  const status = grant.status === 'active' && expired ? 'expired' : grant.status;
  if (dismissedStatus === status) return null;
  if (status !== 'active') return <section className="companion-ticket companion-ticket-row" aria-label="后续查看">
    <span role="status">{permissionStatus[status]}</span>
    <button type="button" onClick={() => setDismissedStatus(status)}>收起</button>
  </section>;
  async function stop() {
    if (busy) return;
    setBusy(true);
    try { await revoke(); } finally { setBusy(false); }
  }
  return <section className="companion-ticket companion-ticket-row" aria-label="后续查看">
    <div className="companion-ticket-copy">
      <strong>后续查看 · <bdi>{grant.label}</bdi></strong>
      <small><bdi>{grant.app}</bdi>{grant.title && <> · <bdi>{grant.title}</bdi></>} · 仅本次通话
        {deadline && <> · 至 <time>{deadline}</time></>}</small>
    </div>
    <button type="button" disabled={busy} onClick={() => void stop()}>撤销后续查看</button>
  </section>;
}

export function TicketResult({ operation, choose, dismiss }: {
  operation: OverlayOperation;
  choose: (choiceId: string) => Promise<void>;
  dismiss: () => Promise<void>;
}) {
  const [busy, setBusy] = useState(false);
  const ticket = operation.ticket!;
  const { stage, result, choices } = ticket;
  async function respond(action: () => Promise<void>) {
    if (busy) return;
    setBusy(true);
    try { await action(); } finally { setBusy(false); }
  }
  if (stage === 'complete') return result && <section className="companion-ticket companion-ticket-row" aria-label="查票结果">
    <div className="companion-ticket-copy" role="status">
      <strong><bdi>{ticket.label}</bdi></strong>
      <div><bdi>{result}</bdi></div>
    </div>
    <button type="button" disabled={busy} onClick={() => void respond(dismiss)}>收起</button>
  </section>;
  if (stage !== 'handedBack' && stage !== 'ambiguous') return null;
  const ambiguous = stage === 'ambiguous';
  const detail = result || operation.reason || (ambiguous ? undefined : '入口尚未核实');
  return <section className="companion-ticket companion-operation-notice" aria-label={ambiguous ? '选择场次' : '查票已停止'}>
    <div className="companion-ticket-copy" role="status">
      <strong>{ambiguous ? '要查哪一场？' : operation.phase === 'changed' ? '窗口已变化' : <>已交还给你 · <bdi>{operation.app}</bdi></>}</strong>
      {detail && <div>{detail}</div>}
    </div>
    <div className="companion-operation-actions">
      {ambiguous ? choices?.map(choice => <button key={choice.id} type="button" disabled={busy}
        onClick={() => void respond(() => choose(choice.id))}><bdi>{choice.label}</bdi></button>) :
        <button type="button" className="companion-overlay-primary" disabled={busy}
          onClick={() => void respond(() => choose('recheck'))}>重新核对窗口</button>}
      <button type="button" disabled={busy} onClick={() => void respond(dismiss)}>{ambiguous ? '都不查' : '我自己看'}</button>
    </div>
  </section>;
}
