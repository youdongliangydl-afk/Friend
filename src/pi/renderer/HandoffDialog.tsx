import { useEffect, useRef, useState } from 'react';
import type { Session } from '../shared';
import type { Act } from './Conversation';
import { loadOrganization, projectName, type Organization } from './sidebar-organization';
import './handoff-dialog.css';

const TEMP_NAME = '临时会话';
const TEMP_SUBTITLE = '本机独立工作区';
const isTempCurrent = (session: Session, path: string) => !!session.temporary && path === session.workspace;

function targetLabel(organization: Organization, path: string, session: Session): string {
  const current = path === session.workspace;
  if (isTempCurrent(session, path)) return `${TEMP_NAME}（当前工作区） · ${TEMP_SUBTITLE}`;
  const name = projectName(organization, path);
  return `${name}${current ? '（当前工作区）' : ''} · ${path}`;
}

function targetTitle(session: Session, path: string): string {
  return isTempCurrent(session, path) ? `${TEMP_NAME} · ${TEMP_SUBTITLE}` : path;
}

interface Props {
  session: Session;
  act: Act;
  onClose: () => void;
  onCreated: (id: string) => void;
  projects?: string[];
}

export function HandoffDialog(props: Props) {
  return <HandoffEditor key={props.session.id} {...props} />;
}
export default HandoffDialog;

