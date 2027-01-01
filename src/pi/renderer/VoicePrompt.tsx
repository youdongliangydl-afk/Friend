import { useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import type { VoiceActionRequest, VoiceSignal } from '../personal-voice-contract';
import './voice-prompt.css';

export type CallApproval = NonNullable<Extract<VoiceSignal, {type:'approval'}>['approval']>;
type ApprovalDecision = Extract<VoiceActionRequest, {op:'approval'}>['decision'];

export function VoiceApprovalCard({ approval, decide }: {
  approval: CallApproval;
  decide: (approvalId:string, decision:ApprovalDecision) => Promise<void>;
}) {
  const title = useId();
  const scope = useId();
  const sending = useRef(false);
  const [pending, setPending] = useState(false);
  async function respond(decision: ApprovalDecision) {
    if (sending.current) return;
    sending.current = true;
    setPending(true);
    try { await decide(approval.id, decision); }
    catch { sending.current = false; setPending(false); }
  }
  return <section className="voice-approval" aria-labelledby={title} aria-describedby={scope}>
    <div role="status">
      <strong id={title}><bdi>{approval.label}</bdi></strong>
      <div id={scope} className="voice-approval-scope">
        <bdi>{approval.target}</bdi>
        {approval.detail && <bdi>{approval.detail}</bdi>}
      </div>
    </div>
    <div className="voice-approval-actions">
      <button type="button" disabled={pending} onClick={()=>void respond('deny')}>取消</button>
      <button type="button" className="voice-approval-accept" disabled={pending}
        onClick={()=>void respond('allow')}>{approval.confirmLabel || '允许'}</button>
    </div>
  </section>;
}

/** A prompt is not permission to record. Enter initially activates cancellation.
 * Bind Escape to the pending prompt even after focus moves into the draft. */
export function VoicePrompt({ children, className, cancel, label, disabled, start, startLabel, cancelLabel = '取消' }: {
  children: ReactNode; className:string; cancel:()=>void; label:string; disabled?:boolean;
  start:()=>void; startLabel:string; cancelLabel?:string;
}) {
  const button = useRef<HTMLButtonElement>(null);
  const latest = useRef(cancel);
  latest.current = cancel;
  useLayoutEffect(() => {
    button.current?.focus({preventScroll:true});
    function escape(event: KeyboardEvent) {
      if (event.key !== 'Escape' || event.isComposing || event.keyCode === 229 || event.defaultPrevented) return;
      event.preventDefault();
      event.stopPropagation();
      latest.current();
    }
    window.addEventListener('keydown', escape, true);
    return () => window.removeEventListener('keydown', escape, true);
  }, []);
  return <section className={className} role="group" aria-label={label}>
    {children}
    <div className="voice-prompt-actions">
      <button type="button" ref={button} onClick={cancel}>{cancelLabel}</button>
      <button type="button" className={className==='pv-notice'?'pv-primary':'wf-primary'}
        disabled={disabled} onClick={e=>{ if(e.detail<2)start(); }}>{startLabel}</button>
    </div>
  </section>;
}

export function returnToDraft(input: HTMLTextAreaElement | null) {
  requestAnimationFrame(() => {
    if (input?.isConnected && document.hasFocus()) input.focus({preventScroll:true});
  });
}
