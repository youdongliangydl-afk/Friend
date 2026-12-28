import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import type { Action, Session, Task } from '../shared';
import type { ChatScheduleView } from '../chat-schedule';
import {
  organizationKey,
  organize,
  projectName,
  loadOrganization,
  sectionFor,
  type Organization,
  type OrganizationAction,
  type Target,
} from './sidebar-organization';
import { finishProjectMove } from './session-drag';
import './sidebar-organizer.css';

const TEMP_PROJECT = '__forest-temporary__';
const SAVE_ERROR = '本机存储写入失败，分区设置未保存';

type OrganizerData = {
  sessions: Session[];
  schedules?: ChatScheduleView[];
  tasks?: Task[];
  act?: (action: Action) => Promise<unknown>;
};

type FormMode =
  | { kind: 'create'; target?: Target }
  | { kind: 'rename'; id: string }
  | { kind: 'editProject'; project: string };
type Mode =
  | { kind: 'move'; target: Target }
  | FormMode
  | { kind: 'remove'; id: string }
  | { kind: 'projectMenu'; project: string; sessionId: string; anchor: HTMLElement }
  | { kind: 'archiveProject'; project: string }
  | { kind: 'sectionMenu'; id: string; anchor: HTMLElement };

const isForm = (mode: Mode): mode is FormMode =>
  mode.kind === 'create' || mode.kind === 'rename' || mode.kind === 'editProject';
const folderName = (project: string) =>
  project
    .replace(/[\\/]+$/, '')
    .split(/[\\/]/)
    .pop() || project;
const errorMessage = (error: unknown) =>
  error instanceof Error && error.message ? error.message : '操作失败';