function HandoffEditor({ session, act, onClose, onCreated, projects }: Props) {
  const [focus, setFocus] = useState('');
  const [draft, setDraft] = useState('');
  const [hasDraft, setHasDraft] = useState(false);
  const [revision, setRevision] = useState('');
  const [busy, setBusy] = useState<'generate' | 'create' | 'cancel' | ''>('');
  const [error, setError] = useState('');
  const [target, setTarget] = useState(session.workspace);
  const [picked, setPicked] = useState<string[]>([]);
  const [{ state: organization }] = useState(loadOrganization);
  const [picking, setPicking] = useState(false);
  const sequence = useRef(0);
  const pickSequence = useRef(0);
  const pending = useRef(false);
  const canceled = useRef(false);
  const latestAct = useRef(act);
  latestAct.current = act;
  const targets: string[] = [];
  const seen = new Set<string>();
  for (const path of [session.workspace, ...(projects ?? []), ...picked]) {
    if (typeof path !== 'string') continue;
    if (!path || seen.has(path)) continue;
    seen.add(path);
    targets.push(path);
  }
  const crossProject = target !== session.workspace;
  useEffect(
    () => () => {
      sequence.current++;
      pickSequence.current++;
      // Navigation may dismiss the dialog during generation. Cancel in that path too.
      if (pending.current && !canceled.current)
        void latestAct.current({ type: 'handoff', id: session.id, op: 'cancel' }).catch(() => {});
    },
    [session.id],
  );
  async function generate() {
    const turn = ++sequence.current;
    pending.current = true;
    setBusy('generate');
    setError('');
    setRevision('');
    try {
      const result = await act({ type: 'handoff', id: session.id, op: 'prepare', focus });
      if (sequence.current !== turn) return;
      if (!result.id || !result.message) throw Error('模型未返回交接草稿');
      setDraft(result.message);
      setHasDraft(true);
      setRevision(result.id);
    } catch (reason) {
      if (sequence.current === turn) setError(reason instanceof Error ? reason.message : '生成交接草稿失败');
    } finally {
      if (sequence.current === turn) setBusy('');
    }
  }
  async function pickFolder() {
    if (busy || picking) return;
    const turn = ++pickSequence.current;
    setPicking(true);
    setError('');
    try {
      const selected = await window.friendPi.pickHandoffProject();
      if (pickSequence.current !== turn) return;
      if (!selected) return;
      setPicked((previous) => (previous.includes(selected) ? previous : [...previous, selected]));
      setTarget(selected);
    } catch (reason) {
      if (pickSequence.current === turn)
        setError(reason instanceof Error ? reason.message : '无法选择文件夹，请重试');
    } finally {
      if (pickSequence.current === turn) setPicking(false);
    }
  }
  async function close() {
    if (busy === 'create' || busy === 'cancel') return;
    ++sequence.current;
    ++pickSequence.current;
    setPicking(false);
    canceled.current = true;
    setBusy('cancel');
    try {
      await act({ type: 'handoff', id: session.id, op: 'cancel' });
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '无法取消交接，请重试');
      canceled.current = false;
      setBusy('');
      return;
    } finally {
      if (canceled.current) {
        pending.current = false;
        onClose();
      }
    }
  }
  async function create() {
    if (!revision || !draft.trim()) return;
    setBusy('create');
    setError('');
    try {
      const request = {
        type: 'handoff' as const,
        id: session.id,
        op: 'create' as const,
        text: draft,
        revision,
        ...(crossProject ? { targetWorkspace: target } : {}),
      };
      const result = await act(request);
      if (!result.id) throw Error('未能创建新会话');
      pending.current = false;
      onCreated(result.id);
      onClose();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '未能创建新会话');
    } finally {
      setBusy('');
    }
  }
  return (
    <div
      className="pi-modal-backdrop pi-handoff-backdrop"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) void close();
      }}
    >
      <section
        className="pi-handoff-dialog"
        role="dialog"
        aria-modal="true"
        aria-label="转至新会话继续"
        onKeyDown={(event) => {
          if (event.key === 'Escape') {
            event.stopPropagation();
            void close();
          }
        }}
      >
        <header className="pi-handoff-heading">
          <div>
            <h2>转至新会话继续</h2>
            <p>提炼当前会话的文字历史，生成可编辑的续接草稿。</p>
          </div>
          <button
            className="pi-icon-button"
            aria-label="关闭交接"
            disabled={busy === 'create' || busy === 'cancel'}
            onClick={() => void close()}
          >
            ×
          </button>
        </header>
        <div className="pi-handoff-body">
          <div className="pi-handoff-source">
            <small>当前会话</small>
            <strong title={session.title}>{session.title}</strong>
            <span title={targetTitle(session, session.workspace)}>
              {targetLabel(organization, session.workspace, session)}
            </span>
          </div>
          <div className="pi-handoff-target">
            <label className="pi-handoff-label" htmlFor="pi-handoff-target">
              目标项目
            </label>
            <div className="pi-handoff-target-row">
              <select
                id="pi-handoff-target"
                aria-label="目标项目"
                value={target}
                disabled={!!busy || picking}
                title={targetTitle(session, target)}
                onChange={(event) => setTarget(event.target.value)}
              >
                {targets.map((path) => (
                  <option key={path} value={path} title={targetTitle(session, path)}>
                    {targetLabel(organization, path, session)}
                  </option>
                ))}
              </select>
              <button
                type="button"
                className="pi-button"
                disabled={!!busy || picking}
                aria-busy={picking || undefined}
                onClick={() => void pickFolder()}
              >
                选择文件夹
              </button>
            </div>
            {picking && <span role="status">正在打开文件夹选择器…</span>}
            {crossProject && (
              <p className="pi-handoff-target-note" role="note">
                在目标项目新建独立会话，只带入当前审核草稿。权限重置为逐项审批，确认发送后才会执行。原会话和历史记录保留在原项目。
              </p>
            )}
          </div>
          <label className="pi-handoff-label">
            续接重点 <span>（选填）</span>
            <textarea
              rows={3}
              autoFocus
              value={focus}
              disabled={!!busy}
              maxLength={2000}
              onChange={(event) => setFocus(event.target.value)}
              placeholder="继续上次的代码修复，只保留还需要处理的事项"
            />
          </label>
          <p className="pi-handoff-scope">
            使用当前会话配置的模型。历史较长时优先保留末尾，并标注截断。摘要仅包含用户文字与可见助手回复，附件、工具详情和未发送草稿不参与生成。
          </p>
          <div className="pi-handoff-generate">
            <button className="pi-button" onClick={() => void generate()} disabled={!!busy || picking}>
              {busy === 'generate' ? '正在生成…' : hasDraft || error ? '重新生成交接草稿' : '生成交接草稿'}
            </button>
            {busy === 'generate' && <span role="status">正在提炼对话历史，可取消</span>}
          </div>
          {hasDraft && (
            <label className="pi-handoff-label pi-handoff-preview">
              交接草稿 <span>（可编辑）</span>
              <textarea
                rows={12}
                value={draft}
                maxLength={180000}
                disabled={!!busy}
                onChange={(event) => setDraft(event.target.value)}
                aria-label="交接草稿"
              />
            </label>
          )}
          {error && (
            <p className="pi-handoff-error" role="alert">
              {error}
            </p>
          )}
        </div>
        <footer className="pi-handoff-footer">
          <p>
            {crossProject
              ? '跨项目交接会在目标项目创建独立会话，草稿不会自动发送。'
              : '在同一工作区创建普通会话。草稿会留在新会话输入框，待你检查并发送。'}
          </p>
          <div>
            <button
              className="pi-button"
              disabled={busy === 'create' || busy === 'cancel'}
              onClick={() => void close()}
            >
              取消
            </button>
            <button
              className="pi-button pi-primary"
              disabled={!!busy || picking || !revision || !draft.trim()}
              onClick={() => void create()}
            >
              {busy === 'create' ? '正在创建…' : '创建新会话'}
            </button>
          </div>
        </footer>
      </section>
    </div>
  );
}
