import { memo, useMemo, type ReactNode } from 'react';
import { MarkdownReport } from './MarkdownReport';
import { codeLocation, lineTarget, markdownProjectPath, type CodeLocation } from './markdown-location';
export { markdownProjectPath } from './markdown-location';
import { explicitBrowserUrl } from '../browser-url';
import { MarkdownTable } from './MarkdownTable';
import { MarkdownCodeBlock } from './MarkdownCodeBlock';
import { splitMarkdownFences } from './markdown-code';
import { parseMarkdownBlocks, type MarkdownBlock, type MarkdownList } from './markdown-blocks';

type MarkdownLinks = {
  onOpenUrl?(url: string): void;
  onOpenFile?(path: string): void;
  onOpenLine?(path: string, line: number): void;
  locateSnippet?(source: string): CodeLocation | undefined;
  renderText?(part: string): ReactNode;
};

function Inline({ text, onOpenUrl, onOpenFile, onOpenLine, renderText }: { text: string } & MarkdownLinks) {
  return (
    <>
      {text
        .split(/(`[^`\n]+`|\*\*[^*\n]+\*\*|!?\[[^\]\n]*\]\((?:[^()\s]|\([^()\s]*\))+\))/g)
        .map((part, index) => {
          if (part.startsWith('`') && part.endsWith('`')) return <code key={index}>{part.slice(1, -1)}</code>;
          if (part.startsWith('**') && part.endsWith('**'))
            return (
              <strong key={index}>
                <Inline
                  text={part.slice(2, -2)}
                  onOpenFile={onOpenFile}
                  onOpenLine={onOpenLine}
                  onOpenUrl={onOpenUrl}
                  renderText={renderText}
                />
              </strong>
            );
          const match = /^(!?)\[([^\]]*)\]\((.+)\)$/.exec(part);
          if (match) {
            const [, image, label, href] = match;
            const url = explicitBrowserUrl(href);
            if (image) return <span key={index}>{label || href}（图片不可用）</span>;
            if (url && onOpenUrl)
              return (
                <a
                  key={index}
                  href={url}
                  onClick={(event) => {
                    event.preventDefault();
                    onOpenUrl(url);
                  }}
                >
                  {label || href}
                </a>
              );
            const target = !url && onOpenLine ? lineTarget(href) : undefined;
            const path = target?.path ?? (!url && onOpenFile ? markdownProjectPath(href) : undefined);
            if (path && onOpenFile)
              return (
                <a
                  key={index}
                  href="#"
                  title={href}
                  onClick={(event) => {
                    event.preventDefault();
                    if (target && onOpenLine) onOpenLine(path, target.first);
                    else onOpenFile(path);
                  }}
                >
                  {label || href}
                </a>
              );
            return <span key={index}>{label || href}</span>;
          }
          return renderText?.(part) ?? part;
        })}
    </>
  );
}

function renderList(list: MarkdownList, links: MarkdownLinks, key: number): ReactNode {
  const items = list.items.map((item, index) => (
    <li key={index}>
      <Inline {...links} text={item.text} />
      {item.children.map((child, childIndex) => renderList(child, links, childIndex))}
    </li>
  ));
  return list.ordered ? (
    <ol key={key} start={list.start !== undefined && list.start !== 1 ? list.start : undefined}>
      {items}
    </ol>
  ) : (
    <ul key={key}>{items}</ul>
  );
}

function renderBlocks(blocks: MarkdownBlock[], links: MarkdownLinks): ReactNode[] {
  return blocks.map((block, index) => {
    if (block.kind === 'heading') {
      const Heading = (['h1', 'h2', 'h3', 'h4', 'h5', 'h6'] as const)[block.level - 1];
      return (
        <div key={index}>
          <Heading>
            <Inline {...links} text={block.text} />
          </Heading>
        </div>
      );
    }
    if (block.kind === 'quote')
      return (
        <blockquote key={index}>
          <div className="markdown">{renderBlocks(block.blocks, links)}</div>
        </blockquote>
      );
    if (block.kind === 'table')
      return (
        <MarkdownTable table={block} key={index}><div className="table-scroll">
          <table>
            <thead>
              <tr>
                {block.header.map((cell, j) => (
                  <th key={j} style={block.alignment[j] ? { textAlign: block.alignment[j] } : undefined}>
                    <Inline {...links} text={cell} />
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {block.rows.map((row, j) => (
                <tr key={j}>
                  {row.map((cell, k) => (
                    <td key={k} style={block.alignment[k] ? { textAlign: block.alignment[k] } : undefined}>
                      <Inline {...links} text={cell} />
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div></MarkdownTable>
      );
    if (block.kind === 'list') return <div key={index}>{renderList(block, links, index)}</div>;
    return (
      <p key={index}>
        <Inline {...links} text={block.text} />
      </p>
    );
  });
}

export const Markdown = memo(function Markdown({
  text, chapterNavigation = false, ...links
}: { text: string; chapterNavigation?: boolean } & MarkdownLinks) {
  const parts = useMemo(() => splitMarkdownFences(text, true).map(block => block.kind === 'code'
    ? block : { ...block, blocks: parseMarkdownBlocks(block.text) }), [text]);
  const headings = chapterNavigation ? parts.flatMap(part => part.kind === 'markdown'
    ? part.blocks.filter(block => block.kind === 'heading') : []) : [];
  const content = parts.map((block, index) => {
    if (block.kind === 'code') {
      const previous = parts[index - 1];
      const location = chapterNavigation && block.closed
        ? codeLocation(block.info, previous?.kind === 'markdown' ? previous.text : '') ??
          (!block.info ? links.locateSnippet?.(block.source) : undefined)
        : undefined;
      return (
        <MarkdownCodeBlock
          key={index}
          source={block.source}
          language={block.language}
          closed={block.closed}
          numbered={chapterNavigation}
          location={location}
          onOpenLine={links.onOpenLine}
        />
      );
    }
    return <div key={index}>{renderBlocks(block.blocks, links)}</div>;
  });
  if (headings.length >= 3 || (headings.length === 2 && text.length >= 800))
    return <MarkdownReport headings={headings}>{content}</MarkdownReport>;
  return <div className="markdown">{content}</div>;
});
