import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Icon } from '../../renderer/Icons';
import type { WorkGitWriteRequest } from '../work-git-contract';
import { GitIcon } from './GitIcon';
import { FileDiff, gitError, readError, RepositoryHistory } from './RepositoryDiff';
import {
  BranchReview, CommitReview, Confirm, FileRows, PushReview, WorktreeReview, type Repository,
} from './RepositoryActions';
import { groupChanges, reviewedWrite, writeError, type FileChoice } from './work-repository-model';
import {
  hasFile, initialRepositoryView, repositoryMemory, repositoryScope, stagedScope,
  type HistoryLocation, type PatchAnchor, type RepositoryView,
} from './work-repository-memory';
import './work-repository.css';

type Action = 'commit' | 'push' | 'branch' | 'worktree' | WorkGitWriteRequest;
const completed = {
  stage: '已暂存', unstage: '已取消暂存', commit: '已在本地提交', push: '已推送',
  'branch-create': '已创建并切换分支', 'branch-switch': '已切换分支', 'worktree-add': '已创建工作树',
} satisfies Record<WorkGitWriteRequest['op'], string>;

export function WorkRepository({ sessionId: id, workspace, revision }: {
  sessionId: string; workspace?: string; revision?: string;
}) {
  const [repository, setRepository] = useState<Repository>();
  const [view, setView] = useState(initialRepositoryView);
  const viewRef = useRef(view);
  const scope = useRef<string>(undefined);
  const [epoch, setEpoch] = useState(0);
  const [transientAction, setTransientAction] = useState<Action>();
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [positionNotice, setPositionNotice] = useState('');
  const [created, setCreated] = useState('');
  const [phase, setPhase] = useState<'read' | 'write' | 'open'>();
  const active = useRef(false);
  const busy = useRef(false);
  const version = useRef<string>(undefined);
  const panel = useRef<HTMLElement>(null);
  const status = repository?.status;
  const disabled = !!phase;
  const history = view.page === 'history';
  const action = view.page === 'commit' ? 'commit' : transientAction;
  const choice = view.file;

  const remember = useCallback((update: (current: RepositoryView) => RepositoryView) => {
    if (!active.current || !scope.current) return;
    const next = update(viewRef.current);
    if (next === viewRef.current) return;
    viewRef.current = next;
    repositoryMemory.set(id, scope.current, next);
    setView(next);
  }, [id]);
  useLayoutEffect(() => {
    active.current = true;
    return () => { active.current = false; };
  }, []);
  useLayoutEffect(() => {
    const body = panel.current?.closest('.pwb-body');
    if (body) body.scrollTop = 0;
  }, [action, history, view.history?.hash, error]);

  const read = useCallback(async (nextChoice?: FileChoice) => {
    const result = await window.friendPi.workGit(id, { op: 'status' });
    if (!active.current) return;
    if (!result.ok) throw Error(readError(result));
    if (result.op !== 'status') throw Error('无法读取仓库状态，请刷新。');
    const resultBranches = await window.friendPi.workGit(id, { op: 'branches' });
    if (!active.current) return;
    if (!resultBranches.ok) throw Error(readError(resultBranches));
    if (resultBranches.op !== 'branches' || resultBranches.root !== result.status.root ||
        resultBranches.worktreeIdentity !== result.status.worktreeIdentity)
      throw Error('工作目录已变化，请刷新。');
    const nextScope = repositoryScope(workspace ?? result.status.root, result.status);
    if (scope.current !== nextScope) {
      if (scope.current) {
        setPositionNotice('工作树已更换');
        setTransientAction(undefined);
        setCreated('');
      }
      scope.current = nextScope;
      viewRef.current = repositoryMemory.get(id, nextScope);
    }
    const saved = viewRef.current;
    const file = nextChoice ?? saved.file;
    const validFile = file && hasFile(result.status, file) ? file : undefined;
    if (!nextChoice && file && !validFile)
      setPositionNotice('「' + file.path + '」已不在' + (file.side === 'staged' ? '已暂存' : '未暂存') + '列表');
    const next = file !== validFile || nextChoice ? { ...saved, file: validFile } : saved;
    if (version.current !== result.status.version)
      setTransientAction(old => typeof old === 'object' ? undefined : old);
    version.current = result.status.version;
    viewRef.current = next;
    repositoryMemory.set(id, nextScope, next);
    setView(next);
    setRepository({ status: result.status, branches: resultBranches.branches, remotes: resultBranches.remotes });
  }, [id, workspace]);

  const refresh = useCallback(async () => {
    if (!active.current || busy.current) return;
    busy.current = true;
    setPhase('read');
    setError('');
    try { await read(); }
    catch (e) {
      if (active.current) {
        setRepository(undefined);
        setTransientAction(undefined);
        setError(gitError(e));
      }
    } finally {
      busy.current = false;
      if (active.current) setPhase(undefined);
    }
  }, [read]);

  useEffect(() => {
    void refresh();
    const focus = () => { void refresh(); };
    window.addEventListener('focus', focus);
    return () => window.removeEventListener('focus', focus);
  }, [refresh, revision]);

  function navigate(next?: Action) {
    setNotice('');
    setError('');
    setPositionNotice('');
    if (next === 'commit' && status) {
      remember(current => ({
        ...current, page: 'commit', draft: current.draft ?? { message: '', scope: stagedScope(status) },
      }));
      setTransientAction(undefined);
    } else {
      if (viewRef.current.page === 'commit') remember(current => ({ ...current, page: 'files' }));
      setTransientAction(next);
    }
  }

  function select(next?: FileChoice) {
    setPositionNotice('');
    remember(current => ({ ...current, file: next }));
  }

  function rememberAnchor(anchor: PatchAnchor) {
    remember(current => current.file && current.file.path === choice?.path && current.file.side === choice.side
      ? { ...current, file: { ...current.file, anchor } } : current);
  }

  function lostFile() {
    if (!choice) return;
    select(undefined);
    setPositionNotice('「' + choice.path + '」的差异已失效');
  }

  function rememberHistory(location: HistoryLocation | null) {
    remember(current => ({ ...current, history: location }));
  }

  function rememberHistoryScroll(top: number) {
    if (!active.current || !scope.current || viewRef.current.historyScroll === top) return;
    const next = { ...viewRef.current, historyScroll: top };
    viewRef.current = next;
    repositoryMemory.set(id, scope.current, next);
  }

  async function openProject(path: string) {
    setPhase('open');
    setError('');
    try {
      await window.friendPi.openWorktreeProject(id, path);
      if (active.current) {
        setCreated('');
        setNotice('已打开项目 · ' + path);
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
    const boundScope = scope.current;
    if (busy.current || !active.current || !status || !boundScope || version.current !== status.version) return;
    const draft = viewRef.current.draft;
    busy.current = true;
    setPhase('write');
    setError('');
    setNotice('');
    let nextChoice: FileChoice | undefined;
    try {
      const result = await window.friendPi.workGit(id, request);
      if (!active.current) {
        if (result.ok && request.op === 'commit' && result.op === 'commit' && result.root === status.root) {
          const saved = repositoryMemory.get(id, boundScope);
          if (saved.draft === draft && draft)
            repositoryMemory.set(id, boundScope, { ...saved, page: 'files', draft: undefined });
        }
        return;
      }
      if (!result.ok) {
        if (result.code !== 'cancelled') setError(writeError(request, result));
        if (result.code === 'stale' || request.op === 'push') setTransientAction(undefined);
      } else if (result.op === request.op && 'output' in result && result.root === status.root) {
        setNotice(completed[request.op]);
        setTransientAction(undefined);
        if (request.op === 'commit') remember(current => ({ ...current, page: 'files', draft: undefined }));
        if (request.op === 'stage' || request.op === 'unstage') {
          nextChoice = { path: request.paths.at(-1)!, side: request.op === 'stage' ? 'staged' : 'unstaged' };
        }
        if (request.op === 'worktree-add') {
          const path = result.worktreePath;
          if (path) {
            setCreated(path);
            if (open) await openProject(path);
          } else setNotice('已创建工作树 · ' + request.path);
        }
      } else throw Error('请先核对仓库中的实际结果。');
    } catch (e) {
      if (active.current) {
        setError(gitError(e) + (request.op === 'push' ? ' 请先核对远程分支。' : ''));
        if (request.op === 'push') setTransientAction(undefined);
      }
    } finally {
      // Consume every authorization, even after cancellation or hook failure.
      try {
        if (active.current) {
          setEpoch(n => n + 1);
          await read(nextChoice);
        }
      } catch (e) {
        if (active.current) {
          setRepository(undefined);
          setTransientAction(undefined);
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
  const props = repository && { id, repository, disabled, attempt: epoch, write, cancel: () => navigate() };
  const branch = status?.branch || (status?.head ? '分离 HEAD' : '尚无提交');
  const reviewKey = status?.version + '/' + epoch;

  return <section className="pwb-repository" ref={panel} aria-label="Git 仓库" aria-busy={disabled}>
    <header className="pwr-top">
      {action ? <button disabled={disabled} onClick={() => navigate()}><Icon name="back" size={15}/>未提交</button> :
        <nav className="pwr-pages" aria-label="仓库视图">
          {(['未提交', '提交历史'] as const).map(label => <button key={label} disabled={disabled}
            aria-pressed={history === (label === '提交历史')}
            onClick={() => {
              navigate();
              remember(current => label === '提交历史'
                ? { ...current, page: 'history', history: null }
                : { ...current, page: 'files' });
            }}>{label}</button>)}
        </nav>}
      {history ? <span><GitIcon/>所有分支</span> : status && (
        action ? <span title={status.root}><GitIcon/>{branch}</span> :
          <button onClick={() => navigate('branch')} title={status.root} disabled={disabled}>
            <GitIcon/>{branch}<span aria-hidden="true">⌄</span>
          </button>
      )}
      {!action && <button className="pwr-refresh" aria-label="刷新仓库" title="刷新仓库" disabled={disabled}
        onClick={() => { setEpoch(n => n + 1); void refresh(); }}>↻</button>}
    </header>
    {phase && <p role="status" className="pwr-message">
      {phase === 'write' ? '处理中…' : phase === 'open' ? '打开项目中…' : '读取仓库中…'}
    </p>}
    {error && <p className="pwr-error" role="alert">{error}</p>}
    {notice && <p className="pwr-message" role="status">{notice}</p>}
    {positionNotice && <p className="pwr-message" role="status">{positionNotice}</p>}
    {created && <div className="pwr-row"><code>{created}</code>
      <button className="pwr-link" disabled={disabled} onClick={() => void retryOpen()}>作为新项目打开</button></div>}
    {status && history ? <RepositoryHistory key={JSON.stringify([status.root, status.worktreeIdentity, reviewKey])} id={id} root={status.root} worktreeIdentity={status.worktreeIdentity}
      location={view.history} remember={rememberHistory}
      scrollTop={view.historyScroll ?? 0} rememberScroll={rememberHistoryScroll} onChoose={() => setPositionNotice('')}
      onUnavailable={location => {
        rememberHistory(null);
        setPositionNotice(location.path ? '「' + location.path + '」的原差异已失效' : '原提交无法恢复');
      }}/> : status && props && (
      action ? <section className="pwr-review">
        {action === 'commit' ? <CommitReview {...props} key={reviewKey}
          message={view.draft?.message ?? ''}
          originalScope={view.draft?.scope}
          edit={message => remember(current => ({
            ...current, draft: { message, scope: current.draft?.scope ?? stagedScope(status) },
          }))}/> :
          action === 'branch' ? <BranchReview {...props} key={reviewKey} act={act} worktree={() => navigate('worktree')}/> :
          action === 'worktree' ? <WorktreeReview {...props} key={status.version}/> :
          action === 'push' ? <PushReview {...props} key={reviewKey}/> :
          <>
            <h2>{action.op === 'stage' ? '暂存' : action.op === 'unstage' ? '取消暂存' : '切换分支'}</h2>
            <code>{'paths' in action ? action.paths.join('、') : 'name' in action && action.name}</code>
            <Confirm key={reviewKey} {...props} request={action} label="确认"/>
          </>}
      </section> : <>
        {status.changes.length > 0 && (['unstaged', 'staged'] as const).map(side => {
          const staged = side === 'staged';
          const label = staged ? '已暂存' : '未暂存';
          return <section key={side} aria-label={label}>
            <div className="pwr-row"><strong>{label}</strong><small>{groups[side].length} 个文件</small>
            </div>
            <FileRows files={groups[side]} side={side} choice={choice} select={select} act={act} disabled={disabled}/>
          </section>;
        })}
        {!status.changes.length && <p className="pwr-message">没有未提交改动</p>}
        {choice && <FileDiff id={id} status={status} choice={choice}
          key={JSON.stringify([reviewKey, choice.path, choice.side])}
          position={{ anchor: choice.anchor, remember: rememberAnchor, unavailable: lostFile }}/>}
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
