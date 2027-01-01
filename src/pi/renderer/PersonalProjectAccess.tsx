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
const scope = {
  allow: '此文件夹今后新建的对话',
  stop: '依赖此授权的协作也会停止',
  revoke: '正在处理的事项可能中断',
};
const labels = { allow: '允许主动跟进', stop: '停止主动跟进', revoke: '撤回项目协作' };

export function PersonalProjectAccess({ owner, snapshot, refresh, close }: {
  owner: string; snapshot: Snapshot; refresh: () => Promise<void>; close: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [grants, setGrants] = useState<Permissions>();
  const [pending, setPending] = useState<Change>();
  const [note, setNote] = useState<{ text: string; error?: true }>();
  const [read, setRead] = useState(0);
  const [busy, setBusy] = useState(false);
  const links = useMemo(() => revocableProjects(snapshot), [snapshot]);
  const folders = new Set([...links.keys(), ...(grants?.projects ?? []), ...(grants?.eligible.keys() ?? [])]);

  useEffect(() => {
    const modal = dialog.current!;
    modal.showModal();
    return () => modal.close();
  }, [owner]);

  useEffect(() => {
    let live = true;
    void window.friendPi.projectFollowup({ op:'read', ownerId:owner })
      .then(value => { if (live) setGrants(permissions(value, owner)); })
      .catch(() => { if (live) setNote({ text:'项目授权读取失败', error:true }); });
    return () => { live = false; };
  }, [owner, read]);

  function ticket(path: string, op: Change['op']) {
    const link = links.get(path);
    return op === 'revoke' ? link && JSON.stringify([link.sessionId, link.taskId, link.token]) :
      op === 'stop' ? grants?.projects.includes(path) && path : grants?.eligible.get(path);
  }

  async function apply(change: Change) {
    const { path, op } = change;
    if (busy || owner !== snapshot.assistantId || change.ticket !== ticket(path, op)) return;
    setBusy(true);
    setNote(undefined);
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
      setNote({ text:'授权已更新' });
    } catch {
      setNote({ text:'授权变更待核实', error:true });
    } finally {
      setPending(undefined);
      setBusy(false);
    }
  }
  function button(path: string, op: Change['op']) {
    const id = ticket(path, op);
    if (!id) return null;
    return <button type="button" className="pi-button" disabled={busy}
      onClick={() => { setPending({ path, op, ticket:id }); setNote(undefined); }}>{labels[op]}</button>;
  }
  return (
    <dialog className="pi-adopt pi-new-matter" ref={dialog} aria-label="项目授权"
      onCancel={event => { event.preventDefault(); if (!busy) close(); }}>
      <header><h2>项目授权</h2><button className="pi-icon-button" disabled={busy} aria-label="关闭" onClick={close}>×</button></header>
      {pending && ticket(pending.path, pending.op) === pending.ticket ? (
        <>
          <strong style={{ overflowWrap:'anywhere' }}>{pending.path}</strong>
          <p>{scope[pending.op]}</p>
          <footer>
            <button className="pi-button" disabled={busy} onClick={() => setPending(undefined)}>取消</button>
            <button className="pi-primary" disabled={busy} onClick={() => void apply(pending)}>确认{labels[pending.op]}</button>
          </footer>
        </>
      ) : (
        <>
          <PersonalAccessSettings key={owner} ownerId={owner} />
          {!folders.size && !note && <p role="status">{grants ? '暂无项目授权' : '读取中…'}</p>}
          {[...folders].map(path => (
            <section className="pi-matter-field" key={path}>
              <p style={{ overflowWrap:'anywhere' }}>{path}</p>
              {button(path, grants?.projects.includes(path) ? 'stop' : 'allow')} {button(path, 'revoke')}
            </section>
          ))}
        </>
      )}
      {note && <p role={note.error ? 'alert' : 'status'}>{note.text}</p>}
      {note?.error && <button type="button" className="pi-button" onClick={() => {
        setGrants(undefined);
        setNote(undefined);
        setRead(attempt => attempt + 1);
      }}>刷新授权</button>}
    </dialog>
  );
}
