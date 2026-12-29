import { classHighlighter, highlightTree } from '@lezer/highlight';
import { StreamLanguage } from '@codemirror/language';
import { python } from '@codemirror/legacy-modes/mode/python';
import { shell } from '@codemirror/legacy-modes/mode/shell';
import { standardSQL } from '@codemirror/legacy-modes/mode/sql';
import { yaml } from '@codemirror/legacy-modes/mode/yaml';
import { codeLanguage } from './code-language';

export interface MarkdownFence {
  kind: 'code';
  source: string;
  language: string;
  info?: string;
  closed: boolean;
}

type MarkdownBlock = MarkdownFence | { kind: 'markdown'; text: string };

export function splitMarkdownFences(text: string, withInfo = false): MarkdownBlock[] {
  const blocks: MarkdownBlock[] = [];
  let proseStart = 0;
  let fence: { width: number; body: number; language: string; info?: string } | undefined;
  for (const line of text.matchAll(/([^\r\n]*)(?:\r\n|\r|\n|$)/g)) {
    const marker = /^[ \t]*(`{3,})([^`]*)$/.exec(line[1]);
    if (!marker) continue;
    const end = line.index + line[0].length;
    const width = marker[1].length;
    const info = marker[2].trim();
    if (fence) {
      if (info || width < fence.width) continue;
      blocks.push({ kind: 'code', source: text.slice(fence.body, line.index), language: fence.language, ...(fence.info && { info: fence.info }), closed: true });
      fence = undefined;
      proseStart = end;
    } else {
      if (line.index > proseStart) blocks.push({ kind: 'markdown', text: text.slice(proseStart, line.index) });
      const language = info.split(/\s+/, 1)[0];
      fence = { width, body: end, language, info: withInfo ? info.slice(language.length).trim() : undefined };
    }
  }
  if (fence) blocks.push({ kind: 'code', source: text.slice(fence.body), language: fence.language, closed: false });
  else if (proseStart < text.length) blocks.push({ kind: 'markdown', text: text.slice(proseStart) });
  return blocks;
}

const streamParsers = new Map([
  ['code.py', StreamLanguage.define(python).parser],
  ['code.sh', StreamLanguage.define(shell).parser],
  ['code.sql', StreamLanguage.define(standardSQL).parser],
  ['code.yaml', StreamLanguage.define(yaml).parser],
]);

const languages = {
  javascript: { label: 'JavaScript', filename: 'code.js' },
  jsx: { label: 'JSX', filename: 'code.jsx' },
  typescript: { label: 'TypeScript', filename: 'code.ts' },
  tsx: { label: 'TSX', filename: 'code.tsx' },
  json: { label: 'JSON', filename: 'code.json' },
  css: { label: 'CSS', filename: 'code.css' },
  html: { label: 'HTML', filename: 'code.html' },
  markdown: { label: 'Markdown', filename: 'code.md' },
  shell: { label: 'Shell', filename: 'code.sh' },
  bash: { label: 'Bash', filename: 'code.sh' },
  python: { label: 'Python', filename: 'code.py' },
  sql: { label: 'SQL', filename: 'code.sql' },
  yaml: { label: 'YAML', filename: 'code.yaml' },
  text: { label: '纯文本' },
};

const aliases = new Map<string, keyof typeof languages>([
  ['js', 'javascript'], ['mjs', 'javascript'], ['cjs', 'javascript'],
  ['ts', 'typescript'], ['mts', 'typescript'], ['cts', 'typescript'],
  ['htm', 'html'], ['md', 'markdown'],
  ['sh', 'shell'], ['zsh', 'shell'], ['py', 'python'], ['yml', 'yaml'],
  ['txt', 'text'], ['plain', 'text'], ['plaintext', 'text'],
]);

export function markdownCodeLanguage(info: string): { label: string; filename?: string } {
  const hint = info.toLowerCase().replace(/^language-/, '');
  const key = (Object.hasOwn(languages, hint) ? hint as keyof typeof languages : aliases.get(hint)) ?? (hint ? undefined : 'text');
  return key ? languages[key] : { label: info.slice(0, 32) };
}

export interface MarkdownCodeToken { text: string; className?: string }

export function highlightMarkdownCode(source: string, filename: string | undefined, closed: boolean): MarkdownCodeToken[] {
  if (!filename || !closed || source.length > 256 * 1024) return [{ text: source }];
  const parser = streamParsers.get(filename) ?? codeLanguage(filename)?.language.parser;
  if (!parser) return [{ text: source }];
  const tokens: MarkdownCodeToken[] = [];
  let cursor = 0;
  highlightTree(parser.parse(source), classHighlighter, (from, to, className) => {
    if (from > cursor) tokens.push({ text: source.slice(cursor, from) });
    tokens.push({ text: source.slice(from, to), className });
    cursor = to;
  });
  if (cursor < source.length || tokens.length === 0) tokens.push({ text: source.slice(cursor) });
  return tokens;
}

// Split highlighted tokens, not the source, to keep multi-line strings and
// comments coloured. The original fence remains the sole clipboard payload.
export function codeTokenLines(tokens: MarkdownCodeToken[]) {
  const rows: MarkdownCodeToken[][] = [];
  let row: MarkdownCodeToken[] = [];
  for (const token of tokens) {
    for (const chunk of token.text.matchAll(/[^\r\n]*(?:\r\n|\r|\n)|[^\r\n]+$/g)) {
      row.push({ ...token, text: chunk[0] });
      if (/[\r\n]$/.test(chunk[0])) {
        rows.push(row);
        row = [];
        if (rows.length > 2000) return;
      }
    }
  }
  if (row.length) rows.push(row);
  return rows.length ? rows : undefined;
}
