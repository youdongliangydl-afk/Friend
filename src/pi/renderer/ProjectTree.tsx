import { useEffect, useState } from 'react';
import { Icon } from '../../renderer/Icons';

export type TreeState = { visible: boolean; folders: Set<string> };
type Props = {
  id: string;
  current: string;
  revisionId?: string;
  memory: TreeState;
  select: (path: string) => void;
  onMemoryChange?: () => void;
};

// Load just the directory the user expands, via the same workspace boundary as @file.
export function ProjectTree({ id, current, memory, select, onMemoryChange, revisionId }: Props) {
  const [query, search] = useState('');
  const [matches, setMatches] = useState<string[]>();
  const [partial, setPartial] = useState(false);
  const q=query.trim().toLowerCase();
  const [expanded, change] = useState(memory.folders);
  const [revision, refresh] = useState(0);
  useEffect(()=>{
    const next=new Set(memory.folders);
    let dir='';
    for (const part of current.split('/').slice(0,-1)) { dir+=part+'/'; next.add(dir); }
    memory.folders=next;
    change(next);
  },[current,memory]);
  useEffect(()=>{
    let live=true;
    setMatches(undefined);setPartial(false);
    if(!q)return;
    const timer=setTimeout(async()=>{
      const queue=[''], result:string[]=[];
      let incomplete=false;
      for(let n=0;live && queue.length && n<80 && result.length<100;n++){
        const dir=queue.shift()!;
        try {
          for(const path of await window.friendPi.list(id,dir)){
            if(!live)return;
            if(path.endsWith('/')){
              if(!/(^|\/)(node_modules|\.git|vendor|dist)\/$/.test(path))queue.push(path);
            }else if(path.toLowerCase().includes(q))result.push(path);
          }
        }catch{incomplete=true;}
      }
      if(live){setPartial(incomplete||!!queue.length||result.length>100);setMatches(result.slice(0,100));}
    },180);
    return ()=>{live=false;clearTimeout(timer);};
  },[id,q,revision,revisionId]);
  const toggle = (dir: string) => {
    const next = new Set(expanded);
    if (!next.delete(dir)) next.add(dir);
    memory.folders = next;
    change(next);
    onMemoryChange?.();
  };
  return (
    <aside className="pwb-tree" aria-label="文件树">
      <div>
        <input type="search" placeholder="搜索" aria-label="搜索项目文件" value={query}
          onChange={e=>search(e.target.value)} onKeyDown={e=>{if(e.key==='Escape' && query){e.stopPropagation();search('');}}}/>
        <button onClick={() => refresh((r) => r + 1)} aria-label="刷新文件树" title="刷新文件树">
          <Icon name="history" size={16} />
        </button>
      </div>
      {q ? <>{!matches ? <small>搜索中…</small> : matches.length ? <ul>{matches.map(path=><li key={path}>
        <button title={path} aria-current={current===path?'page':undefined} onClick={()=>select(path)}><Icon name="file" size={15}/><span>{path}</span></button>
      </li>)}</ul> : <small>没有匹配文件</small>}{partial&&<small>仅搜索了部分文件</small>}</> : <Folder
        key={revisionId}
        id={id}
        current={current}
        dir=""
        revision={revision}
        expanded={expanded}
        toggle={toggle}
        select={select}
      />}
    </aside>
  );
}
type FolderProps = Omit<Props, 'memory'> & {
  dir: string;
  revision: number;
  expanded: Set<string>;
  toggle: (d: string) => void;
};
function Folder(props: FolderProps) {
  const { id, dir, expanded, toggle, revision, current, select } = props;
  const [files, setFiles] = useState<string[]>();
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let live = true;
    setFailed(false);
    window.friendPi
      .list(id, dir)
      .then((paths) => {
        if (live) setFiles(paths.filter((p) => p.startsWith(dir) && p.length > dir.length));
      })
      .catch(() => {
        if (live) setFailed(true);
      });
    return () => {
      live = false;
    };
  }, [id, dir, revision]);
  if (failed) return <small role="status">无法读取此目录</small>;
  if (!files?.length) return <small>{files ? '空目录' : '正在读取…'}</small>;
  return (
    <ul>
      {files.map((path) => {
        const folder = path.endsWith('/');
        const opened = folder && expanded.has(path);
        return (
          <li key={path}>
            <button
              title={path}
              aria-current={current === path ? 'page' : undefined}
              aria-expanded={folder ? opened : undefined}
              onClick={() => (folder ? toggle(path) : select(path))}
            >
              {folder ? <span aria-hidden="true">{opened ? '⌄' : '›'}</span> : null}
              <Icon name={folder ? 'folder' : 'file'} size={15} />
              <span>{path.replace(/\/$/, '').split('/').pop()}</span>
            </button>
            {opened && <Folder {...props} dir={path} />}
          </li>
        );
      })}
    </ul>
  );
}
