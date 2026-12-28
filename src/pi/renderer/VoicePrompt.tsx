import { useLayoutEffect, useRef, type ReactNode } from 'react';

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
      <small>Esc 返回输入框</small>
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
