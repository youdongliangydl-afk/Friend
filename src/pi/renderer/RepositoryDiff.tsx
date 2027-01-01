import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Icon } from '../../renderer/Icons';
import type { WorkGitCommit, WorkGitReadRequest, WorkGitResult, WorkGitStatus } from '../work-git-contract';
import { appendCommits, patchLines, selectedPatch, type FileChoice } from './work-repository-model';
import { anchorIndex, type HistoryLocation, type PatchAnchor } from './work-repository-memory';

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

type PatchPosition = {
  anchor?: PatchAnchor;
  remember: (anchor: PatchAnchor) => void;
  unavailable: () => void;
};

export function Patch({ patch, position }: { patch: string; position?: PatchPosition }) {
  const lines = useMemo(() => patch.length < 300_000 ? patchLines(patch) : [], [patch]);
  const code = useRef<HTMLDivElement>(null);
  const latest = useRef(position);
  latest.current = position;
  const remembersPosition = !!position;
  useLayoutEffect(() => {
    if (!remembersPosition) return;
    const anchor = latest.current?.anchor;
    const view = code.current;
    const row = view && anchor && view.children.item(anchorIndex(lines, anchor));
    if (anchor && !row) {
      latest.current?.unavailable();
      return;
    }
    if (!view) return;
    const outer = view.closest<HTMLElement>('.pwb-body');
    if (anchor && row instanceof HTMLElement) {
      view.scrollTop += row.getBoundingClientRect().top - view.getBoundingClientRect().top - anchor.offset;
      view.scrollLeft = anchor.left;
      if (outer) {
        const bounds = outer.getBoundingClientRect();
        const restored = row.getBoundingClientRect();
        if (restored.top < bounds.top || restored.bottom > bounds.bottom)
          outer.scrollTop += restored.top - bounds.top - 24;
      }
    }
    let previous = row;
    let frame = 0;
    const measure = () => {
      frame = 0;
      const bounds = view.getBoundingClientRect();
      const viewport = outer?.getBoundingClientRect();
      const top = Math.max(bounds.top, viewport?.top ?? 0);
      const bottom = Math.min(bounds.bottom, viewport?.bottom ?? window.innerHeight);
      if (top >= bottom) return;
      for (let i = 0; i < lines.length; i++) {
        if (lines[i].old === undefined && lines[i].next === undefined) continue;
        const element = view.children.item(i);
        const box = element?.getBoundingClientRect();
        if (!box || box.bottom <= top || box.top >= bottom) continue;
        if (element !== previous) {
          previous = element;
          const offset = bounds.top < top ? 0 : box.top - top;
          latest.current?.remember({ ...lines[i], offset, left: view.scrollLeft });
        }
        break;
      }
    };
    const schedule = () => { if (!frame) frame = requestAnimationFrame(measure); };
    schedule();
    view.addEventListener('scroll', schedule);
    outer?.addEventListener('scroll', schedule);
    return () => {
      cancelAnimationFrame(frame);
      view.removeEventListener('scroll', schedule);
      outer?.removeEventListener('scroll', schedule);
    };
  }, [lines, remembersPosition]);
  if (!patch) return <p className="pwr-message">没有可显示的文本差异</p>;
  if (!lines.length || lines.length > 2000)
    return <pre tabIndex={0}>{patch.includes('GIT binary patch') ? '二进制文件' : patch}</pre>;
  return <div className="pwr-code" tabIndex={0} ref={code}>
    {lines.map((line, i) => <div key={i} data-mark={line.mark}>
      <span>{line.old}</span><span>{line.next}</span><b>{line.mark}</b><code>{line.text}</code>
    </div>)}
  </div>;
}

export function FileDiff({ id, status, choice, position, onReady, reveal }: {
  id: string; status: WorkGitStatus; choice: FileChoice; position?: PatchPosition; onReady?: () => void; reveal?: boolean;
}) {
  const { data, error } = useRepositoryRead(id, { op: 'diff', path: choice.path });
  const diff = data?.diff;
  const section = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    if (reveal) section.current?.scrollIntoView({ block: 'nearest' });
  }, [reveal]);
  const valid = diff?.status.version === status.version && diff.status.root === status.root &&
    diff.status.worktreeIdentity === status.worktreeIdentity;
  const latest = useRef({ onReady, position });
  latest.current = { onReady, position };
  useEffect(() => {
    if (valid) latest.current.onReady?.();
    else if (error || diff) latest.current.position?.unavailable();
  }, [valid, error, diff]);
  return <section className="pwr-diff" aria-label="文件差异" ref={section}>
    <header><strong>{choice.path}</strong>
      <small>{choice.side === 'staged' ? '上次提交 → 暂存区' : '暂存区 → 工作目录'}</small>
    </header>
    {!diff ? <ReadState error={error}/> : !valid
      ? <ReadState error="文件已变化，请刷新后重新核对。"/> : <Patch patch={selectedPatch(diff, choice)} position={position}/>}
  </section>;
}

function CommitFile({ id, hash, path, root, worktreeIdentity, position }: {
  id: string; hash: string; path: string; root: string; worktreeIdentity?: string; position?: PatchPosition;
}) {
  const { data, error } = useRepositoryRead(id, { op: 'commit-diff', hash, path });
  const valid = data?.root === root && data.worktreeIdentity === worktreeIdentity &&
    data.commit.hash === hash && data.files.includes(path);
  const latest = useRef(position);
  latest.current = position;
  useEffect(() => {
    if (!valid && (error || data)) latest.current?.unavailable();
  }, [data, error, valid]);
  if (!data) return <ReadState error={error}/>;
  return valid ? <Patch patch={data.patch} position={position}/> :
    <ReadState error="提交已变化，请刷新。"/>;
}

