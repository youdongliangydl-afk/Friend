import { useState } from 'react';
import { Icon } from '../../renderer/Icons';
import type { Message } from '../shared';
import { SnapshotTotal } from './WorkbenchDiff';
import { changedFiles, type ChangeTurn, type DiffResult } from './workbench-diff-model';
import './turn-file-summary.css';

type Props = {
  turn: ChangeTurn;
  compact?: boolean;
  lookup: (message: Message) => DiffResult | undefined;
  openFile: (path: string, id: string) => void;
  openChanges?: (turnId: string) => void;
  rewind?: () => void;
};

export function TurnFileSummary({ compact, turn, lookup, openFile, openChanges, rewind }: Props) {
  const [filesOpen, setFilesOpen] = useState(false);
  const [query, setQuery] = useState('');
  const files = changedFiles(turn.changes);
  const filterable = files.size >= 5;
  const normalizedQuery = query.trim().toLowerCase();
  const visibleFiles = [...files].filter(
    ([path]) => !filterable || !normalizedQuery || path.toLowerCase().includes(normalizedQuery),
  );
  const openOnlyMatch = () => {
    if (visibleFiles.length !== 1) return;
    const [path, versions] = visibleFiles[0];
    const message = versions.filter((version) => version.after !== undefined).at(-1);
    if (message) openFile(path, message.id);
  };
  const multipleVersions = turn.changes.length > files.size;
  return (
    <section
      className="pi-turn-file-summary"
      aria-label={turn.number ? `第 ${turn.number} 轮文件变更摘要` : '历史文件变更摘要'}
      data-turn-id={turn.id}
    >
      <div className="pi-turn-file-line">
        <Icon name="file" size={15} />
        <strong>已编辑 {files.size} 个文件</strong>
        <span className="pi-turn-file-total" title="各次已应用写入的行差异累计">
          <SnapshotTotal records={turn.changes} lookup={lookup} />
        </span>
        {multipleVersions && <small className="pi-turn-file-count">{turn.changes.length} 次写入累计</small>}
        <div className="pi-turn-file-actions">
          <button aria-expanded={filesOpen} onClick={() => setFilesOpen((open) => !open)}>
            {compact ? (filesOpen ? '收起详情' : '变更详情') : '查看文件'} <span aria-hidden="true">{filesOpen ? '⌃' : '⌄'}</span>
          </button>
          {rewind && (!compact || filesOpen) && (
            <button title="预览从此轮回退会话及文件" onClick={rewind}>
              从此轮回退
            </button>
          )}
          {openChanges && (!compact || filesOpen) && (
            <button title="查看本轮文件变更" onClick={() => openChanges(turn.id)}>
              变更 <span aria-hidden="true">›</span>
            </button>
          )}
        </div>
      </div>
      {filesOpen && (
        <div className="pi-turn-file-versions" aria-label="本轮文件版本">
          {filterable && (
            <div className="pi-turn-file-filter">
              <input
                type="search"
                aria-label="筛选文件"
                placeholder="按路径筛选"
                title="按路径筛选；唯一匹配时按回车打开最新可读版本"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key !== 'Enter' || event.nativeEvent.isComposing) return;
                  if (visibleFiles.length === 1) event.preventDefault();
                  openOnlyMatch();
                }}
              />
              <span role="status" aria-live="polite">
                命中 {visibleFiles.length}/{files.size}
              </span>
              {query && (
                <button type="button" aria-label="清除文件筛选" onClick={() => setQuery('')}>
                  清除
                </button>
              )}
            </div>
          )}
          <div className="pi-turn-file-version-list">
            {visibleFiles.map(([path, versions]) => (
              <div className="pi-turn-file-versions-row" key={path}>
                <span title={path}>{path}</span>
                <div>
                  {versions.map((message, index) => (
                    <button
                      key={message.id}
                      disabled={message.after === undefined}
                      aria-label={`查看 ${path} 本轮第 ${index + 1} 次写入`}
                      onClick={() => openFile(path, message.id)}
                    >
                      {versions.length === 1 ? '本轮版本' : `本轮第 ${index + 1} 次写入`}
                      {message.after === undefined ? ' · 快照缺失' : ''}
                    </button>
                  ))}
                </div>
              </div>
            ))}
            {!visibleFiles.length && <p className="pi-turn-file-empty">没有匹配文件</p>}
          </div>
        </div>
      )}
    </section>
  );
}
