import { useState } from 'react';
import type {
  WorkGitBranch, WorkGitChange, WorkGitHook, WorkGitStatus, WorkGitWriteRequest,
} from '../work-git-contract';
import { Icon } from '../../renderer/Icons';
import { GitIcon } from './GitIcon';
import { CommitDiff, CommitList, FileDiff, gitError, ReadState, useRepositoryRead } from './RepositoryDiff';
import {
  groupChanges, pushRequest, relevantHooks, reviewedWrite, stageFile, type FileChoice, type FileSide,
} from './work-repository-model';
import { stagedChange, stagedScope, type StagedScope } from './work-repository-memory';

export type Repository = { status: WorkGitStatus; branches: WorkGitBranch[]; remotes: string[] };
export type ReviewProps = {
  id: string;
  repository: Repository;
  disabled: boolean;
  attempt?: number;
  cancel: () => void;
  write: (request: WorkGitWriteRequest, open?: boolean) => void;
};
type ConfirmProps = ReviewProps & {
  request: WorkGitWriteRequest; label: string; hint?: string; open?: boolean; invalid?: boolean;
};

export function Confirm(props: ConfirmProps) {
  // Hook permission belongs to this review, including its exact target and content.
  return <Confirmation key={JSON.stringify([props.attempt, props.request, props.open])} {...props}/>;
}

function Confirmation({ repository: { status }, request, disabled, write, cancel, label, hint, open, invalid }: ConfirmProps) {
  const [allowed, setAllowed] = useState<WorkGitHook[]>([]);
  const hooks = relevantHooks(status, request);
  const reviewed = reviewedWrite(status, request, allowed);
  return <>
    {hooks.length > 0 && <div className="pwr-note">
      {hooks.map(hook => <div key={hook.name} className="pwr-hook">
        <label><input type="checkbox" checked={allowed.includes(hook)} disabled={disabled || !hook.script}
          onChange={e => setAllowed(e.target.checked ? [...allowed, hook] : allowed.filter(h => h !== hook))}/>
          仅本次允许运行 {hook.name}</label>
        {hook.script ? <details><summary>查看脚本</summary><pre tabIndex={0}>{hook.script}</pre></details>
          : <p>无法预览脚本，请在终端核对后操作。</p>}
      </div>)}
      <p>脚本可能修改文件或访问网络。</p>
    </div>}
    <footer className="pwr-actions">
      <small>{hint}</small>
      <button className="pwr-button" onClick={cancel} disabled={disabled}>{request.op === 'commit' ? '返回' : '取消'}</button>
      <button className="pwr-button pwr-primary" disabled={disabled || invalid || !reviewed}
        onClick={() => { if (reviewed) write(reviewed, open); }}>{label}</button>
    </footer>
  </>;
}

export function FileRows({ files, side, choice, select, act, disabled }: {
  files: WorkGitChange[]; side: FileSide; choice?: FileChoice; select: (choice?: FileChoice) => void;
  act?: (request: WorkGitWriteRequest) => void; disabled: boolean;
}) {
  const action = side === 'staged' ? '取消暂存' : '暂存';
  return <>{files.map(file => {
    const selected = file.path === choice?.path && side === choice.side;
    const stat = file[side];
    const change = side === 'staged' ? file.index : file.worktree;
    return <div key={file.path} className="pwr-file" data-selected={selected}>
      <button className="pwr-name" aria-pressed={selected} disabled={disabled}
        onClick={() => select(selected ? undefined : { path: file.path, side })}>
        <Icon name="file" size={16}/>
        <span>{file.sourcePath && change === 'R' ? file.sourcePath + ' → ' : ''}{file.path}</span>
        {file.kind === 'untracked' ? <small>未跟踪</small> : file.kind === 'unmerged' ? <small>冲突</small> :
          change === 'D' ? <small>已删除</small> : change === 'A' ? <small>新增</small> : null}
        {stat && <span className="pwr-count"><span>+{stat.added}</span> <span>−{stat.deleted}</span></span>}
      </button>
      {act && <button className="pwr-link" disabled={disabled} aria-label={action + ' ' + file.path}
        onClick={() => act(stageFile(file, side))}>{action}</button>}
    </div>;
  })}</>;
}

