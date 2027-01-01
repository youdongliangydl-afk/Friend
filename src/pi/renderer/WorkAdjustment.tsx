import { useEffect, useRef, useState } from 'react';
import type { WorkCall } from './useWorkCall';
import { adjustmentReview } from './voice-review';
import { VoiceWave } from './WorkVoicePicker';

export function WorkAdjustment({model, name, disabled}: {model: WorkCall; name:string; disabled?:boolean}) {
  const {review,posting}=model;
  const [editing,setEditing]=useState(false);
  const edit=useRef<HTMLTextAreaElement>(null);
  const preview=useRef<HTMLButtonElement>(null);
  const {words,blocked:invalid}=adjustmentReview(review?.text ?? '',review?.highlights);
  const blocked=invalid || !!review?.blocked;
  function toggle(next:boolean) {
    setEditing(next);
    void model.editing(next);
  }
  useEffect(()=>{
    if(!posting)(editing?edit.current:preview.current)?.focus({preventScroll:true});
  },[editing,posting]);
  if (!review) return null;
  return <section className="wf-adjust" aria-label="语音调整">
    <header>
      <strong><VoiceWave/>语音调整</strong>
      <span title={name}>{name}</span>
      {posting && <small role="status">处理中</small>}
    </header>
    {editing ? <div className="wf-adjust-text">
      <textarea ref={edit} aria-label="核对语音调整" value={review.text}
        maxLength={5000} disabled={posting} rows={2}
        onChange={event=>model.edit(event.target.value)}
        onKeyDown={event=>{
          if(event.nativeEvent.isComposing||event.keyCode===229)return;
          if(event.key==='Escape'){event.preventDefault();event.stopPropagation();toggle(false)}
        }}/>
      <button type="button" disabled={posting} onClick={()=>toggle(false)}>完成编辑</button>
    </div> : <div className="wf-adjust-text">
      <div>{words.map(({text,emphasis},i)=>emphasis?<mark key={i}>{text}</mark>:text)}</div>
      <button ref={preview} type="button" disabled={posting} onClick={()=>toggle(true)}>编辑</button>
    </div>}
    {blocked && <p role="alert">请明确调整范围，单独提交提问或敏感操作。</p>}
    <footer>
      <div>
        <button type="button" disabled={posting} onClick={()=>void model.resolve(false)}>放弃口述</button>
        <button type="button" className="wf-primary" disabled={posting||disabled||blocked||editing}
          onClick={()=>void model.resolve(true)}>发送调整</button>
      </div>
    </footer>
  </section>;
}
