import { useEffect, useRef, useState } from 'react';
import type { PersonalBoardScopeTarget as Target } from '../personal-board-contract';
import type { Snapshot } from '../shared';
import { ownerIdOf, scopeMutationRequest } from './local-desk-model';
import { canGrantProject, parseScopeTargets, scopeTargetsRequest } from './personal-board-model';
import { localDeskApi, onHostChanged, personalTasksApi } from './personal-bridge';

// scopeTargets also contains managed work. Only a current normal conversation
// in the same user directory can identify an observation or exclusion switch.
export function personalAccessTargets(
  snapshot: Pick<Snapshot, 'assistantId' | 'sessions' | 'tasks'>, ownerId: string, targets: Target[],
) {
  if (snapshot.assistantId !== ownerId ||
    !snapshot.sessions.some(s => s.id === ownerId && s.kind === 'assistant' && !s.archived)) return [];
  const managed = new Set(snapshot.tasks.map(t => t.sessionId));
  const ordinary = new Map(snapshot.sessions.filter(s => s.kind === 'chat' && !s.managed && !s.taskId &&
    !s.takeover && !s.isChild && !s.parentId && !s.temporary && !s.archived && !s.privateAssignmentHistory &&
    !s.detachedAssignment && !s.projectDiagnosis && !s.delegationRoot && !managed.has(s.id)).map(s => [s.id, s]));
  return targets.filter(t => canGrantProject(t) && ordinary.get(t.sessionId)?.workspace === t.workspace);
}

async function readScope(ownerId: string) {
  const api = personalTasksApi();
  const request = scopeTargetsRequest(ownerId);
  if (!api || !request) throw Error();
  const [scope, snapshot] = await Promise.all([api(request), window.friendPi.snapshot()]);
  const targets = parseScopeTargets(scope);
  if (!targets || snapshot.assistantId !== ownerId) throw Error();
  return personalAccessTargets(snapshot, ownerId, targets);
}

type Change = { target: Target; op: 'project' | 'exclude' };
function currentChange(targets: Target[], selected: Target) {
  return targets.some(t => t.sessionId === selected.sessionId && t.workspace === selected.workspace &&
    t.title === selected.title && t.excluded === selected.excluded && t.projectAllowed === selected.projectAllowed);
}

export function PersonalAccessSettings({ ownerId }: { ownerId: string }) {
  const [expanded, setExpanded] = useState(false);
  return <details className="pa-scope" onToggle={event => setExpanded(event.currentTarget.open)}>
    <summary>只读观察与排除</summary>
    {expanded && <AccessControls key={ownerId} ownerId={ownerId} />}
  </details>;
}

function AccessControls({ ownerId }: { ownerId: string }) {
  const [targets, setTargets] = useState<Target[]>();
  const [change, setChange] = useState<Change>();
  const [note, setNote] = useState('');
  const [refresh, reload] = useState(0);
  const [saving, setSaving] = useState(false);
  const busy = useRef(false);
  const generation = useRef(0);
  useEffect(() => {
    const read = async () => {
      if (busy.current) return;
      const request = ++generation.current;
      try {
        const next = await readScope(ownerId);
        if (request !== generation.current) return;
        setTargets(next);
        setChange(pending => pending && currentChange(next, pending.target) ? pending : undefined);
      } catch {
        if (request !== generation.current) return;
        setTargets(undefined);
        setChange(undefined);
        setNote('暂时无法查看可见范围。');
      }
    };
    void read();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const stop = onHostChanged(() => {
      if (!timer) timer = setTimeout(() => { timer = undefined; void read(); }, 200);
    });
    return () => { generation.current++; stop(); clearTimeout(timer); };
  }, [ownerId, refresh]);

  async function apply({ target, op }: Change) {
    if (busy.current) return;
    busy.current = true;
    setSaving(true);
    const request = ++generation.current;
    try {
      const api = localDeskApi();
      const mutation = scopeMutationRequest(ownerId, target.sessionId, op === 'project'
        ? { op, enabled: !target.projectAllowed } : { op, excluded: !target.excluded });
      const before = await readScope(ownerId);
      if (request !== generation.current) return;
      if (!api || !mutation || !currentChange(before, target)) throw Error();
      const reply = await api(mutation);
      if (request !== generation.current) return;
      if (ownerIdOf(reply) !== ownerId) throw Error();
      const next = await readScope(ownerId);
      if (request !== generation.current) return;
      const after = next.find(t => t.sessionId === target.sessionId && t.workspace === target.workspace);
      if (!after || (op === 'project' ? after.projectAllowed === target.projectAllowed : after.excluded === target.excluded))
        throw Error();
      setTargets(next);
      setNote('可见范围已更新。');
    } catch {
      if (request !== generation.current) return;
      setTargets(undefined);
      setNote('无法确认更改，请重新读取可见范围。');
    } finally {
      busy.current = false;
      if (request === generation.current) {
        setChange(undefined);
        setSaving(false);
      }
    }
  }

  const projects = new Map<string, Target[]>();
  for (const target of targets ?? []) {
    const rows = projects.get(target.workspace) ?? [];
    rows.push(target);
    projects.set(target.workspace, rows);
  }
  const toggle = (target: Target, op: Change['op']) => {
    setNote('');
    setChange({ target, op });
  };
  const selected = change?.target;
  return <div className="pa-scope-body">
    <p>按项目允许助理只读查看状态。可单独排除某条对话。</p>
    {change && selected ? <>
      <strong>{selected.workspace}</strong>
      <p>{change.op === 'project' ? selected.projectAllowed ? '停止只读观察这个项目。' : '允许只读查看这个项目的状态。'
        : selected.excluded ? '将「' + selected.title + '」移出排除名单，沿用现有权限。'
          : '排除「' + selected.title + '」，助理将无法继续观察这条对话。'}</p>
      <div className="pi-board-input-actions">
        <button className="pi-button" type="button" disabled={saving} onClick={() => setChange(undefined)}>取消</button>
        <button className="pi-button pi-primary" type="button" disabled={saving}
          onClick={() => void apply(change)}>{saving ? '正在核对…' : '确认更改'}</button>
      </div>
    </> : [...projects].map(([path, rows]) => <section key={path}>
      <strong>{path}</strong>
      <label><input type="checkbox" role="switch" checked={rows[0].projectAllowed}
        aria-label={'只读观察 ' + path} onChange={() => toggle(rows[0], 'project')} />允许助理只读查看本项目状态</label>
      {rows.map(t => <label key={t.sessionId}><input type="checkbox" role="switch" checked={t.excluded}
        onChange={() => toggle(t, 'exclude')} />排除「{t.title}」</label>)}
    </section>)}
    {!targets && !note && <p>正在读取可见范围…</p>}
    {targets?.length === 0 && <p>没有可管理的普通项目。</p>}
    {note && <p role="status">{note}</p>}
    {!targets && note && <button className="pi-button" type="button"
      onClick={() => { setNote(''); reload(n => n + 1); }}>重新读取</button>}
  </div>;
}
