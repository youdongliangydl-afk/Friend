// Keep the reading anchor independent of mutating layout and out of persistent draft storage.
type Reply = { id: string; at: number };
export type ConversationReading = {
  sessionId: string;
  latest: boolean;
  top: number;
  height: number;
  viewport: number;
  anchor?: { id: string; offset: number; chapter?: { index: number; offset: number } };
  seen?: Reply;
};

export type ReadingChange = 'restore' | 'layout' | 'scroll' | 'navigate' | 'latest';

function headings(node: HTMLElement) {
  return Array.from(node.querySelectorAll?.<HTMLElement>('.pi-report-chapters > div > div > :is(h1,h2,h3,h4,h5,h6)') ?? []);
}

function captureAnchor(outer: HTMLElement) {
  const top = outer.getBoundingClientRect().top;
  for (const node of outer.querySelectorAll<HTMLElement>('[data-message-id]')) {
    const rect = node.getBoundingClientRect();
    if (rect.top < top + outer.clientHeight && rect.bottom > top && rect.height && node.dataset.messageId) {
      const chapters = headings(node);
      const index = chapters.findLastIndex(h => h.getBoundingClientRect().top <= top + 36);
      const chapter = index >= 0 ? { index, offset: chapters[index].getBoundingClientRect().top - top } : undefined;
      return { id: node.dataset.messageId, offset: rect.top - top, ...(chapter && { chapter }) };
    }
  }
}

function restoreAnchor(outer: HTMLElement, saved: ConversationReading) {
  const anchor = saved.anchor;
  const node = anchor && outer.querySelector<HTMLElement>('[data-message-id="' + CSS.escape(anchor.id) + '"]');
  // An unloaded row can reappear on the next render. Keep its identity even if the
  // browser temporarily clamps scrollTop against a shorter list.
  if (node && node.getClientRects().length) {
    const chapter = anchor.chapter && headings(node)[anchor.chapter.index];
    const target = chapter ?? node;
    const offset = chapter && anchor.chapter ? anchor.chapter.offset : anchor.offset;
    return outer.scrollTop + target.getBoundingClientRect().top - outer.getBoundingClientRect().top - offset;
  }
  return saved.top;
}

/**
 * ResizeObserver runs after pending scroll events. The browser can clamp scrollTop
 * while the editor shrinks, then deliver that scroll after a queue row has opened.
 * A changed distance to the bottom alone therefore says nothing about intent.
 */
export function reconcileReading(
  outer: HTMLElement, sessionId: string, saved: ConversationReading | undefined,
  change: ReadingChange, lastReply?: Reply, gesture = false, latestCap?: number,
): ConversationReading | undefined {
  const { scrollHeight: height, clientHeight: viewport, scrollTop: top } = outer;
  if (saved?.sessionId !== sessionId) saved = undefined;
  if (!viewport) return saved;

  const resized = saved && (saved.height !== height || saved.viewport !== viewport);
  const moved = saved && Math.abs(top - saved.top) > 0.5;
  // A deliberate scroll may already have moved the viewport before React commits.
  // An unchanged viewport also covers scrolling by scrollbar, find and accessibility.
  const reading = change === 'navigate' || (change !== 'latest' && change !== 'restore' &&
    moved && (!resized || gesture));
  const latest = reading ? height - viewport - top < 2
    : change === 'latest' || !saved || saved.latest;
  const end = Math.min(height - viewport, latestCap ?? Infinity);
  const target = latest ? end : !reading && saved ? restoreAnchor(outer, saved) : top;
  if (Math.abs(top - target) > 0.5) outer.scrollTop = target;

  return {
    sessionId, latest, height, viewport, top: outer.scrollTop,
    anchor: latest ? undefined : reading ? captureAnchor(outer) : saved?.anchor,
    // Never retain a Message (which also carries the body and attachments).
    seen: latest || !saved
      ? lastReply && { id: lastReply.id, at: lastReply.at }
      : saved?.seen,
  };
}

export function unreadReplies(saved: ConversationReading, replies: readonly Reply[], streaming: boolean) {
  if (saved.latest) return 0;
  const seen = saved.seen;
  const index = seen ? replies.findLastIndex(reply => reply.id === seen.id) : -1;
  // A compacted or temporarily absent boundary must not mark all history as new.
  const count = seen && index < 0 ? replies.filter(reply => reply.at > seen.at).length
    : replies.length - index - 1;
  return count + Number(streaming);
}
