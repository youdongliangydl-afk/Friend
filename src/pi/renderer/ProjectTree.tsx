import { useEffect, useState } from 'react';
import { Icon } from '../../renderer/Icons';

export type TreeState = { visible: boolean; folders: Set<string> };
type Props = {
  id: string;
  current: string;
  memory: TreeState;
  select: (path: string) => void;
  onMemoryChange?: () => void;
};

// Load just the directory the user expands, via the same workspace boundary as @file.
export function ProjectTree({ id, current, memory, select, onMemoryChange }: Props) {
  const [expanded, change] = useState(memory.folders);
  const [revision, refresh] = useState(0);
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
        <strong>项目文件</strong>
        <button onClick={() => refresh((r) => r + 1)} aria-label="刷新文件树" title="刷新文件树">
          <Icon name="history" size={16} />
        </button>
      </div>
      <Folder
        id={id}
        current={current}
        dir=""
        revision={revision}
        expanded={expanded}
        toggle={toggle}
        select={select}
      />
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
