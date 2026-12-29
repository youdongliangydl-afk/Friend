import { useId, useRef, type ReactNode } from 'react';

export function VoiceWave() {
  return (
    <svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor"
      strokeWidth="2" strokeLinecap="round" aria-hidden="true">
      <path d="M4 9v6M8 5v14M12 2v20M16 6v12M20 8v8"/>
    </svg>
  );
}

function VoiceMic() {
  return (
    <svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor"
      strokeWidth="1.7" strokeLinecap="round" aria-hidden="true">
      <rect x="8" y="2.5" width="8" height="13" rx="4" />
      <path d="M5 11.5a7 7 0 0 0 14 0M12 18.5v3"/>
    </svg>
  );
}

type Scope = 'conversation' | 'steer';

// Both choices request a confirmation. Neither choice starts capture.
export function WorkVoicePicker({busy, disabled, open, toggle, choose, dictate, dictating}: {
  dictate?: ReactNode; dictating?: boolean;
  busy:boolean; disabled:boolean; open:boolean; toggle:()=>void; choose:(scope:Scope)=>void;
}) {
  const id = useId();
  const menu = useRef<HTMLDivElement>(null);
  const hasMenu = busy || !!dictate;
  const expanded = hasMenu && open && !disabled;
  return (
    <div className="pi-picker-anchor pi-voice-anchor">
      <button
        type="button"
        className="pi-icon-button wf-voice-start"
        aria-label={hasMenu ? '语音输入或持续通话' : '语音通话'}
        title={busy ? '按住听写、持续通话或口述一次调整' : '语音输入或持续通话'}
        aria-expanded={hasMenu ? expanded : undefined}
        aria-controls={expanded ? id : undefined}
        disabled={disabled}
        onClick={()=>hasMenu ? toggle() : choose('conversation')}
        onKeyDown={event=>{
          if (!hasMenu || event.key!=='ArrowDown') return;
          event.preventDefault();
          if (!expanded) toggle();
          requestAnimationFrame(()=>menu.current?.querySelector('button')?.focus());
        }}
      >
        {busy ? <VoiceWave/> : <VoiceMic/>}
        <span>语音</span>
        {busy && <svg className="wf-voice-chevron" viewBox="0 0 12 12" width="12" height="12" aria-hidden="true">
          <path d="m2 4 4 4 4-4" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round"/>
        </svg>}
      </button>
      {expanded && (
        <div id={id} ref={menu} className="pi-popover pi-compose-popover right pi-voice-options" role="group" aria-label="语音方式"
          onKeyDown={event=>{
            if(event.key!=='ArrowUp' && event.key!=='ArrowDown') return;
            event.preventDefault();
            const choices=Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('button:enabled'));
            const i=choices.indexOf(event.target as HTMLButtonElement);
            choices[(i+(event.key==='ArrowUp'?-1:1)+choices.length)%choices.length]?.focus();
          }}>
          <div className="pi-picker-title">语音</div>
          {dictate && <>{dictate}<hr/></>}
          <button type="button" disabled={dictating} aria-label="持续通话" aria-description="随时提问，切换会话会挂断"
            onClick={()=>choose('conversation')}>
            <VoiceWave/>
            <span><strong>持续通话</strong><small>随时提问，切换会话会挂断</small></span>
          </button>
          {busy && <><hr/>
          <button type="button" disabled={dictating} aria-label="口述一次调整" aria-description="只录一句，确认后才会发送"
            onClick={()=>choose('steer')}>
            <VoiceMic/>
            <span><strong>口述一次调整</strong><small>只录一句，确认后才会发送</small></span>
          </button></>}
        </div>
      )}
    </div>
  );
}
