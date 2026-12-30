import { useLayoutEffect, useRef, useState } from 'react';
import { Icon } from '../../renderer/Icons';
import type { Mode, Snapshot } from '../shared';
import { composerKeys, inputAction } from '../composer-keys';
import { ModelPicker } from './ModelPicker';
import { loadOrganization, projectName, projectPathHints } from './sidebar-organization';
import './work-creation.css';

function detail(error: unknown) {
  return String(error).replace(/^.*?Error: (?:Error: )?/, '').replace(/^Error: /,'');
}
export function NewProjectDialog({ close, created }: {close: () => void; created: (path: string) => void}) {
  const ref = useRef<HTMLDialogElement>(null);
  const [name, rename] = useState('');
  const [directory, choose] = useState<string>();
  const [error, fail] = useState('');
  const [busy, setBusy] = useState(false);
  useLayoutEffect(() => { const dialog = ref.current!; dialog.showModal(); return () => dialog.close(); }, []);
  async function run(save: boolean) {
    if (busy) return;
    setBusy(true); fail('');
    try {
      if (!save) {
        const path = await window.friendPi.pickHandoffProject('create');
        if (path) { choose(path); if (!name.trim()) rename(path.split('/').pop()?.slice(0,40) ?? ''); }
      } else {
        const result = await window.friendPi.act({type:'createProject', name, directory});
        if (result.text) created(result.text);
      }
    } catch (e) { fail(detail(e)); } finally { setBusy(false); }
  }
  return <dialog ref={ref} className="wc-dialog" aria-label="新建项目" onCancel={e=>{ e.preventDefault(); if (!busy) close(); }}>
    <form onSubmit={e=>{e.preventDefault(); void run(true);}}>
      <h2>新建项目</h2>
      <label>项目名称<input autoFocus maxLength={40} required value={name} disabled={busy} onChange={e=>rename(e.target.value)} /></label>
      <section><span>项目文件夹</span><button type="button" disabled={busy} onClick={()=>void run(false)}>选择已有文件夹</button></section>
      <div className="wc-path"><Icon name="folder" size={16}/><span title={directory}>{directory || `~/Friend/Projects/${name.trim() || '项目名称'}`}</span>
        {directory && <button type="button" disabled={busy} onClick={()=>choose(undefined)}>恢复默认</button>}</div>
      {error && <div role="alert">{error}</div>}
      <footer><button type="button" disabled={busy} className="pi-button" onClick={close}>取消</button>
        <button className="pi-primary" disabled={busy || !name.trim()}>创建</button></footer>
    </form>
  </dialog>;
}
export type Creation = { workspace?: string; text: string; paths: string[]; profileId?: string; choice?: string };
export function WorkCreation({snapshot, draft, change, newProject, settings, send, back}: {
  snapshot:Snapshot; draft:Creation; change:(patch:Partial<Creation>)=>void; newProject:()=>void; settings:()=>void;
  send:(draft:Creation, mode:Mode)=>Promise<void>; back:()=>void;
}) {
  const [error, fail] = useState('');
  const [busy, setBusy] = useState(false);
  const sending = useRef(false);
  const input = useRef<HTMLTextAreaElement>(null);
  const {profiles,defaultMode} = snapshot.settings;
  const model = profiles.find(p=>draft.profileId ? p.id === draft.profileId : p.active);
  const projects = new Set((snapshot.workProjects ?? []).map(p=>p.path));
  for (const s of snapshot.sessions) if (!s.temporary && !s.archived && !s.isChild && !s.taskId && s.kind==='chat') projects.add(s.workspace);
  if (draft.workspace) projects.add(draft.workspace);
  const org = loadOrganization().state;
  for (const p of snapshot.workProjects ?? []) org.projectNames[p.path] ??= p.name;
  const hints = projectPathHints(org, [...projects]);
  useLayoutEffect(()=>{ input.current?.focus(); }, [draft.workspace]);
  const disabled = busy || (!draft.text.trim() && !draft.paths.length) || model?.unlocking;
  async function submit(alternate=false) {
    if (disabled || sending.current) return;
    if (!model || model.locked) return settings();
    sending.current = true; setBusy(true); fail('');
    try { await send({...draft,profileId:model.id}, alternate ? defaultMode==='steer'?'followUp':'steer' : defaultMode); }
    catch(e) { fail(detail(e)); } finally { sending.current=false; setBusy(false); }
  }
  async function pick() {
    setBusy(true); fail('');
    try {
      const paths = [...new Set([...draft.paths, ...await window.friendPi.pickCreationFiles()])];
      if (paths.length>20) throw Error('最多添加 20 份附件。');
      change({paths});
    } catch(e) { fail(detail(e)); } finally { setBusy(false); input.current?.focus(); }
  }
  return <div className="pi-chat-area pi-ordinary-chat pi-start-chat wc-start" onKeyDown={e=>{
    if(e.key==='Escape' && !e.defaultPrevented && !e.nativeEvent.isComposing && e.target===input.current && !busy) back();
  }}>
    <div className="pi-start-welcome"><h1>这次想完成什么？</h1></div>
    <div className="pi-compose-wrap">
      {error && <div role="alert" className="pi-compose-error">{error}</div>}
      <div className="pi-composer">
        {!!draft.paths.length && <div className="wc-files">{draft.paths.map(path=><button key={path} disabled={busy} title={path} onClick={()=>change({paths:draft.paths.filter(p=>p!==path)})}>{path.split('/').pop()} ×</button>)}</div>}
        <div className="pi-compose-input"><textarea ref={input} rows={2} aria-label="输入消息" placeholder="输入消息" disabled={busy} value={draft.text}
          onChange={e=>change({text:e.target.value})} onKeyDown={e=>{
            const action=inputAction(composerKeys(snapshot.settings),e.nativeEvent);
            if (!action) return;
            e.preventDefault();
            if(action==='newline') { const el=e.currentTarget; el.setRangeText('\n',el.selectionStart,el.selectionEnd,'end'); change({text:el.value}); }
            else if (!e.repeat) void submit(action==='alternate');
          }} /></div>
        <div className="pi-composer-bar pi-input-tools"><div className="pi-composer-left">
          <button className="pi-icon-button" aria-label="添加附件" title="添加附件" disabled={busy} onClick={()=>void pick()}><Icon name="plus" size={20}/></button>
          <label className="wc-select" title={draft.workspace || '临时会话'}><Icon name="folder" size={16}/>
            <select aria-label="所属项目" value={draft.workspace ?? ''} disabled={busy} onChange={e=>{
              const path=e.target.value;
              if(path==='create') newProject(); else change({workspace:path||undefined});
            }}><option value="">临时会话</option>{[...projects].map(path=><option value={path} key={path}>{[projectName(org,path),hints.get(path)].filter(Boolean).join(' · ')}</option>)}<option value="create">＋ 新建项目…</option></select>
          </label></div>
          <div className="pi-composer-right"><ModelPicker label="会话模型" profiles={profiles} disabled={busy} binding={{profileId:model?.id,choice:draft.choice}}
            choose={async p=>change({profileId:p.id,choice:undefined})} adjust={async(choice,p)=>change({profileId:p.id,choice})} manage={settings}/>
            <button className="pi-send-button" aria-label="发送" disabled={disabled} onClick={()=>void submit()}><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round"><path d="M12 20V4M5 11l7-7 7 7"/></svg></button>
          </div></div>
      </div>
    </div>
  </div>;
}