function Check() {
  return (
    <svg className="pi-organizer-check" width="14" height="14" viewBox="0 0 16 16" aria-hidden="true">
      <path
        d="m3 8.5 3 3 7-7"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

type ModalProps = {
  label: string;
  anchor?: HTMLElement;
  className?: string;
  onClose: () => void;
  onKeyDown?: (event: KeyboardEvent<HTMLDialogElement>) => void;
  children: ReactNode;
};

function Modal({ label, anchor, className, onClose, onKeyDown, children }: ModalProps) {
  const ref = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (!dialog.open) dialog.showModal();
    if (anchor) {
      const rect = anchor.getBoundingClientRect();
      const { offsetWidth: width, offsetHeight: height } = dialog;
      let top = rect.bottom + 4;
      if (top + height > innerHeight - 8) top = rect.top - height - 4;
      dialog.style.left = Math.max(8, Math.min(rect.left, innerWidth - width - 8)) + 'px';
      dialog.style.top = Math.max(8, Math.min(top, innerHeight - height - 8)) + 'px';
    }
    const cancel = (event: Event) => {
      event.preventDefault();
      onClose();
    };
    dialog.addEventListener('cancel', cancel);
    return () => {
      dialog.removeEventListener('cancel', cancel);
      if (dialog.open) dialog.close();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  return (
    <dialog
      ref={ref}
      aria-label={label}
      className={'pi-organizer-dialog' + (className ? ' ' + className : '')}
      onClick={(event) => {
        if (event.target === ref.current) onClose();
      }}
      onKeyDown={onKeyDown}
    >
      {children}
    </dialog>
  );
}

function menuKeys(event: KeyboardEvent<HTMLDialogElement>) {
  const { key } = event;
  if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(key)) return;
  const buttons = Array.from(
    event.currentTarget.querySelectorAll<HTMLButtonElement>('button:not(:disabled)'),
  );
  if (!buttons.length) return;
  const current =
    document.activeElement instanceof HTMLButtonElement ? buttons.indexOf(document.activeElement) : -1;
  const next =
    key === 'Home'
      ? 0
      : key === 'End'
        ? buttons.length - 1
        : current < 0
          ? 0
          : (current + (key === 'ArrowDown' ? 1 : -1) + buttons.length) % buttons.length;
  buttons[next]?.focus();
  event.preventDefault();
  event.stopPropagation();
}

type ItemProps = {
  children: ReactNode;
  role?: 'menuitem' | 'menuitemcheckbox';
  checked?: boolean;
  danger?: boolean;
  onClick: () => void;
};

function Item({ children, role = 'menuitem', checked, danger, onClick }: ItemProps) {
  return (
    <button
      type="button"
      role={role}
      aria-checked={checked}
      className={'pi-organizer-item' + (danger ? ' is-danger' : '')}
      onClick={onClick}
    >
      {children}
    </button>
  );
}

function ErrorLine({ error }: { error?: string }) {
  return error ? (
    <p role="alert" className="pi-organizer-error">
      {error}
    </p>
  ) : null;
}

const Actions = ({ children }: { children: ReactNode }) => (
  <div className="pi-organizer-actions">{children}</div>
);

export function useSidebarOrganizer(data: OrganizerData = { sessions: [] }) {
  const [boot] = useState(loadOrganization);
  const [state, setState] = useState<Organization>(boot.state);
  const [notice, setNotice] = useState<string | undefined>(boot.notice);
  const [mode, setMode] = useState<Mode>();
  const [name, setName] = useState('');
  const [formError, setFormError] = useState<string>();
  const [archiveSelected, setArchiveSelected] = useState<Set<string>>(new Set());
  const [archiveBusy, setArchiveBusy] = useState(false);
  const [archiveError, setArchiveError] = useState<string>();
  const [archivedIds, setArchivedIds] = useState<Set<string>>(new Set());

  useEffect(() => {
    try {
      localStorage.setItem(organizationKey, JSON.stringify(state));
      setNotice((current) => (current === SAVE_ERROR ? undefined : current));
    } catch {
      setNotice(SAVE_ERROR);
    }
  }, [state]);

  function close() {
    setName('');
    setFormError(undefined);
    setArchiveSelected(new Set());
    setArchiveError(undefined);
    setArchivedIds(new Set());
    setMode(undefined);
  }

  function open(next: Mode, initialName = '') {
    setName(initialName);
    setFormError(undefined);
    setMode(next);
  }

  function change(action: OrganizationAction) {
    try {
      setState(organize(state, action));
      return true;
    } catch (error) {
      setFormError(errorMessage(error));
      return false;
    }
  }

  function apply(action: OrganizationAction) {
    close();
    try {
      setState(organize(state, action));
    } catch (error) {
      setNotice(errorMessage(error));
    }
  }

  function blockedProject(projectPath: string) {
    if (projectPath !== TEMP_PROJECT) return false;
    close();
    setNotice('临时项目不能作为操作目标');
    return true;
  }

  function openMove(target: Target) {
    if ('project' in target && blockedProject(target.project)) return;
    open({ kind: 'move', target });
  }

  function create(target?: Target) {
    open({ kind: 'create', target });
  }

  function openEdit(projectPath: string) {
    if (blockedProject(projectPath)) return;
    open({ kind: 'editProject', project: projectPath }, projectName(state, projectPath));
  }

  function openRename(id: string) {
    open({ kind: 'rename', id }, state.sections.find((item) => item.id === id)?.name ?? '');
  }

  function project(path: string, sessionId: string, anchor: HTMLElement) {
    open({ kind: 'projectMenu', project: path, sessionId, anchor });
  }

  function archiveSkipReason(session: Session): string | undefined {
    if (session.isChild || session.parentId) return '子 Agent 或派生会话';
    if (session.kind !== 'chat') return '子 Agent 或托管任务';
    if (session.taskId || session.managed || session.takeover || session.delegationRoot || session.agent)
      return '子 Agent 或托管任务';
    if (
      data.tasks?.some(
        (task) =>
          task.sessionId === session.id ||
          task.id === session.taskId ||
          task.runs.some((run) => run.sessionId === session.id),
      )
    )
      return '托管任务';
    if (session.status === 'waiting') return '不确定请求';
    if (session.status === 'starting' || session.status === 'running') return '进行中';
    if (session.status !== 'idle') return '状态异常';
    if (session.quota) return '额度暂停';
    if (data.schedules?.some((rule) => rule.sessionId === session.id)) return '有日程';
    return undefined;
  }

  function archivePlan(projectPath: string, archived: Set<string>) {
    const eligible: Session[] = [];
    const skipped: Array<{ title: string; reason: string }> = [];
    for (const session of data.sessions) {
      if (session.workspace !== projectPath || session.temporary) continue;
      if (session.archived || archived.has(session.id)) continue;
      if (session.kind === 'assistant') continue;
      const reason = archiveSkipReason(session);
      if (reason) skipped.push({ title: session.title || '新会话', reason });
      else eligible.push(session);
    }
    return { eligible, skipped };
  }

  function openArchive(projectPath: string) {
    if (blockedProject(projectPath)) return;
    const plan = archivePlan(projectPath, new Set());
    setArchivedIds(new Set());
    setArchiveError(undefined);
    setArchiveBusy(false);
    setArchiveSelected(new Set(plan.eligible.map((session) => session.id)));
    setMode({ kind: 'archiveProject', project: projectPath });
  }

  function toggleArchive(id: string) {
    setArchiveSelected((previous) => {
      const next = new Set(previous);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  async function confirmArchive() {
    if (!mode || mode.kind !== 'archiveProject' || archiveBusy) return;
    const plan = archivePlan(mode.project, archivedIds);
    const targets = plan.eligible.filter((session) => archiveSelected.has(session.id));
    if (!targets.length) return;
    if (!data.act) {
      setArchiveError('当前环境不支持归档会话');
      return;
    }
    const act = data.act;
    setArchiveBusy(true);
    setArchiveError(undefined);
    const done: string[] = [];
    const failed: Array<{ title: string; message: string }> = [];
    for (const session of targets) {
      if (archivedIds.has(session.id) || done.includes(session.id)) continue;
      try {
        await act({ type: 'update', id: session.id, patch: { archived: true } });
        done.push(session.id);
      } catch (error) {
        failed.push({ title: session.title || '新会话', message: errorMessage(error) });
      }
    }
    const nextArchived = new Set(archivedIds);
    for (const id of done) nextArchived.add(id);
    setArchivedIds(nextArchived);
    setArchiveBusy(false);
    if (failed.length === 0) {
      setArchiveSelected(new Set());
      close();
      if (done.length) setNotice(`已归档 ${done.length} 个对话`);
      return;
    }
    setArchiveSelected(new Set(targets.map((session) => session.id).filter((id) => !done.includes(id))));
    setArchiveError(
      `已归档 ${done.length} 个，${failed.length} 个失败。` +
        failed.map((item) => `${item.title}（${item.message}）`).join('、'),
    );
  }

  function section(id: string, anchor: HTMLElement) {
    if (!state.sections.some((item) => item.id === id)) {
      close();
      setNotice('分区不存在或已被删除');
      return;
    }
    open({ kind: 'sectionMenu', id, anchor });
  }

  function submitForm() {
    if (!mode || !isForm(mode)) return;
    const trimmed = name.trim();
    if (mode.kind !== 'editProject' && !trimmed) {
      setFormError('分区名称不能为空');
      return;
    }
    let action: OrganizationAction;
    if (mode.kind === 'create') {
      const id = 'section-' + crypto.randomUUID();
      action = mode.target
        ? { type: 'create', id, name: trimmed, target: mode.target }
        : { type: 'create', id, name: trimmed };
    } else if (mode.kind === 'rename') {
      action = { type: 'rename', id: mode.id, name: trimmed };
    } else {
      action = { type: 'projectName', project: mode.project, name: trimmed };
    }
    if (change(action)) close();
  }

  function moveTo(sectionId?: string) {
    if (!mode || mode.kind !== 'move') return;
    const action: OrganizationAction = sectionId
      ? { type: 'move', target: mode.target, id: sectionId }
      : { type: 'move', target: mode.target };
    if (change(action)) close();
  }

  function togglePin(projectPath: string) {
    if (blockedProject(projectPath)) return;
    try {
      setState(organize(state, { type: 'pin', project: projectPath }));
    } catch (error) {
      close();
      setNotice(errorMessage(error));
    }
  }

  function reveal(sessionId: string) {
    close();
    try {
      void Promise.resolve(window.friendPi.open(sessionId, '.')).catch(() => setNotice('无法在文件夹中显示'));
    } catch {
      setNotice('无法在文件夹中显示');
    }
  }

  async function copyPath(projectPath: string) {
    close();
    try {
      await navigator.clipboard.writeText(projectPath);
      setNotice('已复制工作目录');
    } catch {
      setNotice('复制失败，请手动复制工作目录');
    }
  }

  function renderMode(): ReactNode {
    if (!mode) return null;

    if (mode.kind === 'move') {
      const current = sectionFor(state, mode.target);
      return (
        <Modal key="move" label="移动到分区" onClose={close}>
          <div className="pi-organizer-card">
            <h2>移动到分区</h2>
            {state.sections.length ? (
              <ul className="pi-organizer-list">
                {state.sections.map((item) => (
                  <li key={item.id}>
                    <button
                      type="button"
                      role="menuitemradio"
                      aria-checked={current === item.id}
                      className="pi-organizer-item"
                      onClick={() => moveTo(item.id)}
                    >
                      <span className="pi-organizer-item-name">{item.name}</span>
                      {current === item.id && <Check />}
                    </button>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="pi-organizer-hint">还没有分区</p>
            )}
            <ErrorLine error={formError} />
            <Actions>
              <button type="button" onClick={() => open({ kind: 'create', target: mode.target })}>
                新建分区
              </button>
              {current && (
                <button type="button" onClick={() => moveTo()}>
                  移出分区
                </button>
              )}
              <button type="button" onClick={close}>
                取消
              </button>
            </Actions>
          </div>
        </Modal>
      );
    }

    if (isForm(mode)) {
      const section = mode.kind === 'rename' ? state.sections.find((item) => item.id === mode.id) : undefined;
      const projectPath = mode.kind === 'editProject' ? mode.project : undefined;
      const title = mode.kind === 'create' ? '新建分区' : mode.kind === 'rename' ? '重命名分区' : '编辑项目';
      const field = projectPath ? '项目名称' : '分区名称';
      const key =
        mode.kind === 'rename'
          ? 'rename-' + mode.id
          : mode.kind === 'editProject'
            ? 'edit-' + mode.project
            : 'create';
      return (
        <Modal key={key} label={title} onClose={close}>
          <form
            className="pi-organizer-card"
            onSubmit={(event) => {
              event.preventDefault();
              submitForm();
            }}
          >
            <h2>{title}</h2>
            <label className="pi-organizer-field">
              <span>
                {field}
                {section ? '（' + section.name + '）' : ''}
              </span>
              <input
                autoFocus
                aria-label={field}
                aria-invalid={formError ? true : undefined}
                placeholder={projectPath ? folderName(projectPath) : undefined}
                value={name}
                onChange={(event) => setName(event.target.value)}
              />
            </label>
            {projectPath && <p className="pi-organizer-hint">清空后恢复真实名称</p>}
            {projectPath && (
              <div className="pi-organizer-field">
                <span>真实路径</span>
                <p className="pi-organizer-path">{projectPath}</p>
              </div>
            )}
            <ErrorLine error={formError} />
            <Actions>
              <button type="button" onClick={close}>
                取消
              </button>
              <button type="submit" className="is-primary">
                {mode.kind === 'create' ? '创建' : '保存'}
              </button>
            </Actions>
          </form>
        </Modal>
      );
    }

    if (mode.kind === 'remove') {
      const item = state.sections.find((entry) => entry.id === mode.id);
      return (
        <Modal key={'remove-' + mode.id} label="删除分区" onClose={close}>
          <div className="pi-organizer-card">
            <h2>删除分区</h2>
            <p>确定删除分区「{item?.name ?? '该分区'}」吗？只会解除分组关联，不会删除对话和文件。</p>
            <ErrorLine error={formError} />
            <Actions>
              <button type="button" onClick={close}>
                取消
              </button>
              <button
                type="button"
                className="is-danger"
                onClick={() => {
                  if (change({ type: 'remove', id: mode.id })) close();
                }}
              >
                删除
              </button>
            </Actions>
          </div>
        </Modal>
      );
    }

    if (mode.kind === 'projectMenu') {
      const pinned = state.pinned.includes(mode.project);
      return (
        <Modal
          key={'project-' + mode.project}
          label="项目操作"
          className="pi-organizer-menu"
          anchor={mode.anchor}
          onClose={close}
          onKeyDown={menuKeys}
        >
          <div role="menu" aria-label="项目操作" className="pi-organizer-menu-list">
            <div className="pi-organizer-menu-title">{projectName(state, mode.project)}</div>
            <Item onClick={() => openEdit(mode.project)}>编辑项目</Item>
            <Item role="menuitemcheckbox" checked={pinned} onClick={() => togglePin(mode.project)}>
              <span className="pi-organizer-item-name">{pinned ? '取消置顶' : '置顶'}</span>
              {pinned && <Check />}
            </Item>
            <Item onClick={() => openMove({ project: mode.project })}>移动到分区</Item>
            <Item onClick={() => openArchive(mode.project)}>归档对话</Item>
            <Item onClick={() => reveal(mode.sessionId)}>在文件夹中显示</Item>
            <Item onClick={() => void copyPath(mode.project)}>复制工作目录</Item>
          </div>
        </Modal>
      );
    }

    if (mode.kind === 'archiveProject') {
      const plan = archivePlan(mode.project, archivedIds);
      const chosen = plan.eligible.filter((session) => archiveSelected.has(session.id));
      const allSelected = plan.eligible.length > 0 && chosen.length === plan.eligible.length;
      const reasonCounts = new Map<string, number>();
      for (const entry of plan.skipped) {
        reasonCounts.set(entry.reason, (reasonCounts.get(entry.reason) ?? 0) + 1);
      }
      const skippedSummary = [...reasonCounts.entries()]
        .map(([reason, count]) => `${reason} ${count}`)
        .join('、');
      return (
        <Modal
          key={'archive-' + mode.project}
          label="归档对话"
          onClose={() => {
            if (!archiveBusy) close();
          }}
        >
          <div className="pi-organizer-card pi-archive-card">
            <h2>归档对话</h2>
            <p className="pi-organizer-hint">
              将归档项目「{projectName(state, mode.project)}」中符合条件的独立对话，不会删除项目或文件。
            </p>
            {plan.eligible.length > 0 ? (
              <>
                <div className="pi-archive-toolbar">
                  <button
                    type="button"
                    disabled={archiveBusy}
                    onClick={() =>
                      setArchiveSelected(
                        allSelected ? new Set() : new Set(plan.eligible.map((session) => session.id)),
                      )
                    }
                  >
                    {allSelected ? '取消全选' : '全选'}
                  </button>
                  <span className="pi-organizer-hint">
                    共 {plan.eligible.length} 个可归档 · 已选 {chosen.length} 个
                  </span>
                </div>
                <ul className="pi-organizer-list pi-archive-list" aria-label="可归档对话">
                  {plan.eligible.map((session) => (
                    <li key={session.id}>
                      <label className="pi-archive-option">
                        <input
                          type="checkbox"
                          checked={archiveSelected.has(session.id)}
                          disabled={archiveBusy}
                          onChange={() => toggleArchive(session.id)}
                        />
                        <span className="pi-organizer-item-name">{session.title || '新会话'}</span>
                      </label>
                    </li>
                  ))}
                </ul>
              </>
            ) : (
              <p className="pi-organizer-hint">没有符合条件的独立对话</p>
            )}
            {plan.skipped.length > 0 && (
              <p className="pi-organizer-hint pi-archive-skipped" aria-label="已跳过的会话">
                已跳过 {plan.skipped.length} 个{skippedSummary ? '（' + skippedSummary + '）' : ''}
              </p>
            )}
            <ErrorLine error={archiveError} />
            <Actions>
              <button type="button" disabled={archiveBusy} onClick={close}>
                取消
              </button>
              <button
                type="button"
                className="is-primary"
                disabled={archiveBusy || chosen.length === 0}
                onClick={() => void confirmArchive()}
              >
                确认归档
              </button>
            </Actions>
          </div>
        </Modal>
      );
    }

    const item = state.sections.find((entry) => entry.id === mode.id);
    return (
      <Modal
        key={'section-' + mode.id}
        label="分区操作"
        className="pi-organizer-menu"
        anchor={mode.anchor}
        onClose={close}
        onKeyDown={menuKeys}
      >
        <div role="menu" aria-label="分区操作" className="pi-organizer-menu-list">
          <div className="pi-organizer-menu-title">{item?.name ?? '分区'}</div>
          <Item onClick={() => openRename(mode.id)}>重命名分区</Item>
          <Item onClick={() => apply({ type: 'reorder', id: mode.id, direction: -1 })}>上移</Item>
          <Item onClick={() => apply({ type: 'reorder', id: mode.id, direction: 1 })}>下移</Item>
          <Item danger onClick={() => open({ kind: 'remove', id: mode.id })}>
            删除分区
          </Item>
        </div>
      </Modal>
    );
  }

  const dialogs = (
    <>
      {renderMode()}
      {notice && (
        <div className="pi-organizer-notice" role="status" aria-live="polite">
          <span>{notice}</span>
          <button type="button" aria-label="关闭提示" onClick={() => setNotice(undefined)}>
            ×
          </button>
        </div>
      )}
    </>
  );

  function moveSession(session: string, id?: string) {
    apply({ type: 'move', target: { session }, id });
  }
  function movedToProject(session: string, originalSection?: string) {
    setState(latest => finishProjectMove(latest, session, originalSection));
  }
  return { state, move: openMove, moveSession, movedToProject, project, section, create, dialogs };
}
