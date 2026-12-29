import { useMemo, useState } from 'react';
import { Icon } from '../../renderer/Icons';
import type { Message, View } from '../shared';
import { isAppliedFileChange } from './workbench-diff-model';
import { htmlPath } from './work-preview-model';

/** Never let stale output appear after a question that produced no files. */
export function latestTurnStart(messages: Message[]) {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message.role === 'user') return i;
    if (message.backgroundStart !== undefined) {
      let first = i;
      while (first > 0 && messages[first - 1].backgroundStart === message.backgroundStart) first--;
      return first;
    }
  }
  return messages.length;
}

export function turnOutputs(messages: Message[]) {
  const outputs = new Map<string, string>();
  for (const row of messages.slice(latestTurnStart(messages))) {
    if (!isAppliedFileChange(row)) continue;
    if (!outputs.has(row.file)) outputs.set(row.file, row.beforeHash === null ? '已生成' : '已修改');
  }
  return outputs;
}

export function WorkFileList({ view, files, dir, onDir, onOpen, loading, project, onProject }: {
  view: View;
  files: string[];
  dir: string;
  loading: boolean;
  project: boolean;
  onProject: (project: boolean) => void;
  onDir: (dir: string) => void;
  onOpen: (path: string) => void;
}) {
  const [query, filter] = useState<string>();
  const output = useMemo(() => turnOutputs(view.messages), [view.messages]);
  const title = view.session.temporary ? '临时工作区' : view.session.workspace.split('/').filter(Boolean).pop();
  const rows = project ? files : [...output.keys()];
  const matched = rows.filter(path => !query || path.toLowerCase().includes(query.trim().toLowerCase()));
  function switchTo(all: boolean) {
    filter(undefined);
    onProject(all);
  }
  return <section className="desk-files" aria-label="浏览文件">
    <div className="desk-scopes" role="group" aria-label="文件范围">
      <button aria-pressed={!project} onClick={() => switchTo(false)}>本轮产出 {output.size}</button>
      <button aria-pressed={project} onClick={() => switchTo(true)}>项目文件</button>
      {!!rows.length && <button aria-label="搜索文件" title="搜索文件" aria-pressed={query !== undefined}
        onClick={() => filter(query === undefined ? '' : undefined)}><Icon name="search" size={16} /></button>}
    </div>
    {query !== undefined && <input autoFocus type="search" aria-label="在当前列表中查找" placeholder="在当前列表中查找"
      value={query} onChange={event => filter(event.target.value)}
      onKeyDown={e => { if (e.key === 'Escape') { e.stopPropagation(); filter(undefined); } }} />}
    {project && dir && <div className="pwb-path">
      <button onClick={() => onDir('')}>{title}</button>
      <span title={dir}>{dir}</span>
      <button onClick={() => onDir(dir.replace(/[^/]+\/$/, ''))}>返回上级</button>
    </div>}
    {project && loading ? <div className="pwb-empty" role="status">正在读取项目文件…</div>
      : matched.length ? <div className="pwb-list">
        {matched.map(path => {
          const folder = path.endsWith('/');
          const parts = path.replace(/\/$/, '').split('/');
          const file = parts.pop();
          return <button className="pwb-row" title={path} key={path}
            onClick={() => { if (folder) { filter(undefined); onDir(path); } else onOpen(path); }}>
            <Icon name={folder ? 'folder' : htmlPath(path) ? 'globe' : 'file'} size={19} />
            <span><strong>{file}</strong><small>{[title, ...parts].filter(Boolean).join(' / ')}</small></span>
            {!!output.get(path) && <small>{output.get(path)}</small>}
            <Icon name="forward" size={14} />
          </button>;
        })}
      </div> : <div className="pwb-empty">
        <Icon name="folder" size={27} />
        <strong>{rows.length ? '没有匹配的文件' : project ? '此目录暂无文件' : '本轮还没有产出'}</strong>
        {!project && !rows.length && <span>生成或修改的文件会显示在这里。</span>}
      </div>}
    <footer>{title} · {view.session.title}</footer>
  </section>;
}
