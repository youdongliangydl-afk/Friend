import { useEffect, useRef, useState } from 'react';
import type { WorkCall } from './useWorkCall';
import { adjustmentReview } from './voice-review';
import { Icon } from '../../renderer/Icons';
import { VoiceWave } from './WorkVoicePicker';

export function WorkAdjustment({model, name, disabled}: {model: WorkCall; name:string; disabled?:boolean}) {
  const {review,posting}=model;
  const [editing,setEditing]=useState(false);
  const edit=useRef<HTMLTextAreaElement>(null);
  const preview=useRef<HTMLButtonElement>(null);
  const {words,blocked}=adjustmentReview(review?.text ?? '');
  useEffect(()=>{
    (editing?edit.current:preview.current)?.focus({preventScroll:true});
  },[editing]);
  if (!review) return null;
  return <section className="wf-adjust" aria-label="核对这次调整">
    <header>
      <strong><VoiceWave/>核对这次调整</strong>
      <span title={name}>{name}</span>
      <small>{posting?'处理中':'未发送'}</small>
    </header>
    {editing ? <div className="wf-adjust-text">
      <textarea ref={edit} aria-label="核对语音调整" value={review.text}
        maxLength={5000} disabled={posting} rows={2}
        onChange={event=>model.edit(event.target.value)}
        onKeyDown={event=>{
          if(event.nativeEvent.isComposing||event.keyCode===229)return;
          if(event.key==='Escape'){event.preventDefault();event.stopPropagation();setEditing(false)}
        }}/>
      <button type="button" disabled={posting} onClick={()=>setEditing(false)}>完成编辑</button>
    </div> : <div className="wf-adjust-text">
      <div>{words.map(({text,emphasis},i)=>emphasis?<mark key={i}>{text}</mark>:text)}</div>
      <button ref={preview} type="button" disabled={posting} onClick={()=>setEditing(true)}>编辑</button>
    </div>}
    {blocked && <p role="alert">请先写清要调整的对象和范围，提问或敏感操作请分开处理。</p>}
    <footer>
      <small><Icon name="file" size={16}/>原草稿和附件单独保留，不随调整发出</small>
      <div>
        <button type="button" disabled={posting} onClick={()=>void model.resolve(false)}>放弃口述</button>
        <button type="button" className="wf-primary" disabled={posting||disabled||blocked||editing}
          onClick={()=>void model.resolve(true)}>发送调整</button>
      </div>
    </footer>
  </section>;
}
