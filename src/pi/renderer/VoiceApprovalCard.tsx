import { useId, useRef, useState } from 'react';
import type { VoiceActionRequest, VoiceControlsResult, VoiceSignal } from '../personal-voice-contract';
import './voice-prompt.css';

export type CallApproval = NonNullable<Extract<VoiceSignal, {type:'approval'}>['approval']>;
type ApprovalDecision = Extract<VoiceActionRequest, {op:'approval'}>['decision'];

// A rejected IPC reply belongs to the card that submitted it. A later call,
// a revised scope and a completed decision all have their own presentation.
export function useCallApproval() {
  const [view, setView] = useState<{approval?:CallApproval; error?:string}>({});
  function setApproval(approval?:CallApproval) { setView({approval}); }
  function approvalError(error?:string) {
    setView(current => current.approval && current.approval === view.approval
      ? {...current, error} : current);
  }
  return {...view, setApproval, approvalError};
}

export function VoiceApprovalCard({ approval, decide }: {
  approval: CallApproval;
  decide: (approvalId:string, decision:ApprovalDecision) => Promise<VoiceControlsResult | void>;
}) {
  const title = useId();
  const scope = useId();
  const sending = useRef(false);
  const [pending, setPending] = useState(false);
  async function respond(decision: ApprovalDecision) {
    if (sending.current) return;
    sending.current = true;
    setPending(true);
    try {
      if (!(await decide(approval.id, decision))?.approvalBusy) return;
    } catch { /* The owning view reports errors while this card is current. */ }
    sending.current = false;
    setPending(false);
  }
  return <section className="voice-approval" aria-labelledby={title} aria-describedby={scope}>
    <div role="status">
      <strong id={title}><bdi>{approval.label}</bdi></strong>
      <div id={scope} className="voice-approval-scope">
        <bdi>{approval.target}</bdi>
        {approval.detail && <bdi>{approval.detail}</bdi>}
      </div>
      {approval.targets && approval.targets.length > 1 &&
        <details className="voice-approval-targets">
          <summary>查看明细</summary>
          <ul>{approval.targets.map((target,i)=><li key={i}><bdi>{target}</bdi></li>)}</ul>
        </details>}
    </div>
    <div className="voice-approval-actions">
      <button type="button" disabled={pending} onClick={()=>void respond('deny')}>取消</button>
      <button type="button" className="voice-approval-accept" disabled={pending}
        onClick={()=>void respond('allow')}>{approval.confirmLabel || '允许'}</button>
    </div>
  </section>;
}
