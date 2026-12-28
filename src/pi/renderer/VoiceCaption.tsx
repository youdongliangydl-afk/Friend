import { useLayoutEffect, useRef, useState } from 'react';
import { captionParts, captionPhrases } from './voice-caption';

export function VoiceCaption({ text, speaking, transcribing }: {
  text:string; speaking:boolean; transcribing:boolean;
}) {
  const area = useRef<HTMLDivElement>(null);
  const [overflow, setOverflow] = useState(false);
  const [following, follow] = useState(true);
  useLayoutEffect(() => {
    const node = area.current!;
    function fit() {
      const overflow = node.scrollHeight > node.clientHeight + 2;
      setOverflow(overflow);
      if (!overflow) follow(true);
      if (transcribing && following) node.scrollTop = node.scrollHeight;
    }
    fit();
    const observer = new ResizeObserver(fit);
    observer.observe(node);
    return () => observer.disconnect();
  }, [text,following,transcribing]);
  return <>
    <div className="pv-caption" ref={area} role="status"
      tabIndex={overflow ? 0 : undefined} onScroll={({currentTarget:n}) => {
        if (transcribing) follow(n.scrollTop + n.clientHeight >= n.scrollHeight - 3);
      }}>
      {speaking ? captionPhrases(text).map((phrase,index) =>
        <span key={index} className="pv-sentence">{captionParts(phrase).map((part,i) =>
          part.count ? <span key={i} className="pv-quantity">{part.text}</span> : part.text)}</span>) :
        transcribing ? text.split(/(?<=[。！？!?])/u).map((part,i)=>
          <span key={i} className="pv-phrase">{part}</span>) : text}
    </div>
    {overflow && transcribing && <div className="pv-follow">
      <button type="button" onClick={()=>{
        const n=area.current;
        if (n) { follow(false); n.scrollTop=Math.max(0,n.scrollTop-n.clientHeight*.8); n.focus({preventScroll:true}); }
      }}>↑ 查看前文</button>
      <button type="button" aria-pressed={following} onClick={()=>follow(true)}>跟随最新一句</button>
    </div>}
  </>;
}
