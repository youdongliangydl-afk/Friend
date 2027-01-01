import { useEffect, useRef, useState } from 'react';
import { Icon } from '../../renderer/Icons';
import type { BotAct, BotContent, BotFile, BotGroup } from '../bots-contract';
import { botError, fileVersions, latestFiles } from './BotsWorkspace-model';
import { staticTemplate } from './static-work-page';

function staticPreview(text: string) {
  const template = staticTemplate(text);
  // The iframe has scripting disabled, so remove content whose meaning in the parser depends on that flag.
  template.content.querySelectorAll('noscript').forEach(node => node.remove());
  return `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:; form-action 'none'; base-uri 'none'"><style>html{background:white;scrollbar-width:thin}</style></head><body>${template.innerHTML}</body></html>`;
}

function FileBody({ content }: { content: BotContent }) {
  if (content.format === 'html') {
    return <iframe className="bots-file-html" title={content.name} sandbox="" referrerPolicy="no-referrer"
      srcDoc={staticPreview(content.text ?? '')} />;
  }
  if (content.format === 'xlsx') {
    return <div className="bots-sheet-scroll">
      <table className="bots-sheet" aria-label={content.name}>
        <tbody>
          {content.rows?.map((row, i) =>
            <tr key={i}>
              <th scope="row">{i + 1}</th>
              {row.map((cell, j) => <td key={j} data-numeric={typeof cell === 'number' || undefined}>{cell}</td>)}
            </tr>,
          )}
        </tbody>
      </table>
    </div>;
  }
  return <pre className="bots-file-text">{content.text ?? ''}</pre>;
}

function SelectedFile({ file, act }: { file: BotFile; act: BotAct }) {
  const [result, setResult] = useState<{ content: BotContent } | { error: string }>();
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let current = true;
    act({ type: 'preview', groupId: file.groupId, fileId: file.id }).then(reply => {
      if (current) setResult(reply.preview ? { content: reply.preview } : { error: '文件暂不可预览。' });
    }).catch(error => {
      if (current) setResult({ error: botError(error, '无法读取文件。') });
    });
    return () => { current = false; };
  }, [act, attempt, file.groupId, file.id]);
  return (
    <div className="bots-file-body">
      {!result ? <p className="bots-empty-note" role="status">正在读取文件…</p> : (
        'content' in result ? <FileBody content={result.content} /> :
        <div className="bots-file-failure">
          <p className="bots-error-text" role="alert">{result.error}</p>
          <button type="button" className="pi-button" onClick={() => {
            setResult(undefined);
            setAttempt(n => n + 1);
          }}>重试预览</button>
        </div>
      )}
    </div>
  );
}

export function BotsWorkspaceFiles({ group, fileId, act, onSelect, onClose, onRevise, authorName }: {
  group: BotGroup;
  fileId?: string;
  act: BotAct;
  onSelect: (id: string) => void;
  onClose: () => void;
  onRevise: (id: string) => void;
  authorName: (id: string) => string | undefined;
}) {
  const files = latestFiles(group.files);
  const file = group.files.find(item => item.id === fileId) ?? files[0];
  const versions = fileVersions(group.files, file);
  const [expanded, setExpanded] = useState(false);
  const [exportState, setExportState] = useState<{ fileId: string; text: string; error?: boolean }>();
  const [exporting, setExporting] = useState(false);
  const exportPending = useRef(false);
  async function exportFile(selected: BotFile) {
    if (exportPending.current) return;
    exportPending.current = true;
    setExporting(true);
    setExportState(undefined);
    try {
      const reply = await act({ type: 'export', groupId: group.id, fileId: selected.id });
      if (reply.exported) setExportState({ fileId: selected.id, text: '已导出' });
    } catch (error) {
      setExportState({ fileId: selected.id, text: botError(error, '导出失败。'), error: true });
    } finally {
      exportPending.current = false;
      setExporting(false);
    }
  }

  return (
    <aside className="bots-context bots-files" aria-label="群文件" data-expanded={expanded || undefined}>
      <header className="bots-file-header">
        <div className="bots-file-tabs" aria-label="文件">
          {files.map(item => <button type="button" key={item.id} className="pi-button"
            aria-pressed={item.name === file?.name} onClick={() => onSelect(item.id)} title={item.name}>
            <Icon name="file" size={16} /><span>{item.name}</span>
          </button>)}
        </div>
        {file && <button type="button" className="pi-icon-button" title={expanded ? '退出放大' : '放大预览'}
          aria-label={expanded ? '退出放大' : '放大预览'} onClick={() => setExpanded(value => !value)}>
          <Icon name="workbench" size={17} />
        </button>}
        <button type="button" className="pi-icon-button" title="关闭群文件" aria-label="关闭群文件" onClick={onClose}>
          <span aria-hidden="true">×</span>
        </button>
      </header>
      {file ? <>
        <SelectedFile key={file.id} file={file} act={act} />
        <footer className="bots-file-footer">
          <span>{authorName(file.botId)}</span>
          {versions.length > 1 ? <select aria-label="文件版本" value={file.id} onChange={event => onSelect(event.target.value)}>
            {versions.map(item => <option key={item.id} value={item.id}>第 {item.version} 版</option>)}
          </select> : <span>第 {file.version} 版</span>}
          <div className="bots-file-actions">
            <button type="button" className="pi-button" disabled={exporting} onClick={() => void exportFile(file)}>导出</button>
            {versions[0]?.id === file.id ? <button type="button" className="pi-button" onClick={event => {
              const layout = event.currentTarget.closest('.bots-room-main');
              setExpanded(false);
              onRevise(file.id);
              if (layout && layout.clientWidth < 575) onClose();
            }}><Icon name="compose" size={15} />在群里改</button> :
            <button type="button" className="pi-button" onClick={() => {
              const latest = versions[0];
              if (latest) onSelect(latest.id);
            }}>打开最新版</button>}
          </div>
          {exportState?.fileId === file.id && <p className={exportState.error ? 'bots-error-text' : undefined}
            role={exportState.error ? 'alert' : 'status'}>{exportState.text}</p>}
        </footer>
      </> : <p className="bots-empty-note">还没有群文件</p>}
    </aside>
  );
}
