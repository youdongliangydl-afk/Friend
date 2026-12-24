import { memo, type ReactNode } from 'react';
import { Markdown } from '../../renderer/ui';
import { explicitBrowserUrl } from '../../browser-url';
import './user-text.css';

const markup =
  /(?:^|\n)[ \t]*(?:#{1,6}|>|[*+-]|\d+\.)[ \t]+|\*\*[^*\n]+\*\*|`[^`\n]+`|\[[^\[\]\n]*\]\(|```|\n\|[- :|]+\|/;
export function canPreview(text: string) {
  return !!text && text.length <= 48000 && (markup.test(text) || /https?:\/\//i.test(text));
}
function linked(text: string, open?: (url: string) => void) {
  const parts: ReactNode[] = [];
  let cursor = 0;
  for (const m of text.matchAll(/https?:\/\/[^\s<>"'`\[\]，。；、！？”」】（）]+/gi)) {
    const raw = m[0].replace(/[.:;,!?]+$/, '').replace(/\)$/, (x) => (m[0].includes('(') ? x : ''));
    const url = explicitBrowserUrl(raw);
    if (!url) continue;
    if (cursor < m.index) parts.push(text.slice(cursor, m.index));
    parts.push(
      open ? (
        <a
          href={url}
          key={m.index}
          title={url}
          draggable={false}
          onClick={(event) => {
            event.preventDefault();
            open(url);
          }}
        >
          {raw}
        </a>
      ) : (
        <span key={m.index} className="pi-draft-link">
          {raw}
        </span>
      ),
    );
    cursor = m.index + raw.length;
  }
  if (!cursor) return text;
  parts.push(text.slice(cursor));
  return parts;
}
export const UserText = memo(function UserText({
  text,
  plain,
  onOpenUrl,
}: {
  text: string;
  plain?: boolean;
  onOpenUrl?: (url: string) => void;
}) {
  const rich = !plain && canPreview(text) && markup.test(text);
  return (
    <div className={'pi-user-text' + (rich ? ' is-formatted' : '')}>
      {rich ? (
        <Markdown text={text} onOpenUrl={onOpenUrl} renderText={(part) => linked(part, onOpenUrl)} />
      ) : (
        linked(text, onOpenUrl)
      )}
    </div>
  );
});
