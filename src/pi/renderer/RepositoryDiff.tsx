import { useEffect, useMemo, useState } from 'react';
import { Icon } from '../../renderer/Icons';
import type { WorkGitCommit, WorkGitReadRequest, WorkGitResult, WorkGitStatus } from '../work-git-contract';
import { appendCommits, patchLines, selectedPatch, type FileChoice } from './work-repository-model';

export const gitError = (error: unknown) => error instanceof Error ? error.message : String(error);
export function readError(result: Extract<WorkGitResult, { ok: false }>) {
  return result.code === 'not-repository' ? '请打开 Git 仓库的根目录。' :
    result.code === 'stale' ? '仓库已变化，请刷新后重新核对。' : result.message;
}

export function useRepositoryRead<R extends WorkGitReadRequest>(id: string, request: R) {
  type Result = Extract<WorkGitResult, { ok: true; op: R['op'] }>;
  const key = JSON.stringify([id, request]);
  const [response, setResponse] = useState<{ key: string; data?: Result; error?: string }>();
  useEffect(() => {
    let live = true;
    window.friendPi.workGit(id, request).then(result => {
      if (!live) return;
      if (!result.ok) throw Error(readError(result));
      if (result.op !== request.op) throw Error('无法读取仓库，请刷新。');
      setResponse({ key, data: result as Result });
    }).catch(error => { if (live) setResponse({ key, error: gitError(error) }); });
    return () => { live = false; };
  }, [key]);
  return response?.key === key ? response : { data: undefined, error: undefined };
}

export function ReadState({ error }: { error?: string }) {
  return error ? <p className="pwr-error" role="alert">{error}</p> :
    <p className="pwr-message" role="status">正在读取…</p>;
}

export function Patch({ patch }: { patch: string }) {
  const lines = useMemo(() => patch.length < 300_000 ? patchLines(patch) : [], [patch]);
  if (!patch) return <p className="pwr-message">没有可显示的文本差异</p>;
  if (!lines.length || lines.length > 2000)
    return <pre tabIndex={0}>{patch.includes('GIT binary patch') ? '二进制文件' : patch}</pre>;
  return <div className="pwr-code" tabIndex={0}>
    {lines.map((line, i) => <div key={i} data-mark={line.mark}>
      <span>{line.old}</span><span>{line.next}</span><b>{line.mark}</b><code>{line.text}</code>
    </div>)}
  </div>;
}

export function FileDiff({ id, status, choice }: { id: string; status: WorkGitStatus; choice: FileChoice }) {
  const { data, error } = useRepositoryRead(id, { op: 'diff', path: choice.path });
  const diff = data?.diff;
  return <section className="pwr-diff" aria-label="文件差异">
    <header><strong>{choice.path}</strong>
      <small>{choice.side === 'staged' ? '上次提交 → 暂存区' : '暂存区 → 工作目录'}</small>
    </header>
    {!diff ? <ReadState error={error}/> : diff.status.version !== status.version || diff.status.root !== status.root
      ? <ReadState error="文件已变化，请刷新后重新核对。"/> : <Patch patch={selectedPatch(diff, choice)}/>}
  </section>;
}

function CommitFile({ id, hash, path, root }: { id: string; hash: string; path: string; root: string }) {
  const { data, error } = useRepositoryRead(id, { op: 'commit-diff', hash, path });
  if (!data) return <ReadState error={error}/>;
  return data.root === root && data.commit.hash === hash ? <Patch patch={data.patch}/> :
    <ReadState error="提交已变化，请刷新。"/>;
}

export function CommitDiff({ id, hash, root }: { id: string; hash: string; root?: string }) {
  const [file, setFile] = useState('');
  const { data, error } = useRepositoryRead(id, { op: 'commit-diff', hash });
  if (!data) return <ReadState error={error}/>;
  if ((root && root !== data.root) || data.commit.hash !== hash) return <ReadState error="提交已变化，请刷新。"/>;
  const path = file || data.files[0];
  return <section className="pwr-diff" aria-label="提交差异">
    <header><Icon name="file" size={16}/>
      {data.files.length > 1 ? <select aria-label="查看提交文件" value={path} onChange={e => setFile(e.target.value)}>
        {data.files.map(name => <option key={name} value={name}>{name}</option>)}
      </select> : <strong>{path || '空提交'}</strong>}
      <small>{data.files.length} 个文件</small>
    </header>
    {data.files.length > 1 ? <CommitFile id={id} hash={hash} root={data.root} path={path}/> : <Patch patch={data.patch}/>}
  </section>;
}

function dateLabel(date: string) {
  const time = new Date(date);
  if (!Number.isFinite(time.valueOf())) return date;
  return time.toLocaleString('zh-CN', { dateStyle: 'medium', timeStyle: 'short', hour12: false });
}

export function CommitList({ commits, selected, select, showDiff }: {
  commits: WorkGitCommit[]; selected?: string; select: (hash: string) => void; showDiff?: boolean;
}) {
  return <>{commits.map(c => <button type="button" key={c.hash} className="pwr-commit"
    aria-pressed={selected === c.hash} onClick={() => select(c.hash)}>
    <span className="pwr-dot"/>
    <span className="pwr-subject">{c.subject || '无提交说明'}
      <small>{c.author} · <time dateTime={c.date}>{dateLabel(c.date)}</time></small>
    </span>
    {c.refs.length > 0 && <span className="pwr-ref" title={c.refs.join('、')}>{c.refs.join('、')}</span>}
    <code title={c.hash}>{c.hash.slice(0, 7)}</code>
    {showDiff && <small>{selected === c.hash ? '收起差异' : '查看差异'}</small>}
  </button>)}</>;
}

export function RepositoryHistory({ id }: { id: string }) {
  const [history, setHistory] = useState<{ commits: WorkGitCommit[]; root: string; nextCursor: string | null }>();
  const [cursor, setCursor] = useState<string>();
  const [selection, setSelection] = useState('');
  const { data, error } = useRepositoryRead(id, { op: 'history', cursor, limit: 40 });
  useEffect(() => {
    if (data) setHistory(old => ({
      commits: appendCommits(old && old.root === data.root ? old.commits : [], data.commits),
      root: data.root, nextCursor: data.nextCursor,
    }));
  }, [data]);
  if (!history) return <ReadState error={error}/>;
  if (!history.commits.length) return <p className="pwr-message">仓库尚无提交</p>;
  const hash = selection || history.commits[0].hash;
  return <>
    <div className="pwr-log" aria-label="所有分支的提交记录" onScroll={e => {
      const view = e.currentTarget;
      if (data && history.nextCursor && view.scrollHeight - view.scrollTop - view.clientHeight < 48)
        setCursor(history.nextCursor);
    }}>
      <CommitList commits={history.commits} selected={hash} select={setSelection}/>
      {!data ? <ReadState error={error}/> : history.nextCursor &&
        <button className="pwr-link" onClick={() => setCursor(history.nextCursor!)}>加载更早的提交</button>}
    </div>
    <CommitDiff key={hash} id={id} hash={hash} root={history.root}/>
  </>;
}
