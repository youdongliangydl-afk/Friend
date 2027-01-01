import { sideChatsFor } from '../side-chat';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Icon } from '../../renderer/Icons';
import type { Session, ShellJob, View } from '../shared';
import { executionPlan, executionTurns } from './execution-model';
import { isAppliedFileChange } from './workbench-diff-model';
import { commandFiles } from './work-turn-files';
import './work-details.css';

function Group({name,children}:{name:string;children:ReactNode}) {
  return <details open><summary>{name}</summary>{children}</details>;
}
export function WorkDetails(props:{view:View;sessions:Session[];jobs:()=>void;side:(id:string)=>void;child:(id:string)=>void;file:(path:string)=>void;progress:()=>void}) {
  const [open, show]=useState(false);
  const anchor=useRef<HTMLButtonElement>(null);
  const panel=useRef<HTMLDivElement>(null);
  const [jobs,setJobs]=useState<ShellJob[] | 'failed'>();
  const {view,sessions}=props;
  const id=view.session.id;
  useEffect(()=>{
    if(!open) return;
    let sequence=0;
    function load() {
      const token=++sequence;
      void window.friendPi.listJobs(id).then(value=>{if(token===sequence)setJobs(value);},()=>{if(token===sequence)setJobs('failed');});
    }
    function outside(e:PointerEvent) { if(!anchor.current?.contains(e.target as Node) && !panel.current?.contains(e.target as Node)) show(false); }
    function escape(e:KeyboardEvent) { if(e.key==='Escape') {e.preventDefault();show(false);anchor.current?.focus();} }
    load(); const off=window.friendPi.jobsChanged(sid=>{if(sid===id)load();});
    document.addEventListener('pointerdown',outside,true); document.addEventListener('keydown',escape,true);
    const first = panel.current?.querySelector('summary') ?? panel.current;
    first?.focus({preventScroll:true});
    return ()=>{sequence++;off();document.removeEventListener('pointerdown',outside,true);document.removeEventListener('keydown',escape,true);};
  },[open,id]);
  function contents() {
    const steps=executionPlan(executionTurns(view.messages).current);
    const chats=sideChatsFor(id,sessions);
    const agents=sessions.filter(s=>!s.archived && s.parentId===id && s.isChild);
    const files=new Set<string>();
    for (const m of view.messages) {
      if (isAppliedFileChange(m)) files.add(m.file);
      for (const entry of commandFiles(m)) files.add(entry.path);
    }
    const folders=new Map<string,string[]>();
    for(const path of files){
      const folder=path.includes('/') ? path.slice(0,path.lastIndexOf('/')) : view.session.workspace.split('/').pop() || '项目';
      const group=folders.get(folder) ?? []; group.push(path); folders.set(folder,group);
    }
    const row=(key:string,text:string,action:()=>void,icon?:ReactNode,status?:string,tree?:string)=>
      <button type="button" key={key} title={text+(status?' · '+status:'')} onClick={()=>{show(false);action();}}>{icon}<span>{text}</span>{tree && <code className="pwb-overview-tree" title={tree}>{tree}</code>}{status && <i aria-label={status} data-state={status}/>}</button>;
    return <div className="work-detail-sheet" ref={panel} tabIndex={-1} role="region" aria-label="会话任务详情" style={{top:(anchor.current?.getBoundingClientRect().bottom??40)+9,right:Math.max(12,window.innerWidth-(anchor.current?.getBoundingClientRect().right??window.innerWidth)-32)}}>
      {jobs === 'failed' && <small role="status">后台任务读取失败</small>}
      {jobs === undefined && <small role="status">读取后台任务中</small>}
      {Array.isArray(jobs) && jobs.length > 0 && <Group name="后台任务">{jobs.map(j=>row(j.jobId,j.command,props.jobs,undefined,({running:'运行中',completed:'已完成',failed:'失败',timeout:'超时',stopped:'已停止'})[j.status]))}</Group>}
      {chats.length > 0 && <Group name="侧边对话">{chats.map(s=>row(s.id,s.title,()=>props.side(s.id),<Icon name="chat" size={16}/>))}</Group>}
      {steps.length > 0 && <Group name="进度">{steps.map((step,index)=><button type="button" key={step.id} data-step={step.status} title={step.text} onClick={()=>{show(false);props.progress();}}><b>{step.status==='completed'?'✓':index+1}</b><span>{step.text}</span></button>)}</Group>}
      {agents.length > 0 && <Group name="子任务">{agents.map(s=>row(s.id,s.title,()=>props.child(s.id),<Icon name="smart" size={16}/>,s.status==='running'?'运行中':s.status==='idle'?'空闲':s.status==='waiting'?'等待中':s.status,
        s.workspace !== view.session.workspace ? s.delegationWorktreeName : undefined))}</Group>}
      {folders.size > 0 && <Group name="交付物">{[...folders].map(([dir,paths])=><details open key={dir}><summary title={dir}>{dir}</summary>{paths.map(path=>row(path,path.split('/').pop()!,()=>props.file(path),<Icon name="file" size={16}/>))}</details>)}</Group>}
      {Array.isArray(jobs) && !jobs.length && !chats.length && !steps.length && !agents.length && !folders.size && <small role="status">暂无任务详情</small>}
    </div>;
  }
  return <><button type="button" className="pi-icon-button" ref={anchor} aria-label="任务详情" title="任务详情" aria-expanded={open} onClick={()=>{if(!open)setJobs(undefined);show(!open);}}><svg aria-hidden="true" width="19" height="19" viewBox="0 0 24 24" stroke="currentColor" strokeWidth="1.65" fill="none" strokeLinecap="round"><rect x="4.5" y="3" width="15" height="18" rx="3.5"/><path d="M9 9h6m-6 6h4"/></svg></button>{open && createPortal(contents(), document.querySelector('.pi-app') ?? document.body)}</>;
}
