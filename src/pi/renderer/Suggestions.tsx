import { useEffect, useLayoutEffect, useState, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import type { ReplySuggestions } from '../suggestions';
import type { DesktopPreferences } from '../preferences';
import './suggestions.css';

function SuggestionIcon() {
  return (
    <svg className="pi-suggestion-icon" width="16" height="16" viewBox="0 0 20 20" fill="none" aria-hidden="true"
      stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" strokeLinecap="round">
      <path d="M8 3c.9 5 1.8 6.3 7 7.5C9.8 11.6 8.9 13 8 18c-1-5-1.8-6.4-7-7.5C6.2 9.3 7 8 8 3Z" />
      <path d="M15.5 1v5M13 3.5h5" />
    </svg>
  );
}

interface Request {
  id: string;
  reply?: string;
  allowed: boolean;
  prefs: DesktopPreferences;
}
export function useSuggestions({ id, reply, allowed, prefs }: Request) {
  const [data, setData] = useState<{ key: string; result: ReplySuggestions }>();
  const [dismissed, setDismissed] = useState<string>();
  const [visible, setVisible] = useState(!document.hidden);
  const key = JSON.stringify([id, reply, prefs.nextSentence, prefs.nextStepCard]);
  useEffect(() => {
    setData(current => current?.key === key ? current : undefined);
  }, [key]);
  const ready =
    allowed && visible && !!reply && dismissed !== key && (prefs.nextSentence || prefs.nextStepCard);
  useEffect(() => {
    const visibility = () => setVisible(!document.hidden);
    document.addEventListener('visibilitychange', visibility);
    return () => document.removeEventListener('visibilitychange', visibility);
  }, []);
  useEffect(() => {
    if (!ready || !reply || data?.key === key) return;
    let ignore = false;
    // Allow a follow-up, queued action or navigation to supersede this reply.
    const timer = setTimeout(() => {
      void window.friendPi
        .suggestions(id, reply)
        .then((result) => {
          if (!ignore && result) setData({ key, result });
        })
        .catch(() => {
          /* A failed optional suggestion never blocks the composer. */
        });
    }, 350);
    return () => {
      ignore = true;
      clearTimeout(timer);
    };
  }, [key, id, reply, ready, data?.key]);
  function dismiss() {
    setDismissed(key);
    setData(undefined);
    if (reply) void window.friendPi.dismissSuggestions(id, reply).catch(() => {});
  }
  const result = ready && data?.key === key ? data.result : undefined;
  const card = prefs.nextStepCard ? result?.card : undefined;
  return {
    dismiss,
    card,
    sentence: !card && prefs.nextSentence ? result?.sentence : undefined,
  };
}
export function NextStep({
  input,
  card,
  choose,
  dismiss,
}: {
  input: RefObject<HTMLTextAreaElement | null>;
  card: NonNullable<ReplySuggestions['card']>;
  choose: (text: string) => void;
  dismiss: () => void;
}) {
  const [slot, setSlot] = useState<HTMLElement | null>(null);
  useLayoutEffect(() => {
    setSlot(
      input.current?.closest('.pi-chat-area')?.querySelector<HTMLElement>('.pi-next-step-slot') ?? null,
    );
  }, [input]);
  if (!slot) return null;
  return createPortal(
    <section className="pi-next-step" aria-label="下一步建议卡片" data-single={card.options.length === 1 || undefined}>
      <header>
        <SuggestionIcon />
        <span>下一步</span>
        <strong>{card.question}</strong>
        {card.options.length === 1 && (
          <button type="button" className="pi-next-fill" title={card.options[0]} onClick={() => choose(card.options[0])}>
            填入草稿
          </button>
        )}
        <button type="button" aria-label="关闭本轮建议" title="关闭本轮建议" onClick={dismiss}>
          ×
        </button>
      </header>
      {card.options.length === 1 ? <small>{card.options[0]}</small> : <div>
        {card.options.map((text) => (
          <button type="button" key={text} onClick={() => choose(text)} title="填入草稿">
            {text}
          </button>
        ))}
      </div>}
    </section>,
    slot,
  );
}

export function NextSentence({
  text,
  choose,
  dismiss,
}: {
  text: string;
  choose: (text: string) => void;
  dismiss: () => void;
}) {
  return (
    <div className="pi-next-sentence" title={text}>
      <button
        type="button"
        aria-label="填入下一句建议"
        title="也可按 Tab、→ 或 Enter 键填入"
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => choose(text)}
      >
        <SuggestionIcon /> <span>{text}</span> <kbd>Tab</kbd>
      </button>
      <button
        type="button"
        className="pi-suggestion-dismiss"
        aria-label="关闭建议"
        title="关闭本轮建议 · Esc"
        onClick={dismiss}
      >
        ×
      </button>
    </div>
  );
}
