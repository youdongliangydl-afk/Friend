/** Only project-relative paths are passed to the host, which enforces filesystem boundaries. */
export function markdownProjectPath(href: string): string | undefined {
  let path: string;
  try {
    path = decodeURIComponent(href);
  } catch {
    return;
  }
  if (
    !path ||
    /[\\\u0000-\u001f\u007f?#]/.test(path) ||
    path.startsWith('/') ||
    /^[a-z][a-z\d+.-]*:/i.test(path)
  )
    return;
  path = path.replace(/:\d+(?::\d+)?$/, '');
  if (!path || path.includes(':') || path.split('/').some((part) => !part || part === '..')) return;
  const parts = path.split('/').filter((part) => part !== '.');
  return parts.length ? parts.join('/') : undefined;
}

export type CodeLocation = { path: string; first: number; last?: number; focus?: number };

function projectFile(value: string) {
  const path = markdownProjectPath(value);
  if (!path || path.startsWith('~') || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(path) ||
    path.split('/').some(p => p !== p.trim() || p.endsWith('.') || p.toLowerCase() === '.git')) return;
  return path;
}

export function lineTarget(value: string): CodeLocation | undefined {
  const match = /^(.+?)(?::|#L)(\d{1,8})(?:[-–]L?(\d{1,8})|:\d+)?$/.exec(value);
  if (!match) return;
  const path = projectFile(match[1]);
  const first = Number(match[2]);
  const last = match[3] ? Number(match[3]) : undefined;
  if (!path || first < 1 || (last !== undefined && last < first)) return;
  return { path, first, ...(last && { last }) };
}

// Accept a fenced file/range or the adjacent, explicit Markdown reference.
// A bare filename is insufficient evidence of which lines a snippet represents.
export function codeLocation(info: string | undefined, before: string): CodeLocation | undefined {
  const attrs = info?.trim() ?? '';
  const file = /(?:^|\s)(?:file(?:name)?|title|path)=(?:"([^"]+)"|(\S+))/.exec(attrs);
  let path = file?.[1] ?? file?.[2] ?? attrs.split(/\s+/, 1)[0];
  if (!path) {
    const previous = before.trimEnd().split('\n').at(-1) ?? '';
    const ref = /(?:\[[^\]]+\]\(([^)]+)\)|`([^`]+)`)(?:[：:。])?$/.exec(previous);
    path = ref?.[1] ?? ref?.[2] ?? '';
  }
  const start = /(?:^|\s)(?:start|startLine|line)=(\d{1,8})(?:\s|$)/.exec(attrs);
  const target = lineTarget(path + (start ? ':' + start[1] : ''));
  if (!target) return;
  const focus = Number(/(?:^|\s)(?:highlight=(\d{1,8})|\{(\d{1,8})\})(?:\s|$)/.exec(attrs)?.slice(1).find(Boolean));
  if (focus >= target.first && (!target.last || focus <= target.last)) target.focus = focus;
  return target;
}
