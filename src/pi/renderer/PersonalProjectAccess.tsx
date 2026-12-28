import { useEffect, useMemo, useRef, useState } from 'react';
import type { ProjectFollowupView } from '../project-followup-contract';
import type { Snapshot } from '../shared';
import { PersonalAccessSettings } from './PersonalAccessSettings';
import { revocableProjects } from './personal-navigation';

type Permissions = { projects: string[]; eligible: Map<string, string> };
function permissions(view: ProjectFollowupView, owner: string): Permissions {
  if (view.ownerId !== owner) throw Error('助理已切换。');
  // Discard the legacy API's activity and titles, keeping only the project picker.
  return { projects: view.projects, eligible: new Map(view.targets.map(t => [t.workspace, t.id])) };
}
type Change = {
  path: string;
  op: 'allow' | 'stop' | 'revoke';
  ticket: string;
};
const explanations = {
  allow: '仅跟进此文件夹今后新建的对话。遇到构建失败，助理可按现有权限检查、修复，并在允许时隔离复验。',
  stop: '停止主动跟进，撤回依赖这份授权的协作。已保存的文件保留。',
  revoke: '停止此项目的主动跟进和相关协作。正在处理的事项可能中断，已有文件与记录保留。已有事项的关联项目保持不变。',
};
const labels = { allow: '允许主动跟进', stop: '停止主动跟进', revoke: '撤回项目协作' };

export function PersonalProjectAccess({ owner, snapshot, refresh, close }: {
  owner: string; snapshot: Snapshot; refresh: () => Promise<void>; close: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [grants, setGrants] = useState<Permissions>();
  const [pending, setPending] = useState<Change>();
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const links = useMemo(() => revocableProjects(snapshot), [snapshot]);
  const folders = new Set([...links.keys(), ...(grants?.projects ?? []), ...(grants?.eligible.keys() ?? [])]);

  useEffect(() => {
    const modal = dialog.current!;
    modal.showModal();
    let live = true;
    void window.friendPi.projectFollowup({ op:'read', ownerId:owner })
      .then(value => { if (live) setGrants(permissions(value, owner)); })
      .catch(() => { if (live) setNote('暂时无法读取主动跟进权限，请重新打开。'); });
    return () => { live = false; modal.close(); };
  }, [owner]);

  function ticket(path: string, op: Change['op']) {
    const link = links.get(path);
    return op === 'revoke' ? link && JSON.stringify([link.sessionId, link.taskId, link.token]) :
      op === 'stop' ? grants?.projects.includes(path) && path : grants?.eligible.get(path);
  }

  async function apply(change: Change) {
    const { path, op } = change;
    if (busy || owner !== snapshot.assistantId || change.ticket !== ticket(path, op)) return;
    setBusy(true);
    setNote('');
    try {
      if (op === 'revoke') {
        await window.friendPi.act({ type: 'workExecution', op: 'revokeProject', link: links.get(path)! });
        setGrants(current => current && { ...current, projects:current.projects.filter(p => p !== path) });
      } else {
        const next = await window.friendPi.projectFollowup({ op:'project', ownerId:owner, workspace:path,
          enabled:op === 'allow', ...(op === 'allow' && {sessionId:change.ticket}) });
        setGrants(permissions(next, owner));
      }
      await refresh();
      setNote('项目授权已更新。');
    } catch {
      setNote('未能确认更改，请重新打开并核对当前授权。');
    } finally {
      setPending(undefined);
      setBusy(false);
    }
  }
  function button(path: string, op: Change['op']) {
    const id = ticket(path, op);
    if (!id) return null;
    return <button type="button" className="pi-button" disabled={busy}
      onClick={() => { setPending({ path, op, ticket:id }); setNote(''); }}>{labels[op]}</button>;
  }
  return (
    <dialog className="pi-adopt pi-new-matter" ref={dialog} aria-label="项目授权"
      onCancel={event => { event.preventDefault(); if (!busy) close(); }}>
      <header><h2>项目授权</h2><button className="pi-icon-button" disabled={busy} aria-label="关闭" onClick={close}>×</button></header>
      {pending && ticket(pending.path, pending.op) === pending.ticket ? (
        <>
          <strong style={{ overflowWrap:'anywhere' }}>{pending.path}</strong>
          <p>{explanations[pending.op]}</p>
          <footer>
            <button className="pi-button" disabled={busy} onClick={() => setPending(undefined)}>取消</button>
            <button className="pi-primary" disabled={busy} onClick={() => void apply(pending)}>确认{labels[pending.op]}</button>
          </footer>
        </>
      ) : (
        <>
          <p className="pi-matter-note">新事项默认放在「个人助理」项目。需要在其他项目工作时，在主对话点明已授权的项目名称。</p>
          <PersonalAccessSettings key={owner} ownerId={owner} />
          {!folders.size && !note && <p>{grants ? '没有可管理的项目。' : '正在读取项目授权…'}</p>}
          {[...folders].map(path => (
            <section className="pi-matter-field" key={path}>
              <p style={{ overflowWrap:'anywhere' }}>{path}</p>
              {button(path, grants?.projects.includes(path) ? 'stop' : 'allow')} {button(path, 'revoke')}
            </section>
          ))}
        </>
      )}
      {note && <p role="status">{note}</p>}
    </dialog>
  );
}
