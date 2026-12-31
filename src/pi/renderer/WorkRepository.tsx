import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Icon } from '../../renderer/Icons';
import type { WorkGitWriteRequest } from '../work-git-contract';
import { GitIcon } from './GitIcon';
import { FileDiff, gitError, readError, RepositoryHistory } from './RepositoryDiff';
import {
  BranchReview, CommitReview, Confirm, FileRows, PushReview, WorktreeReview, type Repository,
} from './RepositoryActions';
import { groupChanges, reviewedWrite, writeError, type FileChoice } from './work-repository-model';
import './work-repository.css';

type Action = 'commit' | 'push' | 'branch' | 'worktree' | WorkGitWriteRequest;
const completed = {
  stage: '已暂存', unstage: '已取消暂存，文件改动已保留', commit: '已提交到本机', push: '已推送',
  'branch-create': '已创建并切换分支', 'branch-switch': '已切换分支', 'worktree-add': '已创建工作树',
} satisfies Record<WorkGitWriteRequest['op'], string>;

export function WorkRepository({ sessionId: id, revision }: { sessionId: string; revision?: string }) {
  const [repository, setRepository] = useState<Repository>();
  const [history, setHistory] = useState(false);
  const [epoch, setEpoch] = useState(0);
  const [action, setAction] = useState<Action>();
  const [choice, select] = useState<FileChoice>();
  const [message, edit] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [created, setCreated] = useState('');
  const [phase, setPhase] = useState<'read' | 'write' | 'open'>();
  const active = useRef(false);
  const busy = useRef(false);
  const version = useRef<string>(undefined);
  const panel = useRef<HTMLElement>(null);
  const status = repository?.status;
  const disabled = !!phase;
  useLayoutEffect(() => {
    active.current = true;
    return () => { active.current = false; };
  }, []);
  useLayoutEffect(() => {
    const body = panel.current?.closest('.pwb-body');
    if (body) body.scrollTop = 0;
  }, [action, history, error]);

  const read = useCallback(async () => {
    const result = await window.friendPi.workGit(id, { op: 'status' });
    if (!active.current) return;
    if (!result.ok) throw Error(readError(result));
    if (result.op !== 'status') throw Error('无法读取仓库状态，请刷新。');
    const resultBranches = await window.friendPi.workGit(id, { op: 'branches' });
    if (!active.current) return;
    if (!resultBranches.ok) throw Error(readError(resultBranches));
    if (resultBranches.op !== 'branches' || resultBranches.root !== result.status.root)
      throw Error('工作目录已变化，请刷新。');
    if (version.current !== result.status.version) {
      select(undefined);
      setAction(old => typeof old === 'object' ? undefined : old);
    }
    version.current = result.status.version;
    setRepository({ status: result.status, branches: resultBranches.branches, remotes: resultBranches.remotes });
  }, [id]);

  const refresh = useCallback(async () => {
    if (!active.current || busy.current) return;
    busy.current = true;
    setPhase('read');
    setError('');
    try { await read(); }
    catch (e) {
      if (active.current) {
        setRepository(undefined);
        setAction(undefined);
        setError(gitError(e));
      }
    } finally {
      busy.current = false;
      if (active.current) setPhase(undefined);
    }
  }, [read]);

  useEffect(() => {
    if (history) return;
    void refresh();
    const focus = () => { void refresh(); };
    window.addEventListener('focus', focus);
    return () => window.removeEventListener('focus', focus);
  }, [refresh, revision, history]);

  function navigate(next?: Action) {
    setNotice('');
    setError('');
    setAction(next);
  }

  async function openProject(path: string) {
    setPhase('open');
    setError('');
    try {
      await window.friendPi.openWorktreeProject(id, path);
      if (active.current) {
        setCreated('');
        setNotice('已作为新项目打开 · ' + path);
      }
    } catch (e) {
      if (active.current) setError('打开项目失败。' + gitError(e));
    }
  }

  async function retryOpen() {
    if (busy.current || !created) return;
    busy.current = true;
    await openProject(created);
    busy.current = false;
    if (active.current) setPhase(undefined);
  }

  async function write(request: WorkGitWriteRequest, open = false) {
    if (busy.current || !active.current || !status || version.current !== status.version) return;
    busy.current = true;
    setPhase('write');
    setError('');
    setNotice('');
    let nextChoice: FileChoice | undefined;
    try {
      const result = await window.friendPi.workGit(id, request);
      if (!active.current) return;
      if (!result.ok) {
        if (result.code !== 'cancelled') setError(writeError(request, result));
        if (result.code === 'stale' || request.op === 'push') setAction(undefined);
      } else if (result.op === request.op && 'output' in result && result.root === status.root) {
        setNotice(completed[request.op]);
        setAction(undefined);
        if (request.op === 'commit') edit('');
        if (request.op === 'stage' || request.op === 'unstage') {
          nextChoice = { path: request.paths.at(-1)!, side: request.op === 'stage' ? 'staged' : 'unstaged' };
        }
        if (request.op === 'worktree-add') {
          const path = result.worktreePath;
          if (path) {
            setCreated(path);
            if (open) await openProject(path);
          } else setNotice('工作树已创建，请核对目录 · ' + request.path);
        }
      } else throw Error('请先核对仓库中的实际结果。');
    } catch (e) {
      if (active.current) {
        setError(gitError(e) + (request.op === 'push' ? ' 请先核对远程分支。' : ''));
        if (request.op === 'push') setAction(undefined);
      }
    } finally {
      // Consume every authorization, even after cancellation or hook failure.
      try {
        if (active.current) {
          setEpoch(n => n + 1);
          await read();
          if (active.current && nextChoice) select(nextChoice);
        }
      } catch (e) {
        if (active.current) {
          setRepository(undefined);
          setAction(undefined);
          setError(old => [old, gitError(e)].filter(Boolean).join('\n'));
        }
      } finally {
        busy.current = false;
        if (active.current) setPhase(undefined);
      }
    }
  }

  function act(request: WorkGitWriteRequest) {
    if (!status || disabled) return;
    const reviewed = reviewedWrite(status, request, []);
    if (reviewed) void write(reviewed);
    else navigate(request);
  }

  const groups = groupChanges(status?.changes ?? []);
  const visible = choice && groups[choice.side].some(c => c.path === choice.path);
  const props = repository && { id, repository, disabled, attempt: epoch, write, cancel: () => navigate() };
  const branch = status?.branch || (status?.head ? '分离 HEAD' : '尚无提交');
  const reviewKey = status?.version + '/' + epoch;

  return <section className="pwb-repository" ref={panel} aria-label="Git 仓库" aria-busy={disabled}>
    <header className="pwr-top">
      {action ? <button disabled={disabled} onClick={() => navigate()}><Icon name="back" size={15}/>未提交</button> :
        <nav className="pwr-pages" aria-label="仓库视图">
          {(['未提交', '提交历史'] as const).map(label => <button key={label} disabled={disabled}
            aria-pressed={history === (label === '提交历史')}
            onClick={() => { navigate(); setHistory(label === '提交历史'); }}>{label}</button>)}
        </nav>}
      {history ? <span><GitIcon/>所有分支</span> : status && (
        action ? <span title={status.root}><GitIcon/>{branch}</span> :
          <button onClick={() => navigate('branch')} title={status.root} disabled={disabled}>
            <GitIcon/>{branch}<span aria-hidden="true">⌄</span>
          </button>
      )}
      {!action && <button className="pwr-refresh" aria-label="刷新仓库" title="刷新仓库" disabled={disabled}
        onClick={() => { setEpoch(n => n + 1); if (!history) void refresh(); }}>↻</button>}
    </header>
    {phase && <p role="status" className="pwr-message">
      {phase === 'write' ? '正在处理 Git 操作…' : phase === 'open' ? '正在打开项目…' : '正在读取仓库…'}
    </p>}
    {error && <p className="pwr-error" role="alert">{error}</p>}
    {notice && <p className="pwr-message" role="status">{notice}</p>}
    {created && <div className="pwr-row"><code>{created}</code>
      <button className="pwr-link" disabled={disabled} onClick={() => void retryOpen()}>作为新项目打开</button></div>}
    {history ? <RepositoryHistory key={epoch} id={id}/> : status && props && (
      action ? <section className="pwr-review">
        {action === 'commit' ? <CommitReview {...props} key={reviewKey} message={message} edit={edit}/> :
          action === 'branch' ? <BranchReview {...props} key={reviewKey} act={act} worktree={() => navigate('worktree')}/> :
          action === 'worktree' ? <WorktreeReview {...props} key={status.version}/> :
          action === 'push' ? <PushReview {...props} key={reviewKey}/> :
          <>
            <h2>{action.op === 'stage' ? '暂存' : action.op === 'unstage' ? '取消暂存' : '切换分支'}</h2>
            <code>{'paths' in action ? action.paths.join('、') : 'name' in action && action.name}</code>
            <Confirm key={reviewKey} {...props} request={action} label="确认"/>
          </>}
      </section> : <>
        {(['unstaged', 'staged'] as const).map(side => {
          const staged = side === 'staged';
          const label = staged ? '已暂存' : '未暂存';
          return <section key={side} aria-label={label}>
            <div className="pwr-row"><strong>{label}</strong><small>{groups[side].length} 个文件</small>
              {!!groups[side].length && <small>{staged ? '取消暂存后保留文件改动' : '暂存会选中整个文件'}</small>}
            </div>
            <FileRows files={groups[side]} side={side} choice={choice} select={select} act={act} disabled={disabled}/>
          </section>;
        })}
        {!status.changes.length && <p className="pwr-message">工作树没有未提交改动</p>}
        {choice && visible && <FileDiff id={id} status={status} choice={choice} key={reviewKey}/>}
        <footer className="pwr-actions">
          {status.upstream && <small>{status.upstream}
            {status.ahead !== null && status.behind !== null && ` · 领先 ${status.ahead} · 落后 ${status.behind}`}</small>}
          <button className="pwr-button" disabled={disabled || !status.branch || !status.head}
            onClick={() => navigate('push')}>推送</button>
          <button className="pwr-button pwr-primary" disabled={disabled || !groups.staged.length}
            onClick={() => navigate('commit')}>提交</button>
        </footer>
      </>
    )}
  </section>;
}
