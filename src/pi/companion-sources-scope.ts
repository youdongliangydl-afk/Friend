import { calendarNames } from './companion-calendar-scope';
import { isAbsolute, normalize, parse } from 'node:path';
import type { SourceKind } from './companion-contract';

const control = /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u;
const chatId = /^oc_[a-zA-Z0-9_-]{4,125}$/;
const larkHost = /(?:^|\.)(?:feishu\.cn|larkoffice\.com|larksuite\.com)$/;
const documentPath = /^\/docx\/([A-Za-z0-9]{5,128})\/?$/;
const larkScopeError = '请每行填写一个飞书会话 ID（oc_…）或文档链接（…/docx/…），最多 6 项。';
const mailScopeError = '请输入 Apple Mail 中准确的账户与邮箱名称，格式为「账户名称 / 邮箱名称」。';
const browserScopeError = '请填写在 Friend 内置浏览器中打开的完整 HTTP 或 HTTPS 页面地址。';

type LarkTarget =
  | { type: 'chat'; id: string }
  | { type: 'document'; id: string; url: string; block?: string };

function webUrl(value: string, error: string): URL {
  if (value.length > 2048 || /[\s\\]/u.test(value) || !/^https?:\/\//i.test(value)) throw Error(error);
  try {
    const url = new URL(value);
    if (!url.hostname || url.username || url.password) throw Error(error);
    return url;
  } catch {
    throw Error(error);
  }
}

export function larkTargets(scope: string): LarkTarget[] {
  const lines = scope.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  if (!lines.length || lines.length > 6) throw Error(larkScopeError);
  const seen = new Set<string>();
  const targets: LarkTarget[] = [];
  for (const line of lines) {
    if (control.test(line)) throw Error(larkScopeError);
    if (chatId.test(line)) {
      if (!seen.has(line)) targets.push({ type: 'chat', id: line });
      seen.add(line);
      continue;
    }
    const url = webUrl(line, larkScopeError);
    const path = documentPath.exec(url.pathname);
    if (url.protocol !== 'https:' || url.port || !larkHost.test(url.hostname) || !path)
      throw Error(larkScopeError);
    const anchor = url.hash.slice(1);
    if (anchor && !/^[A-Za-z0-9_-]{1,240}$/.test(anchor)) throw Error(larkScopeError);
    const id = path[1];
    url.pathname = '/docx/' + id;
    url.search = '';
    const key = url.href;
    if (seen.has(key)) continue;
    seen.add(key);
    targets.push({ type: 'document', id, url: key, ...(anchor && !anchor.startsWith('share-') && { block: anchor }) });
  }
  return targets;
}

export function mailTarget(scope: string) {
  const names = scope.split('/').map((part) => part.trim());
  if (names.length < 2 || names.length > 5 || names.some((name) => !name || name.length > 160 || control.test(name)))
    throw Error(mailScopeError);
  return { account: names[0], mailboxes: names.slice(1) };
}

/** Parse a scope without touching accounts, files, browser windows or system permissions. */
export function validateSourceScope(kind: SourceKind, raw: string): string {
  if (typeof raw !== 'string' || raw.length > 4096) throw Error('读取范围无效，请重新选择。');
  const scope = raw.trim();
  if (kind === 'lark') return larkTargets(scope).map((target) => target.type === 'chat' ? target.id : target.url).join('\n');
  if (kind === 'calendar') { calendarNames(scope); return scope; }
  if (!scope || control.test(scope)) throw Error('请先指定有效的读取范围。');
  switch (kind) {
    case 'files':
    case 'work': {
      const value = normalize(scope);
      const canonical = value.length > 1 ? value.replace(/\/+$/, '') : value;
      if (!isAbsolute(scope) || canonical === parse(scope).root)
        throw Error(kind === 'files' ? '请选择一个本机目录。' : '请选择已在 Work 中打开的项目目录。');
      return canonical;
    }
    case 'browser':
      return webUrl(scope, browserScopeError).href;
    case 'mail': {
      const { account, mailboxes } = mailTarget(scope);
      return [account, ...mailboxes].join(' / ');
    }
  }
}
