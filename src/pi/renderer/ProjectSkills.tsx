import { useEffect, useRef, useState } from 'react';
import type { Session } from '../shared';
import type { ProjectSkillAction, ProjectSkillDetail, ProjectSkillSummary } from '../work-skill';
import './project-skills.css';

interface Props {
  project: Session;
  initial: 'list' | 'find';
  errorText: (error: unknown) => string;
  onDraft: (text: string) => Promise<void>;
}

export function projectResourceLabel(file: string) {
  if (file === 'SKILL.md') return '技能说明';
  if (file.startsWith('scripts/') || /\.(?:sh|ts|js|py|rb|ps1)$/iu.test(file)) return '配套脚本';
  if (file.startsWith('templates/')) return '输出模板';
  return '配套文件';
}

export function ProjectSkills({ project, initial, onDraft, errorText }: Props) {
  const [items, setItems] = useState<ProjectSkillSummary[]>([]);
  const [issues, setIssues] = useState<string[]>([]);
  const [searched, setSearched] = useState(false);
  const [detail, show] = useState<ProjectSkillDetail>();
  const [preview, read] = useState<{ file: string; content: string }>();
  const [busy, setBusy] = useState(false);
  const [error, report] = useState('');
  const generation = useRef(0);
  const { id, workspace } = project;
  async function run(selection: ProjectSkillAction) {
    const serial = ++generation.current;
    setBusy(true);
    report('');
    read(undefined);
    try {
      const result = await window.friendPi.workSkill({ op: 'project', id, workspace, ...selection });
      if (generation.current !== serial) return;
      switch (result.status) {
        case 'projectList':
          setItems(result.items);
          setIssues(result.issues);
          setSearched(selection.action === 'find');
          show(undefined);
          break;
        case 'projectDetail':
          show(result.item);
          setItems(values => values.map(row => row.path === result.item.path ? result.item : row));
          break;
        case 'projectPreview':
          if (selection.action === 'preview') read({ file: selection.file, content: result.content });
          break;
        case 'projectDraft':
          await onDraft(result.text);
          break;
        default: throw Error('请重新查找项目技能。');
      }
    } catch (reason) {
      if (generation.current === serial) report(errorText(reason));
    } finally {
      if (generation.current === serial) setBusy(false);
    }
  }
  useEffect(() => {
    void run({ action: initial });
    return () => { generation.current++; };
  }, [id, workspace, initial]);
  const version = detail && { path: detail.path, revision: detail.revision };
  return <>
    <div className="ws-body ws-project">
      <div className="ws-actions">
        <small>{workspace}</small>
        <button type="button" disabled={busy} className="ws-link"
          onClick={() => void run({ action: 'find' })}>查找项目技能</button>
      </div>
      {detail && version ? <div className="ws-project-card">
        <div className="ws-project-heading">
          <div className="ws-project-title">{detail.name}<small>{detail.path}/</small></div>
          <span>{detail.enabled ? (detail.issue ? '待核对' : '已启用') : '未启用'}</span>
        </div>
        {detail.description && <p>{detail.description}</p>}
        {detail.issue && <p role="alert" className="pi-danger">{detail.issue}</p>}
        {detail.files.map(file => <div key={file} className="ws-project-resource">
          <div className="ws-project-file">
            <small>{projectResourceLabel(file)}</small>
            <span>{file}</span>
            <button type="button" className="ws-link" disabled={busy} aria-expanded={preview?.file === file}
              aria-label={(preview?.file === file ? '收起 ' : '查看 ') + file}
              onClick={() => preview?.file === file ? read(undefined) : void run({ action: 'preview', ...version, file })}>
              {preview?.file === file ? '收起' : '查看'}
            </button>
          </div>
          {preview?.file === file && <pre>{preview.content || '空文件'}</pre>}
        </div>)}
      </div> : <>
        {issues.map(issue => <p key={issue} role="alert" className="pi-danger">{issue}</p>)}
        {!busy && !error && !items.length && <p>{searched ? '未找到项目技能' : '本项目暂无已启用技能'}</p>}
        {items.map(item => <div key={item.path} className="ws-row ws-project-card">
          <button type="button" className="ws-name" disabled={busy}
            onClick={() => void run({ action: 'inspect', path: item.path })}>
            {item.name}<small>{item.path}/</small>
          </button>
          <span>{item.enabled ? (item.issue ? '待核对' : '已启用') : '未启用'}</span>
        </div>)}
      </>}
      {busy && <p role="status">正在核对…</p>}
      {error && <p role="alert" className="pi-danger">{error}</p>}
    </div>
    {detail && version && <footer className="ws-actions">
      <button type="button" className="pi-button" disabled={busy}
        onClick={() => { show(undefined); read(undefined); report(''); }}>返回列表</button>
      {detail.enabled ? <>
        <button type="button" className="ws-link" disabled={busy}
          onClick={() => void run({ action: 'disable', ...version })}>关闭技能</button>
        <button type="button" className="pi-button pi-primary" disabled={busy || !!detail.issue}
          onClick={() => void run({ action: 'draft', ...version })}>填入草稿</button>
      </> : <button type="button" className="pi-button pi-primary" disabled={busy || !!detail.issue}
        onClick={() => void run({ action: 'enable', ...version })}>仅为此项目启用</button>}
    </footer>}
  </>;
}
