import { WorkRepository } from './WorkRepository';
import { canOpenWorkRepository } from '../work-repository-guard';
import { WorkFileList } from './WorkFileList';
import { latestTurnStart } from './work-turn-files';
import { htmlPath } from './work-preview-model';
import { TeamProgress } from './TeamProgress';
import { WorkPlanDocument } from './WorkPlanDocument';
import { planOf, stepStatus, toolName, toolStatus } from './progress';
import { ShellJobs } from './ShellJobs';
import { ActivityList } from './ActivityList';
import { ActivityFile } from './WorkActivity';
import { FileDelta } from './Changes';
import { WorkbenchDiff, type DiffLayout, type DiffScope } from './WorkbenchDiff';
import { isAppliedFileChange, isPriorWorkspaceMessage } from './workbench-diff-model';
import { Icon } from '../../renderer/Icons';
import { ProjectTree, type TreeState } from './ProjectTree';
import { workspaceViews } from './workspace-tabs';
import { FilePreview } from './FilePreview';
import type { CodeReference } from './code-references';
import { ImageCard } from './DisplayCards';
import { workImagePath, workFileError } from './work-file-preview';
import { WorkTable } from './ChatTable';
import { DocumentPreview } from './DocumentPreview';
import type { FileSpot } from './ProjectMatches';
import type { DesktopPreferences } from '../preferences';
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { documentPreviewKind, type Message, type Session, type View } from '../shared';
import './workbench.css';

export interface WorkbenchSelection {
  url?: string;
  path?: string;
  messageId?: string;
  turnId?: string;
  tab?: 'files' | 'changes' | 'activity' | 'delivery' | 'browser' | 'render' | 'checks' | 'plan' | 'table' | 'jobs' | 'repository';
  tableKey?: string;
  previewPath?: string;
  line?: number;
}
export interface ReadingState {
  directoryHasFiles?: boolean;
  projectFiles?: boolean;
  collapsedChanges?: string[];
  overviewCollapsed?: string[];
  changeScope?: DiffScope;
  changeLayout?: DiffLayout;
  changeTree?: boolean;
  scrollTop?: number;
  dir?: string;
  diff?: boolean;
  source?: boolean;
  url?: string;
  page?: { finalUrl: string; title: string; text: string; truncated: boolean };
}
export interface WorkbenchProps {
  spot?: FileSpot;
  memory: ReadingState;
  tree: TreeState;
  prefs: DesktopPreferences;
  navigate: (selection?: WorkbenchSelection, replace?: boolean) => void;
  view: View;
  selection?: WorkbenchSelection;
  onClose?: () => void;
  onPlanBack?: () => void;
  studio?: {
    openTerminal: () => void;
    terminalHidden: boolean;
    preview: (path: string) => void;
    quoteCode?: (item: CodeReference) => void;
  };
  sessions?: Session[];
  onSelectSession?: (id: string) => void;
  onLocate?: (messageId: string) => void;
  onMemoryChange?: () => void;
  onContentChange?: () => void;
}
type Tab = NonNullable<WorkbenchSelection['tab']>;
type OverviewKey = 'environment' | 'progress' | 'subagents';
const failedPlanOutcomes = new Set(['interrupted', 'aborted', 'failed', 'error']);

/** Only a settled, successful plan from the latest turn counts as current progress. */
function latestTurnPlan(messages: Message[]) {
  const start = latestTurnStart(messages);
  for (let i = messages.length - 1; i >= start; i--) {
    const message = messages[i];
    if (message.role === 'user' || message.error || message.running || message.priorWorkspace) continue;
    if (message.outcome && failedPlanOutcomes.has(message.outcome)) continue;
    if (toolStatus(message) !== '已完成') continue;
    if (message.tool !== 'update_plan' && !message.planSteps?.length && !message.steps?.length) continue;
    const steps = planOf(message);
    if (steps.length) return steps;
    // A settled update_plan with no steps is an explicit reset, not a reason to resurrect an older plan.
    if (message.tool === 'update_plan') return [];
  }
  return [];
}