export function CommitReview(props: ReviewProps & {
  message: string; edit: (value: string) => void; originalScope?: StagedScope;
}) {
  const { repository: { status }, message, edit, disabled, id, originalScope } = props;
  const [choice, select] = useState<FileChoice>();
  const [checking, setChecking] = useState(false);
  const [checked, setChecked] = useState(false);
  const [ready, setReady] = useState(false);
  const { staged, unstaged } = groupChanges(status.changes);
  const conflict = unstaged.some(c => c.kind === 'unmerged');
  const changed = stagedChange(originalScope, stagedScope(status));
  const needsReview = !!changed && !checked;
  function show(next?: FileChoice) {
    setReady(false);
    select(next);
  }
  return <>
    <h2>提交到本机</h2>
    <div className="pwr-row"><strong>已暂存 · {staged.length} 个文件</strong>
      {staged.length > 0 && <button className="pwr-link" disabled={disabled} onClick={() => show(choice ? undefined :
        { side: 'staged', path: staged[0].path })}>{choice ? '收起差异' : '查看差异'}</button>}
    </div>
    <div className="pwr-box"><FileRows files={staged} side="staged" choice={choice} select={show} disabled={disabled}/></div>
    {needsReview && <p role="status" className="pwr-status">
      {changed.added.length > 0 && '新增 ' + changed.added.map(path => '「' + path + '」').join('、')}
      {changed.added.length > 0 && changed.removed.length > 0 && ' · '}
      {changed.removed.length > 0 && '移除 ' + changed.removed.map(path => '「' + path + '」').join('、')}
      {!changed.added.length && !changed.removed.length && '暂存内容已变化'}
    </p>}
    {choice && staged.some(c => c.path === choice.path) &&
      <FileDiff key={JSON.stringify([status.version, choice.path])} id={id} status={status} choice={choice}
        reveal={checking && needsReview} onReady={() => setReady(true)}/>}
    {!!unstaged.length && <p className="pwr-message">未包含的改动 · {unstaged.map(c => c.path).join('、')}</p>}
    {conflict && <p className="pwr-error">请先解决冲突并暂存文件。</p>}
    <label className="pwr-field">提交说明
      <textarea rows={2} maxLength={4000} disabled={disabled} value={message} onChange={e => edit(e.target.value)}/>
    </label>
    {needsReview ? <footer className="pwr-actions">
      <button className="pwr-button" onClick={props.cancel} disabled={disabled}>返回</button>
      {checking && choice
        ? <button className="pwr-button pwr-primary" disabled={disabled || !ready} onClick={() => setChecked(true)}>
          确认暂存范围
        </button>
        : <button className="pwr-button pwr-primary" disabled={disabled || !staged.length} onClick={() => {
          setChecking(true);
          const path = changed.added[0] ?? staged[0].path;
          if (choice?.path !== path) show({ side: 'staged', path });
        }}>核对新差异</button>}
    </footer> : <Confirm {...props} request={{ op: 'commit', message }} invalid={!message.trim() || !staged.length || conflict}
      label={`仅提交已暂存的 ${staged.length} 个文件`}/>}
  </>;
}

export function PushReview(props: ReviewProps) {
  const { repository: { status, remotes } } = props;
  const tracked = remotes.filter(name => status.upstream?.startsWith(name + '/')).sort((a, b) => b.length - a.length)[0];
  const [remote, setRemote] = useState(tracked ?? (remotes.length === 1 ? remotes[0] : ''));
  return <>
    <h2>确认推送</h2>
    {!remotes.length ? <p className="pwr-message">请先配置远程仓库。</p> :
      remotes.length > 1 && <label className="pwr-field">选择远程仓库
        <select value={remote} onChange={e => setRemote(e.target.value)} disabled={props.disabled}>
          <option value="">请选择</option>
          {remotes.map(name => <option key={name}>{name}</option>)}
        </select>
      </label>}
    {remote && status.branch && remotes.includes(remote) &&
      <PushPreview key={remote} {...props} remote={remote} branch={status.branch}/>}
  </>;
}

function PushPreview(props: ReviewProps & { remote: string; branch: string }) {
  const { id, repository: { status }, remote, branch } = props;
  const [hash, setHash] = useState('');
  const { data, error } = useRepositoryRead(id, { op: 'push-preview', remote, branch });
  if (!data) return <ReadState error={error}/>;
  const { preview } = data;
  const request = pushRequest(status, remote, preview);
  if (data.root !== status.root || (!request && preview.commits.length))
    return <ReadState error="推送目标或提交已变化，请返回重新核对。"/>;
  return <>
    <div className="pwr-box">
      <div className="pwr-pair"><small>远程仓库</small><strong>{remote}</strong><code>{preview.url}</code></div>
      <div className="pwr-pair"><small>本机分支</small><code>{branch}</code></div>
      <div className="pwr-pair"><small>远程分支</small><code>{remote}/{branch}</code></div>
    </div>
    {!request ? <p className="pwr-message">没有待推送的提交</p> : <>
      <div className="pwr-row">将发送 {preview.commits.length} 个提交</div>
      <div className="pwr-box pwr-log">
        <CommitList showDiff commits={preview.commits} selected={hash} select={next => setHash(hash === next ? '' : next)}/>
      </div>
      {hash && <CommitDiff key={hash} id={id} hash={hash} root={status.root}/>}
      <p className="pwr-note">确认后会上传所列提交及其所需的历史对象。远程拒绝更新时停止，不会强制覆盖。</p>
      <Confirm {...props} request={request} label={`确认推送 ${preview.commits.length} 个提交`} hint="取消后保留本机提交"/>
    </>}
  </>;
}

