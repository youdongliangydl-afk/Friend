import { useState } from 'react';
import { Icon } from '../../renderer/Icons';
import type { MessageQuote } from '../shared';
import './message-quote.css';

export function MessageQuoteCard({ quote, onRemove }: { quote: MessageQuote; onRemove?: () => void }) {
  const [missing, setMissing] = useState<string>();
  const label = quote.widget ? [quote.text, quote.widget.selection].filter(Boolean).join(' · ') : quote.text;
  const summary = label.replace(/\s+/gu, ' ').trim();
  const title = (quote.role === 'user' ? '你' : 'Friend') + ' · ' + summary;
  function locate(trigger: HTMLElement) {
    const owner = trigger.closest('.pi-chat-area');
    const target = owner?.querySelector<HTMLElement>(
      ':scope > .pi-scroll-shell > .pi-chat-scroll [' +
        (quote.widget ? 'data-widget-id' : 'data-message-id') +
        '="' +
        CSS.escape(quote.id) +
        '"]',
    );
    setMissing(target ? undefined : quote.id);
    if (!target) return;
    let ancestor = target.closest('details');
    while (ancestor) {
      ancestor.open = true;
      ancestor = ancestor.parentElement?.closest('details') ?? null;
    }
    const viewport = target.closest<HTMLElement>('.pi-chat-scroll');
    if (!viewport || !target.getClientRects().length) {
      setMissing(quote.id);
      return;
    }
    // Move only this conversation. Capture the new reader anchor synchronously,
    // before a pending resize or stream update has a chance to follow the tail.
    const rect = target.getBoundingClientRect();
    viewport.scrollTop += rect.top - viewport.getBoundingClientRect().top -
      Math.max(14, (viewport.clientHeight - rect.height) / 2);
    viewport.dispatchEvent(new Event('pi-quote-located'));
    target.classList.add('pi-message-highlight');
    setTimeout(() => target.classList.remove('pi-message-highlight'), 1650);
  }
  return (
    <div className={onRemove ? 'pi-quote-preview' : 'pi-quote-sent'}>
      <div className="pi-quote-line">
        <button
          type="button"
          onMouseDown={(e) => e.preventDefault()}
          onClick={(e) => locate(e.currentTarget)}
          className="pi-quote-jump"
          aria-label={'定位到被引用的消息：' + summary.slice(0, 50)}
          title={title.slice(0, 1000)}
        >
          <Icon name="reply" size={14} />
          <span className="pi-quote-author">
            {quote.widget ? '编辑卡片' : quote.role === 'user' ? '你' : 'Friend'}
          </span>
          <span className="pi-quote-excerpt">{summary}</span>
          {quote.clipped && <small>已截取</small>}
        </button>
        {onRemove && (
          <button
            type="button"
            className="pi-quote-remove"
            title="移除引用"
            aria-label="移除引用"
            onClick={onRemove}
          >
            ×
          </button>
        )}
      </div>
      {missing === quote.id && (
        <details className="pi-quote-missing">
          <summary>原消息已不可定位，查看引用内容</summary>
          {quote.text}
        </details>
      )}
    </div>
  );
}
