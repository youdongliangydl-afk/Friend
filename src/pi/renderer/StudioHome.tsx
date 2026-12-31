import { useEffect, useState } from 'react';
import { Icon } from '../../renderer/Icons';
import { GitIcon } from './GitIcon';
import './studio-home.css';

export function PanelIcon() {
  return <svg aria-hidden="true" width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.65"><rect x="2.5" y="4" width="19" height="16" rx="3.5"/><path d="M14.8 4v16"/></svg>;
}
export function StudioHome({id, page, side, terminal, files, changes, repository, pending, archived, recent}: {
  id:string; page:(url?:string)=>void; side:()=>void; terminal:()=>void; files:(path?:string)=>void; changes:()=>void; repository?:()=>void;
  pending:boolean; archived:boolean; recent:string[];
}) {
  const [query, setQuery] = useState('');
  const [list, setList] = useState<string[]>([]);
  const [error, setError] = useState('');
  const q = query.trim();
  const url = /^https?:\/\//i.test(q);
  const dir = !url && q.includes('/') ? q.slice(0,q.lastIndexOf('/')) : '';
  useEffect(()=>{
    let active=true;
    setError(''); setList([]);
    if (url) return;
    void window.friendPi.list(id,dir).then(items=>{if(active) setList(items.map(path=>dir && !path.startsWith(dir+'/') ? `${dir}/${path}`:path));},()=>{if(active)setError('无法读取此目录');});
    return ()=>{active=false;};
  },[id,dir,url]);
  const matches = [...new Set([...recent,...list])].filter(path=>!path.endsWith('/') && path.toLowerCase().includes(q.toLowerCase())).slice(0,10);
  return <section className="studio-home" aria-label="工作台首页"><div>
    <form onSubmit={e=>{e.preventDefault(); if(url) page(q); else if(matches[0]) files(matches[0]);}}>
      <Icon name="search" size={17}/><input autoFocus aria-label="搜索文件或输入 URL" placeholder="搜索文件或输入 URL" value={query} onChange={e=>setQuery(e.target.value)}/>
    </form>
    <header>打开
      <button style={{marginInlineStart: 'auto'}} onClick={changes}><Icon name="changes" size={15}/>变更</button>
      {repository && !archived && <button onClick={repository}><GitIcon />Git</button>}
    </header>
    <nav>{([['globe','页面',()=>page(),false],['chat','侧边聊天',side,pending||archived],['terminal','终端',terminal,archived],['folder','文件',()=>files(),false]] as const).map(([name,label,click,disabled])=><button disabled={disabled} key={label} onClick={click}><Icon name={name} size={18}/>{label}</button>)}</nav>
    <header>{q?'搜索结果':'推荐'}</header>
    {url ? <button className="studio-result" onClick={()=>page(q)}><Icon name="globe"/>{q}</button> : matches.length ? matches.map(path=><button className="studio-result" key={path} title={path} onClick={()=>files(path)}><Icon name="file" size={19}/><span>{path.split('/').pop()}<small>{path.includes('/')?path.slice(0,path.lastIndexOf('/')):path.split('.').pop()?.toUpperCase()}</small></span></button>) : <p>{error || (q?'没有匹配文件':'暂无推荐文件')}</p>}
  </div></section>;
}