export function BranchReview(props: ReviewProps & { worktree: () => void; act: (request: WorkGitWriteRequest) => void }) {
  const { repository: { status, branches }, disabled } = props;
  const [name, setName] = useState('');
  const dirty = status.changes.length > 0;
  const local = branches.filter(b => !b.remote);
  const taken = local.some(b => b.name === name.trim());
  return <>
    <div className="pwr-row"><h2>切换或创建分支</h2>
      <button className="pwr-link" disabled={disabled || !status.head} onClick={props.worktree}>新建工作树</button></div>
    <div className="pwr-box">
      {local.map(b => <div key={b.ref} className="pwr-pair"><GitIcon/><code>{b.name}</code>
        {b.current ? <small className="pwr-green">当前分支</small> :
          b.worktreePath ? <small title={b.worktreePath}>其他工作树占用</small> :
            <button className="pwr-link" disabled={disabled || dirty} aria-label={'切换到 ' + b.name}
              onClick={() => props.act({ op: 'branch-switch', name: b.name })}>切换</button>}
      </div>)}
    </div>
    <label className="pwr-field">新分支名称
      <input value={name} maxLength={240} disabled={disabled || !status.head || dirty} onChange={e => setName(e.target.value)}/>
    </label>
    <p className="pwr-message">{status.head ? `基于 ${status.branch ?? 'HEAD'} · ${status.head.slice(0, 7)} 创建` : '尚无提交'} ·
      {dirty ? ' 请先处理未提交的改动' : ' 工作区干净'}</p>
    {taken && <p className="pwr-error">同名分支已存在，请换一个名称。</p>}
    <p className="pwr-note">切换会更新 {status.root} 目录中的文件。其他使用这个目录的会话也会看到新分支。</p>
    <Confirm {...props} request={{ op: 'branch-create', name: name.trim(), switchTo: true }}
      label="创建并切换" hint="原分支保留" invalid={dirty || !status.head || !name.trim() || taken}/>
  </>;
}

export function WorktreeReview(props: ReviewProps) {
  const { id, repository: { status, branches }, disabled } = props;
  const [source, setSource] = useState('HEAD');
  const [custom, setCustom] = useState('');
  const start = source === 'HEAD' ? status.head ?? '' :
    source === 'custom' ? custom.trim() : branches.find(b => b.ref === source)?.head ?? '';
  const [name, setName] = useState('');
  const [path, setPath] = useState('');
  const [open, setOpen] = useState(true);
  const [picking, setPicking] = useState(false);
  const [error, setError] = useState('');
  const taken = branches.some(b => !b.remote && b.name === name.trim());
  async function choose() {
    setPicking(true);
    setError('');
    try {
      const selected = await window.friendPi.pickWorktreePath(id);
      if (selected) setPath(selected);
    } catch (e) { setError(gitError(e)); }
    finally { setPicking(false); }
  }
  const locked = disabled || picking;
  return <>
    <h2>新建工作树（Worktree）</h2>
    <div className="pwr-box">
      <label className="pwr-pair"><small>起点</small>
        <select aria-label="起始提交" value={source} disabled={locked} onChange={e => setSource(e.target.value)}>
          <option value="HEAD">{status.branch ?? 'HEAD'} · {status.head?.slice(0, 7)}</option>
          {branches.filter(b => !b.current).map(b => <option key={b.ref} value={b.ref}>
            {b.name} · {b.head.slice(0, 7)}
          </option>)}
          <option value="custom">指定提交…</option>
        </select>
      </label>
      {source === 'custom' && <label className="pwr-pair"><small>提交编号</small>
        <input value={custom} onChange={e => setCustom(e.target.value)} disabled={locked}/>
      </label>}
      <label className="pwr-pair"><small>新分支</small>
        <input disabled={locked} value={name} maxLength={240} onChange={e => setName(e.target.value)}/>
      </label>
      <div className="pwr-pair"><small>新目录</small><Icon name="folder" size={16}/>
        <input aria-label="新目录" disabled={locked} value={path} maxLength={4096} placeholder="同级新目录的完整路径"
          onChange={e => { setPath(e.target.value); setError(''); }}/>
        <button className="pwr-link" disabled={locked} onClick={() => void choose()}>选择…</button>
      </div>
    </div>
    {taken && <p className="pwr-error">同名分支已存在，请换一个名称。</p>}
    {error && <ReadState error={error}/>}
    <label className="pwr-choice"><input type="checkbox" disabled={locked} checked={open}
      onChange={e => setOpen(e.target.checked)}/>创建后作为新项目打开</label>
    <p className="pwr-note">新目录从所选提交开始，共用仓库历史。原目录的未提交改动留在原处，当前会话仍属于 {status.root}。</p>
    <Confirm {...props} request={{ op: 'worktree-add', path, from: start, newBranch: name.trim() }}
      open={open} invalid={locked || !name.trim() || !start || !path.trim() || taken}
      label={open ? '创建并打开' : '创建工作树'} hint={open ? '新项目将单独显示在侧栏' : ''}/>
  </>;
}
