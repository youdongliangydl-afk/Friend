import { marked } from 'marked';
import type { Message } from './shared';

function sourceLines(message: Message) {
  if (!message.sources?.length) return [];
  return [
    '',
    '来源：',
    ...message.sources.map((source) => `- [${source.title.replace(/[[\]]/g, '\\$&')}](${source.url})`),
  ];
}

function inlineName(name: string) {
  const safe = name.replace(/[\r\n]+/g, ' ') || '未命名附件';
  const longest = Math.max(0, ...(safe.match(/`+/g) ?? []).map((run) => run.length));
  const fence = '`'.repeat(longest + 1);
  const pad =
    safe.startsWith('`') || safe.endsWith('`') || safe.startsWith(' ') || safe.endsWith(' ') ? ' ' : '';
  return fence + pad + safe + pad + fence;
}

function attachmentBlock(message: Message): string[] {
  if (!message.materials?.length) return [];
  return [
    '附件：',
    ...message.materials.map(
      (material) => `- ${inlineName(material.name)}（${material.image ? '图片' : '文本'}）`,
    ),
  ];
}

/** Return the fence marker if a top-level fenced code block is still open. */
function unclosedFenceMarker(text: string): string | undefined {
  let open: { marker: string; length: number } | undefined;
  for (const line of text.split(/\r\n?|\n/)) {
    const match = /^ {0,3}(`{3,}|~{3,})([\s\S]*)$/.exec(line);
    if (!open) {
      if (!match) continue;
      if (match[1][0] === '`' && match[2].includes('`')) continue;
      open = { marker: match[1][0], length: match[1].length };
    } else if (
      match &&
      match[1][0] === open.marker &&
      match[1].length >= open.length &&
      /^[ \t]*$/.test(match[2])
    ) {
      open = undefined;
    }
  }
  return open ? open.marker.repeat(open.length) : undefined;
}

/** Close a fenced code block that would otherwise swallow later exported sections. */
export function closeUnclosedFence(text: string): string {
  const tokens = marked.lexer(text);
  let last: (typeof tokens)[number] | undefined;
  for (let i = tokens.length - 1; i >= 0; i--) {
    if (tokens[i].type !== 'space') {
      last = tokens[i];
      break;
    }
  }
  if (!last || last.type !== 'code') return text;
  const marker = unclosedFenceMarker(last.raw);
  if (!marker) return text;
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  return text + (text.endsWith('\n') || text.endsWith('\r') ? '' : eol) + marker;
}

function messageBlock(message: Message): string | undefined {
  const text = closeUnclosedFence(message.text.trim());
  if (message.role === 'tool' && message.tool === 'show_widget' && !message.error && message.widget) {
    return [message.widget.title, ...(message.widget.summary ? [message.widget.summary] : [])]
      .map(inlineName)
      .join('  \n');
  }
  if (message.role === 'user') {
    const attachments = attachmentBlock(message).join('\n');
    if (!text && !attachments) return undefined;
    return text && attachments ? `${text}\n\n${attachments}` : text || attachments;
  }
  if (message.role === 'assistant') {
    if (!text) return undefined;
    return text + sourceLines(message).join('\n');
  }
  return undefined;
}

/** A self-contained Markdown copy of the visible conversation text. */
export function buildSessionMarkdown(
  title: string,
  messages: readonly Message[],
  exportedAt = new Date(),
): string {
  const heading = title.trim() || '未命名会话';
  const sections: string[] = [];
  for (const message of messages) {
    const block = messageBlock(message);
    if (!block) continue;
    sections.push(`## ${message.role === 'user' ? '用户' : '助手'}\n\n${block}`);
  }
  const tools = messages.filter((message) => message.role === 'tool').length;
  const footer = tools ? [`> 工具调用 ${tools} 次，详细回执未包含在本导出中。`] : [];
  const stamp = exportedAt.toLocaleString('zh-CN', { hour12: false });
  return [
    `# ${heading}`,
    '',
    `> 导出自 Friend · ${stamp}`,
    '',
    sections.length ? sections.join('\n\n---\n\n') : '（没有可导出的对话文字）',
    ...(footer.length ? ['', footer.join('\n')] : []),
    '',
  ].join('\n');
}

export function sessionExportFilename(title: string): string {
  const safe = title
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/[\\/:*?"<>|]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 60)
    .replace(/[. ]+$/g, '');
  return (safe || 'Friend 会话') + '.md';
}