/** Session-scoped workspace; historical previews are keyed by message ID, not basename. */
export function Workbench({
  spot,
  view,
  selection,
  memory,
  tree,
  prefs,
  navigate,
  onClose,
  onPlanBack,
  studio,
  onLocate,
  onMemoryChange,
  onContentChange,
  sessions = [],
  onSelectSession,
}: WorkbenchProps) {
  const id = view.session.id;
  const [treeOpen, setTree] = useState(tree.visible);
  useLayoutEffect(() => setTree(tree.visible), [tree, tree.visible]);
  const toggleTree = () => {
    tree.visible = !treeOpen;
    setTree(!treeOpen);
    onMemoryChange?.();
  };
  const [folded, setFolded] = useState(memory.collapsedChanges ?? []);
  const [changeScope, setChangeScope] = useState<DiffScope>(memory.changeScope ?? 'latest');
  const [changeLayout, setChangeLayout] = useState<DiffLayout>(memory.changeLayout ?? 'unified');
  const [changeTree, setChangeTree] = useState(memory.changeTree ?? false);
  function fold(ids: string[]) {
    memory.collapsedChanges = ids;
    setFolded(ids);
    onMemoryChange?.();
  }
  // Overview sections live in session-scoped ReadingState, so switching sessions
  // keeps each session's fold state and expanded workbench reading is untouched.
  const overviewFolded = memory.overviewCollapsed ?? [];
  const [, refreshOverview] = useState(0);
  const overviewOpen = (key: OverviewKey) => !overviewFolded.includes(key);
  function toggleOverview(key: OverviewKey) {
    memory.overviewCollapsed = overviewFolded.includes(key)
      ? overviewFolded.filter((item) => item !== key)
      : [...overviewFolded, key];
    onMemoryChange?.();
    refreshOverview((value) => value + 1);
  }

  // The owning tab binds source, path and message version together. Mounting
  // another tab can never briefly show this file under a different version.
  const tab: Tab = selection?.tab ?? 'files',
    expanded = !!selection;
  const path = selection?.path ?? '',
    version = selection?.messageId ?? '';
  const [dir, setDir] = useState(memory.dir ?? '');
  const [projectFiles, setProjectFiles] = useState(memory.projectFiles ?? false);
  const [listing, setListing] = useState(false);
  const [files, setFiles] = useState<string[]>([]);
  const [disk, setDisk] = useState('');
  const workspace = studio?.quoteCode ? view.session.workspace : undefined;
  const [fileRead, setFileRead] = useState<{ id: string; workspace?: string; path: string; hash?: string }>();
  const revision = fileRead && fileRead.id === id && fileRead.workspace === workspace && fileRead.path === path
    ? fileRead.hash : undefined;
  // A new result must verify disk contents. Leaving search keeps the current preview mounted.
  const [loadSpot, setLoadSpot] = useState(spot);
  const body = useRef<HTMLDivElement>(null);
  const [showDiff, setShowDiff] = useState(memory.diff ?? false);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(!!path && !version);
  const [url, setUrl] = useState(memory.url ?? selection?.url ?? '');
  const [page, setPage] = useState(memory.page);
  const [webLoading, setWebLoading] = useState(false);
  const [webError, setWebError] = useState('');
  const webRequest = useRef(0);
  const changes = useMemo(() => view.messages.filter(isAppliedFileChange), [view.messages]);
  // A receipt from the previous working directory is a read-only content snapshot;
  // its relative path must never be resolved against the current workspace.
  const priorSnapshot = useMemo(
    () => (version ? view.messages.find((m) => m.id === version && isPriorWorkspaceMessage(m)) : undefined),
    [version, view.messages],
  );
  // Only current workspace files use the structured preview; frozen versions,
  // prior-workspace snapshots and ordinary text files keep the existing path.
  const isImage = workImagePath(path, version);
  const documentPath = path && !version && documentPreviewKind(path) ? path : undefined;
  // Current-project diffs must not include receipts from the previous directory.
  const diffMessages = useMemo(
    () =>
      view.messages.some((m) => m.role === 'tool' && isPriorWorkspaceMessage(m))
        ? view.messages.filter((m) => !(m.role === 'tool' && isPriorWorkspaceMessage(m)))
        : view.messages,
    [view.messages],
  );
  const latestSteps = useMemo(() => latestTurnPlan(view.messages), [view.messages]);
  const completed = latestSteps.filter((step) => step.status === 'completed').length;
  const runningTerminals = useMemo(
    () => view.messages.filter((message) => message.tool === 'run_shell' && message.running),
    [view.messages],
  );
  const childIds = useMemo(
    () =>
      new Set(
        view.messages.flatMap((m) => {
          if (m.error || m.running || !['spawn_agent', 'wait_agent'].includes(m.tool || '')) return [];
          try {
            const value = JSON.parse(m.text);
            return typeof value?.id === 'string' ? [value.id] : [];
          } catch {
            return [];
          }
        }),
      ),
    [view.messages],
  );
  const children = useMemo(() => {
    const byParent = new Map<string, Session[]>();
    for (const session of sessions) {
      if (!session.parentId || session.archived || !session.isChild) continue;
      let group = byParent.get(session.parentId);
      if (!group) byParent.set(session.parentId, (group = []));
      group.push(session);
    }
    const seen = new Set([id]);
    const tree: { child: Session; depth: number }[] = [];
    const visit = (parent: string, depth: number) => {
      if (depth > 2) return;
      for (const child of byParent.get(parent) ?? []) {
        if (seen.has(child.id) || (!depth && !childIds.has(child.id))) continue;
        seen.add(child.id);
        tree.push({ child, depth });
        visit(child.id, depth + 1);
      }
    };
    visit(id, 0);
    return tree;
  }, [sessions, id, childIds]);
  const activity = useMemo(
    () => view.messages.filter((m) => m.role === 'tool' || m.steps?.length),
    [view.messages],
  );
  const sources = useMemo(
    () =>
      Array.from(
        new Map(
          view.messages.flatMap((m) => (m.sources ?? []).map((s) => [s.url, { ...s, key: s.url }] as const)),
        ).values(),
      ),
    [view.messages],
  );
  useLayoutEffect(() => {
    const element = body.current;
    if (!element) return;
    if (memory.scrollTop) element.scrollTop = memory.scrollTop;
    return () => {
      memory.scrollTop = element.scrollTop;
    };
  }, [memory]);
  useEffect(() => {
    if (selection?.url && !memory.page) void preview(selection.url);
    return () => {
      webRequest.current++;
    };
  }, []);
  useEffect(() => {
    memory.dir = dir;
    const webChanged = !!memory.url !== !!url || memory.page?.title !== page?.title;
    memory.url = url;
    memory.page = page;
    if (webChanged) onContentChange?.();
    onMemoryChange?.();
  }, [memory, dir, url, page, onMemoryChange, onContentChange]);
  useEffect(() => {
    if (!expanded || tab !== 'files' || path || !projectFiles) return;
    let live = true;
    setListing(true);
    setFiles([]);
    setError('');
    window.friendPi
      .list(id, dir)
      .then((x) => {
        if (live) {
          setFiles(x);
          const hasFiles = x.length > 0 || !!dir;
          if (memory.directoryHasFiles !== hasFiles) {
            memory.directoryHasFiles = hasFiles;
            onContentChange?.();
          }
          setError('');
        }
      })
      .catch((e) => {
        if (live) setError(workFileError(e, 'directory'));
      })
      .finally(() => { if (live) setListing(false); });
    return () => {
      live = false;
    };
  }, [id, dir, expanded, tab, path, projectFiles, memory, onContentChange, changes.at(-1)?.id]);
  useLayoutEffect(() => {
    if (spot && spot !== loadSpot) {
      setLoading(true);
      setLoadSpot(spot);
    }
  }, [spot, loadSpot]);
  useEffect(() => {
    if (!path || version || documentPath || isImage) return;
    let live = true;
    setLoading(true);
    setError('');
    window.friendPi
      .read(id, path, workspace)
      .then((result) => {
        if (live) {
          setDisk(result.text);
          setFileRead({ id, workspace, path: result.path, hash: result.hash });
        }
      })
      .catch((e) => {
        if (live) {
          setDisk('');
          setFileRead(undefined);
          setError(workFileError(e));
        }
      })
      .finally(() => {
        if (live) setLoading(false);
      });
    return () => {
      live = false;
    };
  }, [id, workspace, path, version, documentPath, isImage, changes.at(-1)?.id, loadSpot]);
  // Wait for asynchronous content before restoring the previous reading position.
  useLayoutEffect(() => {
    if (!loading && body.current && memory.scrollTop) body.current.scrollTop = memory.scrollTop;
  }, [loading, files, memory]);
  const open = (target: string) => window.friendPi.open(id, target).catch(() =>
    setError('无法打开此项，请检查位置和访问权限。'));
  const preview = async (target: string) => {
    const request = ++webRequest.current;
    setUrl(target);
    setWebLoading(true);
    setWebError('');
    setPage(undefined);
    try {
      const result = await window.friendPi.browserFetch(id, target);
      if (request === webRequest.current) {
        setPage(result);
        setUrl(result.finalUrl);
      }
    } catch (e) {
      if (request === webRequest.current) setWebError(String(e));
    } finally {
      if (request === webRequest.current) setWebLoading(false);
    }
  };
  const follow = async (target: string) => {
    setError('');
    try {
      if ((await window.friendPi.browserFollow(id, target)) === 'preview')
        navigate({ tab: 'browser', url: target });
    } catch (e) {
      setError(String(e));
    }
  };
  const selectFile = (path: string, messageId?: string) => navigate({ tab: 'files', path, messageId });
  const openProjectFile = (path: string) => {
    if (studio && htmlPath(path)) studio.preview(path);
    else selectFile(path);
  };
  const versions = changes.filter((m) => m.file === path);
  const latestHash = versions.at(-1)?.afterHash;
  const selectedVersion = versions.find((m) => m.id === version);
  const content = version ? selectedVersion?.after : disk;
  const showTab = (next: Tab) => navigate({ tab: next });
  const branch = view.session.branch;
  const repositoryAvailable = canOpenWorkRepository(view.session);
  const environmentLabel = prefs.displayMode === 'daily' ? '任务资料' : '环境信息';
  const locationButton = (
    <button
      className="pwb-location"
      title={'查看项目文件 · ' + path}
      aria-label={'查看项目文件 ' + path}
      onClick={() => showTab('files')}
    >
      <Icon name="folder" size={16} />
      <span>{path}</span>
    </button>
  );
  const treeButton = (
    <button
      title={treeOpen ? '隐藏文件树' : '显示文件树'}
      aria-label={treeOpen ? '隐藏文件树' : '显示文件树'}
      aria-pressed={treeOpen}
      onClick={toggleTree}
    >
      <Icon name="sidebar" size={17} />
    </button>
  );
  if (!expanded)
    return (
      <aside className="pi-workbench pwb-compact" aria-label="工作台概览">
        <OverviewGroup
          className="pwb-overview-section"
          id="pwb-overview-environment"
          label={environmentLabel}
          title={environmentLabel}
          open={overviewOpen('environment')}
          onToggle={() => toggleOverview('environment')}
          actions={
            <button
              className="pwb-overview-open"
              onClick={() => showTab(prefs.displayMode === 'daily' ? 'delivery' : 'files')}
            >
              工作台 <Icon name="forward" size={13} />
            </button>
          }
        >
          <div className="pwb-overview-branch">
            {branch || (view.session.temporary ? '临时工作区' : '当前工作区')}
          </div>
          <div className="pwb-overview-links">
            <button onClick={() => showTab('files')}>
              <Icon name="folder" size={16} />
              <span>文件</span>
            </button>
            <button onClick={() => showTab('changes')}>
              <Icon name="changes" size={16} />
              <span>变更</span>
              {changes.length > 0 && <small>{changes.length}</small>}
            </button>
            {repositoryAvailable && (
              <button onClick={() => showTab('repository')}>
                <Icon name="source" size={16} />
                <span>Git</span>
              </button>
            )}
            <button onClick={() => showTab('activity')}>
              <Icon name="plan" size={16} />
              <span>工具与终端输出</span>
            </button>
            <button onClick={() => showTab('delivery')}>
              <Icon name="file" size={16} />
              <span>交付与来源</span>
              {sources.length > 0 && <small>{sources.length}</small>}
            </button>
          </div>
        </OverviewGroup>
        <OverviewGroup
          className="pwb-overview-progress"
          id="pwb-overview-progress"
          label="进度"
          title={
            <>
              进度{latestSteps.length > 0 && ` · ${completed}/${latestSteps.length}`}
              {runningTerminals.length > 0 && ` · 终端 ${runningTerminals.length} 进行中`}
            </>
          }
          open={overviewOpen('progress')}
          onToggle={() => toggleOverview('progress')}
          actions={
            (latestSteps.length > 0 || children.length > 0 || runningTerminals.length > 0) && (
              <button className="pwb-overview-open" onClick={() => showTab('activity')}>
                查看详情 <Icon name="forward" size={13} />
              </button>
            )
          }
        >
          <ShellJobs key={id + view.session.workspace} id={id} openActivity={() => showTab('activity')} />
          {runningTerminals.length > 0 && (
            <p className="pwb-overview-empty">终端任务 {runningTerminals.length} 进行中</p>
          )}
          {latestSteps.length > 0 ? (
            <ul className="pwb-overview-steps">
              <li>
                <progress aria-label="计划进度" value={completed} max={latestSteps.length} />
              </li>
              {latestSteps.map((step) => (
                <li key={step.id} data-state={step.status}>
                  <span aria-label={stepStatus[step.status][1]} title={stepStatus[step.status][1]}>
                    {stepStatus[step.status][0]}
                  </span>
                  {step.text}
                </li>
              ))}
            </ul>
          ) : !view.teamTasks?.length ? (
            <p className="pwb-overview-empty">跟踪较长任务的进度</p>
          ) : null}
          {!!view.teamTasks?.length && <TeamProgress tasks={view.teamTasks} sessions={sessions} />}
        </OverviewGroup>
        {children.length > 0 && (
          <OverviewGroup
            className="pwb-overview-subagents"
            id="pwb-overview-subagents"
            label="Subagents"
            title="Subagents"
            open={overviewOpen('subagents')}
            onToggle={() => toggleOverview('subagents')}
          >
            {children.map(({ child, depth }) => (
              <button
                key={child.id}
                className="pwb-overview-child"
                style={depth ? { paddingInlineStart: 10 + depth * 16 } : undefined}
                title={child.title}
                onClick={() => onSelectSession?.(child.id)}
                disabled={!onSelectSession}
              >
                <span className="pwb-overview-child-name">
                  <Icon name="swarm" size={15} />
                  <span>{child.title}</span>
                  {child.isChild && child.workspace !== view.session.workspace && child.delegationWorktreeName && (
                    <code className="pwb-overview-tree" title={child.delegationWorktreeName}>{child.delegationWorktreeName}</code>
                  )}
                </span>
                <small data-status={child.status}>{statusLabel(child.status)}</small>
              </button>
            ))}
          </OverviewGroup>
        )}
      </aside>
    );
  return (
    <aside className="pi-workbench" aria-label="工作台">
      {onClose && (
        <header className="pwb-header">
          <button className="pwb-back" aria-label="返回概览" title="返回概览" onClick={() => navigate()}>
            <Icon name="back" size={16} />
          </button>
          <nav className="pwb-tabs" aria-label="工作台视图">
            {workspaceViews.filter(([key]) => key !== 'repository' || repositoryAvailable).map(([key, label, icon]) => (
              <button
                key={key}
                title={label}
                aria-label={label}
                aria-pressed={tab === key && !path}
                onClick={() => showTab(key)}
              >
                <Icon name={icon} size={16} />
                <span>{label}</span>
              </button>
            ))}
          </nav>
          <button className="pwb-close" title="关闭工作台" aria-label="关闭工作台" onClick={onClose}>
            <Icon name="workbench" size={18} />
          </button>
        </header>
      )}
      <div className="pwb-content">
        {treeOpen && (path || (studio && tab === 'files')) && !priorSnapshot && (
          <ProjectTree
            id={id}
            current={path}
            select={selectFile}
            revisionId={changes.at(-1)?.id}
            memory={tree}
            onMemoryChange={onMemoryChange}
          />
        )}
        <div
          className={path ? 'pwb-body pwb-document' : 'pwb-body'}
          ref={body}
          onScroll={(event) => {
            memory.scrollTop = event.currentTarget.scrollTop;
            onMemoryChange?.();
          }}
        >
          {tab === 'table' && <WorkTable message={view.messages.find(m => m.id === version)}
            id={selection?.tableKey} back={onPlanBack} />}
          {tab === 'plan' && <WorkPlanDocument key={version} view={view} id={version} back={onPlanBack} />}
          {tab === 'files' && (
            <>
              {!path ? (
                <><div className="file-reading-tools"><strong>文件</strong>{treeButton}</div>
                <WorkFileList view={view} files={files} dir={dir} onDir={setDir} onOpen={openProjectFile}
                  loading={listing} project={projectFiles}
                  onProject={project => {
                    memory.projectFiles = project;
                    setProjectFiles(project);
                    setError('');
                  }} /></>
              ) : priorSnapshot ? (
                <>
                  <div className="pwb-path">
                    <span>原项目快照</span>
                  </div>
                  <div className="pwb-section-title">
                    <span>原项目快照 · {priorSnapshot.file || path}</span>
                  </div>
                  <div className="pwb-browser-note">来自切换前的项目，仅保留内容快照，不对应当前项目文件</div>
                  {priorSnapshot.after !== undefined || priorSnapshot.before !== undefined ? (
                    <pre className="pwb-output">{priorSnapshot.after ?? priorSnapshot.before}</pre>
                  ) : (
                    <Empty text="没有保存可预览的内容快照" />
                  )}
                  {(priorSnapshot.before !== undefined || priorSnapshot.after !== undefined) && (
                    <details>
                      <summary>原项目快照内的变更</summary>
                      <div className="pwb-file-diff">
                        <FileDelta before={priorSnapshot.before} after={priorSnapshot.after ?? ''} />
                      </div>
                    </details>
                  )}
                </>
              ) : (
                <>
                  {(version || versions.length > 0) && (
                    <div className="pwb-version">
                      <select
                        id="pwb-version"
                        aria-label="版本"
                        value={version}
                        onChange={(e) =>
                          navigate({ tab: 'files', path, messageId: e.target.value || undefined }, true)
                        }
                      >
                        <option value="">当前文件</option>
                        {versions.map((m, i) => (
                          <option key={m.id} value={m.id} title={new Date(m.at).toLocaleString()}>
                            {i === versions.length - 1 ? '最新交付' : '历史交付'} · 第 {i + 1} 版
                          </option>
                        ))}
                      </select>
                      {selectedVersion && (
                        <time title={new Date(selectedVersion.at).toLocaleString()}>
                          {new Date(selectedVersion.at).toLocaleString('zh-CN', {
                            month: '2-digit',
                            day: '2-digit',
                            hour: '2-digit',
                            minute: '2-digit',
                            hour12: false,
                          })}
                        </time>
                      )}
                      {selectedVersion?.after !== undefined && (
                        <button
                          className="pwb-show-diff"
                          aria-expanded={showDiff}
                          onClick={() => {
                            memory.diff = !showDiff;
                            setShowDiff(!showDiff);
                            onMemoryChange?.();
                          }}
                        >
                          {showDiff ? '收起本轮变更' : '查看本轮变更'} <Icon name="changes" size={15} />
                        </button>
                      )}
                    </div>
                  )}
                  {showDiff && selectedVersion?.after !== undefined && (
                    <div className="pwb-file-diff">
                      <FileDelta before={selectedVersion.before} after={selectedVersion.after} />
                    </div>
                  )}
                  {isImage ? (
                    <>
                      <div className="file-reading-tools">{locationButton}{treeButton}</div>
                      <ImageCard key={JSON.stringify([id, path, versions.at(-1)?.id])} id={id} path={path} />
                    </>
                  ) : documentPath ? (
                    <DocumentPreview
                      sessionId={id}
                      path={documentPath}
                      location={locationButton}
                      treeButton={treeButton}
                    />
                  ) : loading ? (
                    <Empty text="正在读取文件…" />
                  ) : content === undefined ? (
                    <Empty text="该版本没有可预览的内容" />
                  ) : error && !content ? null : (
                    <FilePreview
                      codeSource={!version && workspace && revision && studio?.quoteCode
                        ? { owner: id, workspace, revision, add: studio.quoteCode } : undefined}
                      issueLine={selection?.line}
                      spot={spot && revision === spot.hash ? spot : undefined}
                      staleMatch={!!spot && revision !== spot.hash}
                      version={version}
                      sessionId={id}
                      path={path}
                      text={content}
                      prefs={prefs}
                      className="pwb-code"
                      location={locationButton}
                      reveal={() => void open(path)}
                      treeButton={<>
                        {studio && !version && htmlPath(path) &&
                          <button className="pwb-link" onClick={() => studio.preview(path)}>
                            网页效果
                          </button>}
                        {treeButton}
                      </>}
                      memory={memory}
                      onMemoryChange={onMemoryChange}
                    />
                  )}
                </>
              )}
            </>
          )}
          {tab === 'changes' && (
            <WorkbenchDiff
              messages={diffMessages}
              scope={changeScope}
              turnId={selection?.turnId}
              onSessionChanges={() => navigate({ tab: 'changes' })}
              layout={changeLayout}
              treeOpen={changeTree}
              onScope={(scope) => {
                memory.changeScope = scope;
                setChangeScope(scope);
              }}
              onLayout={(layout) => {
                memory.changeLayout = layout;
                setChangeLayout(layout);
              }}
              onTree={() => {
                memory.changeTree = !changeTree;
                setChangeTree(!changeTree);
              }}
              folded={folded}
              onFold={fold}
              onOriginal={selectFile}
              onPreview={studio?.preview}
              onSelect={(path, messageId, line) => navigate({tab: 'files', path, messageId, line})}
            />
          )}
          {tab === 'repository' && (repositoryAvailable ? (
            <WorkRepository
              key={JSON.stringify([id, view.session.workspace])}
              sessionId={id}
              workspace={view.session.workspace!}
              revision={view.session.status + ':' + (changes.at(-1)?.id ?? '')}
            />
          ) : <Empty text="此会话无法打开 Git 仓库" />)}
          {tab === 'jobs' && (
            <div className="desk-jobs">
              <header><strong>会话终端</strong>
                {studio && <button className="pwb-link" onClick={studio.openTerminal}>
                  {studio.terminalHidden ? '恢复交互终端' : '打开交互终端'}
                </button>}
              </header>
              <ShellJobs key={id + view.session.workspace} id={id} />
              {activity.filter(m => m.tool === 'run_shell' && !m.priorWorkspace).reverse().map(m =>
                <details key={m.id} className="desk-job">
                  <summary>{m.command || '终端命令'} · {toolStatus(m, view.pending)}</summary>
                  <pre>{m.text || '暂无输出'}</pre>
                  {onLocate && <button onClick={() => onLocate(m.id)}>定位会话</button>}
                </details>)}
              {!activity.some(m => m.tool === 'run_shell' && !m.priorWorkspace) &&
                <div className="pwb-empty">当前会话没有终端记录</div>}
            </div>
          )}
          {tab === 'activity' && <ShellJobs key={id + view.session.workspace} id={id} />}
          {tab === 'activity' && (
            <ActivityList
              key={id}
              view={view}
              messages={activity}
              pending={view.pending}
              onStop={() => void window.friendPi.act({ type: 'stop', id }).catch(() => undefined)}
              onLocate={onLocate}
              render={(m) => (
                <Activity
                  message={m}
                  pending={view.pending}
                  sessions={sessions}
                  parentId={id}
                  onSelectSession={onSelectSession}
                  onLocate={onLocate}
                  selectFile={selectFile}
                />
              )}
            />
          )}
          {tab === 'delivery' && (
            <>
              <div className="pwb-section-title">交付文件</div>
              {changes.length ? (
                Array.from(new Set(changes.map((m) => m.file!))).map((p) => (
                  <button className="pwb-row" key={p} onClick={() => selectFile(p)}>
                    <span className="pwb-file-icon">▤</span>
                    <span title={p}>{p}</span>
                    <span className="pwb-chevron">›</span>
                  </button>
                ))
              ) : (
                <Empty text="暂无交付文件" />
              )}
              <div className="pwb-section-title pwb-source-title">来源</div>
              {sources.length ? (
                sources.map((s) => (
                  <button className="pwb-row" key={s.key} onClick={() => void follow(s.url)}>
                    <span className="pwb-file-icon">↗</span>
                    <span title={s.url}>{s.title || s.url}</span>
                    <span className="pwb-chevron">›</span>
                  </button>
                ))
              ) : (
                <Empty text="暂无来源" />
              )}
            </>
          )}
          {tab === 'browser' && (
            <>
              <form
                className="pwb-browser-bar"
                onSubmit={(e) => {
                  e.preventDefault();
                  void preview(url);
                }}
              >
                <input
                  aria-label="网页地址"
                  placeholder="输入公开网页地址"
                  value={url}
                  onChange={(e) => setUrl(e.target.value)}
                />
                <button type="submit" disabled={webLoading || !url}>
                  前往
                </button>
              </form>
              {page && (
                <div className="pwb-browser-title">
                  <div>
                    <strong>{page.title}</strong>
                    <small>{page.finalUrl}</small>
                  </div>
                  <div className="pwb-browser-actions">
                    <button
                      onClick={() =>
                        window.friendPi.browserOpen(id, page.finalUrl).catch((e) => setWebError(String(e)))
                      }
                    >
                      内置浏览器打开
                    </button>
                    <button onClick={() => open(page.finalUrl)}>系统浏览器 ↗</button>
                  </div>
                </div>
              )}
              {webLoading ? (
                <Empty text="正在读取网页…" />
              ) : webError ? (
                <div className="pwb-error" role="alert">
                  {webError}
                </div>
              ) : page ? (
                <>
                  <div className="pwb-browser-note">网页正文快照{page.truncated ? ' · 内容已截断' : ''}</div>
                  <article className="pwb-web-text">{page.text || '网页没有可读取的正文'}</article>
                </>
              ) : (
                <Empty text="从来源打开网页，或输入公开链接" />
              )}
            </>
          )}
          {error && (
            <div className="pwb-error" role="alert">
              {error}
            </div>
          )}
        </div>
      </div>
      {studio && tab === 'files' && path && !priorSnapshot && !version && !loading && !error && !documentPath && !isImage &&
        <footer className="desk-footer">
          <span>{latestHash && revision ? latestHash === revision ? '已保存' : '磁盘文件已变化' : '当前文件 · 只读'}</span>
          {versions.length > 0 && <button onClick={() => showTab('changes')}>查看变更 <Icon name="forward" size={13} /></button>}
        </footer>}
    </aside>
  );
}
function OverviewGroup({
  className,
  id,
  label,
  title,
  open,
  onToggle,
  actions,
  children,
}: {
  className?: string;
  id: string;
  label: string;
  title: ReactNode;
  open: boolean;
  onToggle: () => void;
  actions?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section
      className={className ? `pwb-overview-group ${className}` : 'pwb-overview-group'}
      aria-label={label}
    >
      <div className="pwb-overview-heading">
        <strong>{title}</strong>
        <div className="pwb-overview-actions">
          {actions}
          <button
            className="pwb-overview-toggle"
            type="button"
            aria-expanded={open}
            aria-controls={id}
            aria-label={label}
            title={`${open ? '收起' : '展开'}${label}`}
            onClick={onToggle}
          >
            <span className="pwb-overview-chevron" aria-hidden="true" />
          </button>
        </div>
      </div>
      <div className="pwb-overview-body" id={id} hidden={!open}>
        {children}
      </div>
    </section>
  );
}
function statusLabel(status: Session['status']) {
  return (
    {
      idle: '空闲',
      starting: '启动中',
      running: '进行中',
      waiting: '等待中',
      interrupted: '已中断',
      failed: '失败',
    } as const
  )[status];
}
function Empty({ text }: { text: string }) {
  return <div className="pwb-empty">{text}</div>;
}
function Activity({
  message: m,
  pending,
  sessions,
  parentId,
  onSelectSession,
  onLocate,
  selectFile,
}: {
  message: Message;
  pending: View['pending'];
  sessions: Session[];
  parentId: string;
  onSelectSession?: (id: string) => void;
  onLocate?: (id: string) => void;
  selectFile: (path: string, messageId?: string) => void;
}) {
  let result: { id?: unknown; title?: unknown; status?: unknown; summary?: unknown } | undefined;
  if (!m.error && !m.running && (m.tool === 'spawn_agent' || m.tool === 'wait_agent')) {
    try {
      const parsed: unknown = JSON.parse(m.text);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) result = parsed;
    } catch {
      /* Keep the original tool output. */
    }
  }
  const child =
    typeof result?.id === 'string'
      ? sessions.find((s) => s.id === result?.id && s.parentId === parentId)
      : undefined;
  return (
    <article className="pwb-card" id={`pwb-message-${m.id}`}>
      {result && typeof result.id === 'string' ? (
        <>
          <div className="pwb-card-title">
            <strong>{typeof result.title === 'string' ? result.title : '子任务'}</strong>
            <span>{child?.status || (typeof result.status === 'string' ? result.status : '状态未知')}</span>
          </div>
          {typeof result.summary === 'string' && <p className="pwb-child-summary">{result.summary}</p>}
          {child && onSelectSession && (
            <button className="pwb-child-open" onClick={() => onSelectSession(child.id)}>
              打开子任务 ›
            </button>
          )}
          <details>
            <summary>原始工具结果</summary>
            <pre className="pwb-output">{m.text}</pre>
          </details>
        </>
      ) : (
        <>
          <div className="pwb-card-title">
            <strong>{toolName(m.tool)}</strong>
            <span>{toolStatus(m, pending)}</span>
          </div>
          {m.file && <ActivityFile row={m} />}
          {m.error && m.targetPath && <div className="pwb-failed-path">{m.targetPath}</div>}
          {planOf(m).map((step) => (
            <div className="pwb-step" key={step.id} data-state={step.status}>
              <span title={stepStatus[step.status][1]}>{stepStatus[step.status][0]}</span> {step.text}
            </div>
          ))}
          {m.text && (
            <details>
              <summary>技术详情</summary>
              <pre className="pwb-output">{m.text}</pre>
            </details>
          )}
        </>
      )}
      <div className="wr-file-links">
        {onLocate && (
          <button type="button" onClick={() => onLocate(m.id)}>
            定位会话
          </button>
        )}
        {m.file && !m.error && (m.applied || m.after === undefined) && (
          <button
            type="button"
            onClick={() => selectFile(m.file!, isPriorWorkspaceMessage(m) ? m.id : undefined)}
          >
            {isPriorWorkspaceMessage(m) ? '原项目快照' : '查看文件 ↗'}
          </button>
        )}
      </div>
    </article>
  );
}
export default Workbench;
