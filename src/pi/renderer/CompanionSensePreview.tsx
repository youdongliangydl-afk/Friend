import { useEffect, useRef, useState } from 'react';
import type { CompanionCommand, CompanionView, SensePreview, SensePreviewCommand } from '../companion-contract';

type Props = {
  disabled: boolean;
  send: (command: CompanionCommand) => Promise<CompanionView | undefined>;
};

export function CompanionSensePreview({disabled, send}: Props) {
  const [preview, setPreview] = useState<SensePreview>();
  const [id, setId] = useState('');
  const [expired, setExpired] = useState(false);
  const current = useRef({mounted:true, token:'', send});
  current.current.send = send;
  useEffect(() => {
    const state = current.current;
    state.mounted = true;
    const hide = () => {
      if (!document.hidden || !state.token) return;
      const token = state.token;
      state.token = '';
      setPreview(undefined);
      void state.send({op:'sensePreview', action:'discard', token});
    };
    document.addEventListener('visibilitychange', hide);
    return () => {
      document.removeEventListener('visibilitychange', hide);
      state.mounted = false;
      if (state.token) void state.send({op:'sensePreview', action:'discard', token:state.token});
    };
  }, []);
  useEffect(() => {
    if (!preview) return;
    const timer = setTimeout(() => {
      current.current.token = '';
      setPreview(undefined);
      setExpired(true);
    }, Math.max(0, preview.expires-Date.now()));
    return () => clearTimeout(timer);
  }, [preview]);

  async function act(command: SensePreviewCommand) {
    const result = await send(command);
    const next = result?.sensePreview;
    if (!current.current.mounted || document.hidden) {
      if (next) void current.current.send({op:'sensePreview',action:'discard',token:next.token});
      return;
    }
    if (!result && command.action !== 'discard') return;
    setExpired(false);
    setPreview(next);
    current.current.token = next?.token ?? '';
    setId(next?.windows[0]?.id ?? '');
  }

  if (!preview) return <div className="cmp-form-actions">
    {expired && <small role="status">预览已过期</small>}
    <button type="button" className="cmp-button" disabled={disabled}
      onClick={() => void act({op:'sensePreview',action:'list'})}>选择已授权窗口</button>
  </div>;
  const {token, windows, image, text} = preview;
  const selected = windows.find(w => w.id === id);
  return <div className="cmp-source-form">
    {image || text ? (
      <>
        <strong>{selected?.label}</strong>
        {image ? <img alt="本次窗口画面" src={image} style={{maxWidth:'100%',maxHeight:300,objectFit:'contain'}} />
          : <p style={{maxHeight:220,overflow:'auto',whiteSpace:'pre-wrap',userSelect:'text'}}>{text}</p>}
      </>
    ) : windows.length ? (
      <select aria-label="要预览的窗口" value={id} disabled={disabled} onChange={e=>setId(e.target.value)}>
        {windows.map(w => <option key={w.id} value={w.id}>{w.label}</option>)}
      </select>
    ) : <small role="status">暂无授权窗口</small>}
    <div className="cmp-form-actions">
      <button type="button" className="cmp-button" disabled={disabled}
        onClick={() => void act({op:'sensePreview',action:'discard',token})}>关闭预览</button>
      {image || text ? (
        <button type="button" className="cmp-button cmp-primary" disabled={disabled}
          onClick={() => void act({op:'sensePreview',action:'save',token})}>另存到本机</button>
      ) : (
        <>
          {selected?.content && <button type="button" className="cmp-button" disabled={disabled}
            onClick={() => void act({op:'sensePreview',action:'read',token,id,format:'text'})}>预览文字</button>}
          {selected?.vision && <button type="button" className="cmp-button" disabled={disabled}
            onClick={() => void act({op:'sensePreview',action:'read',token,id,format:'image'})}>预览画面</button>}
          {selected && !selected.content && !selected.vision && <small>仅窗口标题</small>}
        </>
      )}
    </div>
  </div>;
}