export function CommitDiff({ id, hash, root, worktreeIdentity, restore }: {
  id: string; hash: string; root?: string; worktreeIdentity?: string;
  restore?: {
    location?: HistoryLocation | null;
    change: (location: HistoryLocation) => void;
    verify: (commit: WorkGitCommit, path?: string) => void;
    unavailable: (location: HistoryLocation) => void;
  };
}) {
  const [file, setFile] = useState('');
  const { data, error } = useRepositoryRead(id, { op: 'commit-diff', hash });
  const path = (restore?.location?.path ?? file) || data?.files[0];
  const sameCommit = data && (!root || root === data.root) && data.commit.hash === hash &&
    (!worktreeIdentity || data.worktreeIdentity === worktreeIdentity);
  const valid = sameCommit && (!path || data.files.includes(path));
  const latest = useRef(restore);
  latest.current = restore;
  useEffect(() => {
    if (valid && data) latest.current?.verify(data.commit, path);
    else if (error || data) latest.current?.unavailable({ hash, path: sameCommit ? path : undefined });
  }, [data, error, hash, path, sameCommit, valid]);
  if (!data) return <ReadState error={error}/>;
  if (!valid) return <ReadState error="提交已变化，请刷新。"/>;
  const position = restore && {
    anchor: restore.location?.anchor,
    remember: (anchor: PatchAnchor) => restore.change({ hash, path, anchor }),
    unavailable: () => restore.unavailable({ hash, path }),
  };
  return <section className="pwr-diff" aria-label="提交差异">
    <header><Icon name="file" size={16}/>
      {data.files.length > 1 ? <select aria-label="查看提交文件" value={path} onChange={e => {
        if (restore) restore.change({ hash, path: e.target.value });
        else setFile(e.target.value);
      }}>
        {data.files.map(name => <option key={name} value={name}>{name}</option>)}
      </select> : <strong>{path || '空提交'}</strong>}
      <small>{data.files.length} 个文件</small>
    </header>
    {data.files.length > 1 && path ? <CommitFile key={path} id={id} hash={hash} root={data.root} path={path}
      worktreeIdentity={data.worktreeIdentity} position={position}/>
      : <Patch patch={data.patch} position={position}/>}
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
  return <>{commits.map(c => <button type="button" key={c.hash} className="pwr-commit" data-commit={c.hash}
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

export function RepositoryHistory({ id, root, worktreeIdentity, location, remember, onChoose, onUnavailable }: {
  id: string; root: string; worktreeIdentity?: string; location?: HistoryLocation | null;
  remember: (location: HistoryLocation) => void;
  onChoose: () => void;
  onUnavailable: (location: HistoryLocation) => void;
}) {
  const [history, setHistory] = useState<{ commits: WorkGitCommit[]; root: string; nextCursor: string | null }>();
  const [cursor, setCursor] = useState<string>();
  const [verified, setVerified] = useState<WorkGitCommit>();
  const log = useRef<HTMLDivElement>(null);
  const { data, error } = useRepositoryRead(id, { op: 'history', cursor, limit: 40 });
  useEffect(() => {
    if (data?.root === root && data.worktreeIdentity === worktreeIdentity) setHistory(old => ({
      commits: appendCommits(old && old.root === data.root ? old.commits : [], data.commits),
      root: data.root, nextCursor: data.nextCursor,
    }));
  }, [data, root, worktreeIdentity]);
  const hash = location === undefined ? history?.commits[0]?.hash : location?.hash;
  const appended = verified && verified.hash === hash && !history?.commits.some(commit => commit.hash === hash)
    ? verified : undefined;
  useLayoutEffect(() => {
    const container = log.current;
    if (!container || !hash) return;
    const selection = container.querySelector<HTMLElement>('[data-commit="' + CSS.escape(hash) + '"]');
    if (!selection) return;
    const bounds = container.getBoundingClientRect();
    const target = selection.getBoundingClientRect();
    if (target.top < bounds.top || target.bottom > bounds.bottom)
      container.scrollTop += target.top - bounds.top;
  }, [hash, !!history, appended]);
  useEffect(() => {
    if (history && !history.commits.length && location) onUnavailable({ hash: location.hash });
  }, [history, location, onUnavailable]);
  if (data && (data.root !== root || data.worktreeIdentity !== worktreeIdentity))
    return <ReadState error="工作树已更换，请刷新。"/>;
  if (!history) return <ReadState error={error}/>;
  if (!history.commits.length) return <p className="pwr-message">仓库尚无提交</p>;
  const choose = (next: string) => {
    onChoose();
    if (next !== location?.hash) remember({ hash: next });
  };
  return <>
    <div ref={log} className="pwr-log" aria-label="所有分支的提交记录" onScroll={e => {
      const view = e.currentTarget;
      if (data && history.nextCursor && view.scrollHeight - view.scrollTop - view.clientHeight < 48)
        setCursor(history.nextCursor);
    }}>
      <CommitList commits={appended ? [...history.commits, appended] : history.commits} selected={hash} select={choose}/>
      {!data ? <ReadState error={error}/> : history.nextCursor &&
        <button className="pwr-link" onClick={() => setCursor(history.nextCursor!)}>加载更早的提交</button>}
    </div>
    {hash && <CommitDiff key={hash} id={id} hash={hash} root={root} worktreeIdentity={worktreeIdentity} restore={{
      location,
      change: remember,
      verify: (commit, path) => {
        setVerified(commit);
        if (location?.hash !== hash || location?.path !== path) remember({ hash, path });
      },
      unavailable: onUnavailable,
    }}/>}
  </>;
}
