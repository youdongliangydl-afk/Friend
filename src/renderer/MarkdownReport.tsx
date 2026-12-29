import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import type { MarkdownBlock } from './markdown-blocks';

type Heading = Extract<MarkdownBlock, { kind: 'heading' }>;

export function MarkdownReport({ headings, children }: { headings: Heading[]; children: ReactNode }) {
  const body = useRef<HTMLDivElement>(null);
  const [active, setActive] = useState(0);
  const [open, setOpen] = useState(true);

  // Resolve headings inside this reply only. Quotes, fences and identical chapter
  // names in this or another reply must never redirect a navigation.
  function chapters() {
    return body.current?.querySelectorAll<HTMLElement>(':scope > div > div > :is(h1,h2,h3,h4,h5,h6)');
  }
  useLayoutEffect(() => {
    const scroller = body.current?.closest('.pi-chat-scroll');
    const nodes = chapters();
    if (!scroller || !open || !nodes?.length) return;
    // A heading crossing the top of the reading pane updates the current chapter.
    const observer = new IntersectionObserver(() => {
      const top = scroller.getBoundingClientRect().top + 32;
      const current = Array.from(nodes).findLastIndex(node => node.getBoundingClientRect().top <= top);
      setActive(Math.max(0, current));
    }, { root: scroller, rootMargin: '-31px 0px 0px 0px' });
    nodes.forEach(node => observer.observe(node));
    return () => observer.disconnect();
  }, [open, headings.length]);

  function go(index: number) {
    const node = chapters()?.[index];
    if (!node) return;
    node.scrollIntoView({ block: 'start', behavior: 'instant' });
    node.dispatchEvent(new Event('pi-quote-located', { bubbles: true }));
    setActive(index);
  }
  const top = headings.reduce((level, heading) => Math.min(level, heading.level), 6);
  return (
    <div className="markdown pi-report-reading" data-outline={open}>
      <nav aria-label="本次答复目录">
        <button type="button" aria-label={open ? '收起目录' : '展开目录'} aria-expanded={open}
          onClick={() => setOpen(!open)}>{open ? '本次答复　−' : '章节目录　+'}</button>
        {open && headings.map(({ level, text }, index) => {
          const label = text.replace(/!?\[([^\]]+)\]\([^)]+\)/g, '$1').replace(/\*\*|`/g, '');
          return <button key={index} type="button" title={label} data-nested={level > top || undefined}
            aria-current={active === index ? 'location' : undefined}
            onClick={() => go(index)}>{label}</button>;
        })}
      </nav>
      <div ref={body} className="pi-report-chapters">{children}</div>
    </div>
  );
}
