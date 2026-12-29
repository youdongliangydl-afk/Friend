import { useEffect, useMemo, useRef, useState } from 'react';
import { Icon } from '../../renderer/Icons';
import type { Task } from '../shared';
import type { MatterGroup, ReceiptCard, TaskFile } from './assistant-desk';
import { reportFileEntry } from './delivery-reader';
import { displayName, matterName, matterReports, personalMatches, type MatterReport } from './personal-matter-view';
import { localDateValue } from './useCompanion';

type Source = {
  groups: MatterGroup[];
  reports?: ReadonlyMap<string, ReceiptCard[]>;
  reportTimes: ReadonlyMap<string, number>;
  unavailableMatterIds?: readonly string[];
};
type Props = Source & {
  onClose: () => void;
  onFile: (task: Task, file: TaskFile, id: string) => void;
  onOpenReport: (id: string, group: MatterGroup, version?: number) => void;
};

const timestamp = new Intl.DateTimeFormat('zh-CN', {
  year: 'numeric', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});

function deliveredAt(report: MatterReport, now: Date) {
  if (!report.at) return '时间待核实';
  const local = new Date(report.at);
  const yesterday = new Date(now);
  yesterday.setDate(yesterday.getDate() - 1);
  const day = local.toDateString() === now.toDateString() ? '今天' :
    local.toDateString() === yesterday.toDateString() ? '昨天' : '';
  return [day, timestamp.format(local)].filter(Boolean).join(' ');
}

function edition(task: Task, file: TaskFile) {
  const versions = task.files.filter(f => f.path === file.path && f.sessionId === file.sessionId);
  // Files sharing a name across sessions or an ambiguous timestamp cannot supply an ordinal.
  if (versions.filter(f => f.at === file.at).length !== 1 || versions.filter(f => f.version === file.version).length !== 1)
    return;
  return 1 + versions.filter(f => f.at < file.at).length;
}

export function historyFiles({ groups, reports, reportTimes, unavailableMatterIds }: Source, now = new Date()) {
  const visible = groups.filter(group => !unavailableMatterIds?.includes(group.id));
  const history = matterReports(visible, reports, reportTimes);
  return visible.flatMap(group => (history.get(group.key) ?? []).flatMap(report =>
    report.files.map(({ task, file }) => {
      const version = edition(task, file);
      const title = displayName(file.path);
      const time = deliveredAt(report, now);
      const meta = [matterName(group), time, report.version && '交付第 ' + report.version + ' 版',
        report.archived && '旧版只读'].filter(Boolean).join(' · ');
      const label = version ? 'v' + version : '文件快照';
      const searchable = [title, meta, label, version && '文件第 ' + version + ' 版',
        report.at && localDateValue(report.at)].filter(Boolean).join(' ');
      return {
        group, task, file, report, title, label, meta, searchable,
        available: !!reports && !!reportFileEntry(reports, task, file, report.id),
      };
    }))).sort((a, b) => (b.report.at ?? 0) - (a.report.at ?? 0));
}

export function historyMatches(row: ReturnType<typeof historyFiles>[number], query: string) {
  return query.trim().split(/\s+/u).every(term => /^v\d+$/i.test(term)
    ? row.label === term.toLowerCase() : personalMatches(term, row.searchable));
}

export function PersonalFileHistory(props: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [query, setQuery] = useState('');
  const [limit, setLimit] = useState(30);
  const { groups, reports, reportTimes, unavailableMatterIds, onFile, onOpenReport, onClose } = props;
  const files = useMemo(() => historyFiles({ groups, reports, reportTimes, unavailableMatterIds }),
    [groups, reports, reportTimes, unavailableMatterIds]);
  const matches = files.filter(row => historyMatches(row, query));
  useEffect(() => {
    const node = dialog.current;
    if (!node) return;
    node.showModal();
    node.querySelector('input')?.focus();
    return () => node.close();
  }, []);
  return <dialog ref={dialog} className="personal-file-history" aria-label="查找历史成果"
    onCancel={event => { event.preventDefault(); onClose(); }}
    onKeyDown={event => { if (event.key === 'Escape') event.stopPropagation(); }}>
    <header><h2>查找历史成果</h2>
      <button type="button" className="pi-icon-button" aria-label="关闭历史成果" onClick={onClose}>×</button>
    </header>
    <label className="pa-search"><Icon name="search" size={18} />
      <input type="search" maxLength={200} value={query} aria-label="搜索文件名、版本或时间"
        onChange={event => { setQuery(event.target.value); setLimit(30); }} placeholder="搜索文件名、版本或时间" />
    </label>
    <div className="personal-file-results">
      {matches.slice(0, limit).map(({ group, task, file, report, title, label, meta, available }) =>
        <article key={JSON.stringify([report.id, task.id, file.path, file.version])}>
          <span className="companion-art"><Icon name="file" size={18} /></span>
          <div><strong>{title}</strong> <small>{label}</small><p>{meta}</p>
            {!available && <p>这版文件暂不可用，可查看原消息。</p>}
          </div>
          <div className="personal-file-actions">
            {available && <button type="button" aria-label={'预览 ' + title + ' ' + label}
              onClick={() => { onClose(); onFile(task, file, report.id); }}>预览</button>}
            <button type="button" aria-label={'回到原消息 ' + title + ' ' + label}
              onClick={() => { onClose(); onOpenReport(report.id, group, report.version); }}>回到原消息</button>
          </div>
        </article>)}
      {matches.length > limit && <button type="button" className="pi-button" onClick={() => setLimit(limit + 30)}>显示更多</button>}
      {!matches.length && <p role="status">{files.length ? '没有符合条件的交付文件。' : '还没有可查看的交付文件。'}</p>}
    </div>
  </dialog>;
}
