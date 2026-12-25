import { useState } from 'react';
import { Icon } from '../../renderer/Icons';
import type { MessageQuote } from '../shared';
import './message-quote.css';

export function MessageQuoteCard({ quote, onRemove }: { quote: MessageQuote; onRemove?: () => void }) {
  const [missing, setMissing] = useState(false);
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
    setMissing(!target);
    if (!target) return;
    let ancestor = target.closest('details');
    while (ancestor) {
      ancestor.open = true;
      ancestor = ancestor.parentElement?.closest('details') ?? null;
    }
    target.scrollIntoView({
      block: 'center',
      behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth',
    });
    target.classList.add('pi-message-highlight');
    setTimeout(() => target.classList.remove('pi-message-highlight'), 1650);
  }
  return (
    <div className={onRemove ? 'pi-quote-preview' : 'pi-quote-sent'}>
      <div className="pi-quote-line">
        <button
          type="button"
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
      {missing && (
        <details className="pi-quote-missing">
          <summary>原消息已不可定位，查看引用内容</summary>
          {quote.text}
        </details>
      )}
    </div>
  );
}
