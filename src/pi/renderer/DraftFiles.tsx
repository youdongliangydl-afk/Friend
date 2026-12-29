import { useEffect, useRef, useState } from 'react';
import { nameOf } from './Conversation';
import { mergeDraftPaths } from './mention-options';

export function replaceDraftFile(project: string, current: string[], original: string, replacement?: string) {
  if (!current.includes(original)) return current;
  if (!replacement) return current.filter(p => p !== original);
  return mergeDraftPaths(project, current.map(path => path === original ? replacement : path));
}

// Only native file identity and the issuing project decide whether a path is usable.
// A response for another session, or an older selection of the same path, is stale.
export function useDraftFiles(id: string, project: string, paths: string[], restored: string[]) {
  const [issues, setIssues] = useState<string[]>([]);
  const [revision, setRevision] = useState(0);
  const recheck = () => setRevision(n => n + 1);
  const signature = JSON.stringify(paths);
  const live = useRef({ id, project, paths, restored });
  live.current = { id, project, paths, restored };
  useEffect(() => {
    const selected: string[] = JSON.parse(signature);
    if (!selected.length) {
      setIssues(state => state.length ? [] : state);
      return;
    }
    let request = 0;
    function check() {
      const token = ++request;
      void window.friendPi.unavailableDraftFiles(id, selected).then(value => {
        if (token === request) setIssues(value);
      }, () => {
        if (token === request) setIssues(selected);
      });
    }
    check();
    window.addEventListener('focus', check);
    return () => { request++; window.removeEventListener('focus', check); };
  }, [id, project, signature, revision]);
  const failed = [...new Set([...restored, ...paths.filter(path => issues.includes(path))])];
  const available = paths.filter(path => !failed.includes(path));
  return { failed, available, recheck, live };
}

export function DraftFileProblems({ failed, ready, disabled, remove, retry }: {
  failed: string[];
  ready: number;
  disabled: boolean;
  remove: (path: string) => void;
  retry: (path: string) => void;
}) {
  if (!failed.length) return null;
  return <div className="pi-draft-problems" role="alert">
    <div>本次资料 · {failed.length + ready} 份 <span>{ready} 份已就绪</span></div>
    {failed.map(path => <div className="pi-draft-problem" key={path}>
      <span title={path}>{nameOf(path)} · 已变化或无法读取</span>
      <button type="button" disabled={disabled} aria-label={'重选 ' + nameOf(path)} onClick={() => retry(path)}>重选</button>
      <button type="button" disabled={disabled} aria-label={'移除 ' + nameOf(path)} onClick={() => remove(path)}>移除</button>
    </div>)}
  </div>;
}
