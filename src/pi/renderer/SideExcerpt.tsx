import { useEffect, useRef, useState } from 'react';
import { Icon } from '../../renderer/Icons';
import { resolveQuote } from '../message-quote';
import type { Message } from '../shared';

type Excerpt = { id: string; text: string };

// A side answer belongs to a different transcript. Never manufacture a replyTo
// in the main conversation or attach the entire fork as a session reference.
export function sideDraft(messages: Message[], title: string, choice: Excerpt) {
  const message = messages.find(m => m.id === choice.id);
  if (!message || message.role !== 'assistant' || message.error || message.running ||
      message.priorWorkspace || !choice.text.trim()) return;
  try {
    const quote = resolveQuote({ ...choice, role:'assistant' }, [message]);
    const when = new Date(message.at).toLocaleString('zh-CN', { hour12: false });
    return '来自侧边对话「' + title.replace(/[\r\n]/g, ' ') + '」 · ' + when + '\n' + quote.text;
  } catch {
    return;
  }
}

export function SideExcerpt({ messages, title, onExcerpt }: {
  messages: Message[];
  title: string;
  onExcerpt: (draft: string) => boolean;
}) {
  const actions = useRef<HTMLDivElement>(null);
  const [choice, pick] = useState<Excerpt>();
  const [error, warn] = useState('');
  useEffect(() => {
    const side = actions.current?.closest('.pi-side-chat');
    if (!side) return;
    const clear = () => { CSS.highlights.delete('desk-excerpt'); pick(undefined); warn(''); };
    const read = (event: Event) => {
      if (!(event.target instanceof Element) || actions.current?.contains(event.target) ||
          event.target.closest('button,a,input,textarea,select,[contenteditable=true]')) return;
      const body = event.target.closest('.pi-message-assistant[data-message-id] .pi-message-body');
      const message = body?.closest<HTMLElement>('[data-message-id]');
      if (!body || !message?.dataset.messageId || !side.contains(message)) return;
      const selection = window.getSelection();
      let range: Range;
      if (selection?.rangeCount && !selection.isCollapsed) {
        range = selection.getRangeAt(0).cloneRange();
        if (!body.contains(range.commonAncestorContainer)) { clear(); return; }
      } else {
        const paragraph = event.target.closest('p,li,pre,blockquote,h1,h2,h3,h4');
        if (!paragraph || event.type !== 'mouseup') return;
        range = document.createRange();
        range.selectNodeContents(paragraph);
      }
      const text = range.toString().trim();
      clear();
      if (!text) return;
      CSS.highlights.set('desk-excerpt', new Highlight(range));
      pick({id:message.dataset.messageId, text});
    };
    side.addEventListener('mouseup', read);
    side.addEventListener('keyup', read);
    return () => {
      side.removeEventListener('mouseup', read);
      side.removeEventListener('keyup', read);
      CSS.highlights.delete('desk-excerpt');
    };
  }, []);
  const draft = choice && sideDraft(messages, title, choice);
  return <div className="desk-excerpt" ref={actions}>
    <small role="status">{error || (choice ? draft ? '已选 ' + Array.from(choice.text).length + ' 字 · 附来源'
      : '请选择同一条完整回答中的一段文字' : '选中回答中的一段，附来源带回主线')}</small>
    <button disabled={!draft} onClick={() => {
      if (!draft) return;
      if (!onExcerpt(draft)) { warn('草稿过长或会话已变化，请核对后重试。'); return; }
      CSS.highlights.delete('desk-excerpt');
      window.getSelection()?.removeAllRanges();
      pick(undefined);
      warn('');
    }}><Icon name="reply" size={16} />填入主对话草稿</button>
  </div>;
}
