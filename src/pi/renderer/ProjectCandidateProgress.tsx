import { useEffect, useState } from 'react';
import type { CandidateProgress } from '../project-candidate-contract';
import './project-candidate-dialog.css';

const stateLabel = {
  unchanged: '已包含候选改动',
  published: '与写回记录一致',
  changed: '写回后已变化或缺失',
  conflict: '冲突待处理',
  mergeable: '可预览合并',
  unavailable: '请核对原始差异和恢复目录',
  'delete-kept': '候选拟删除，原文件内容未变',
  'delete-changed': '候选拟删除，原路径内容或类型已变化',
  'delete-missing': '候选拟删除，核对时未找到原路径',
};
const testLabel = {
  missing: '这项分工还没有后续测试记录。',
  passed: '这项分工最近的项目测试通过，版本与本次核对一致。',
  stale: '测试回执早于最后写入或版本已变化，需要复验。',
  unconfirmed: '暂无可确认通过的同版测试，请核对执行记录。',
};
const kindLabel = { plain: '普通目录', git: 'Git 仓库', linked: 'Git 关联工作树' };

type Actions = {
  open: (path: string) => void;
  onDraft?: (request: string) => void;
};

export function CandidateProgressSummary({ progress, open, onDraft }: Actions & { progress: CandidateProgress }) {
  const { files, version, test, kind, omitted, incomplete } = progress;
  const included = files.filter(file => file.state === 'unchanged' || file.state === 'published');
  const pending = files.filter(file => !included.includes(file));
  const unresolved = pending.length + omitted;
  const request = `请先核对 package.json（SHA-256 ${progress.testManifest}），仅在文件一致且已获授权时用 run_tests 复验当前项目。不要改文件或运行其他命令。请报告测试结果，对比实测版本与目标版本 ${version}，版本不符时保留待复验状态。`;
  return (
    <section className="pi-candidate-progress" aria-label="候选处理进度">
      <strong>{unresolved ? `${unresolved} 项待核对` : progress.integratedVersion
        ? '已核对的路径与写回记录一致' : '已核对的文件均包含候选改动'}</strong>
      {progress.integratedVersion && progress.integratedVersion !== version &&
        <p>项目已变化。原集成版本 <code title={progress.integratedVersion}>{progress.integratedVersion.slice(0, 12)}</code></p>}
      <span>{kindLabel[kind]} · 本次核对版本 <code title={version}>{version.slice(0, 12)}</code></span>
      {incomplete && <p role="alert">有写入记录缺失或结果未确认。请核实项目和恢复目录，勿重复写入。</p>}
      {omitted > 0 && <p>原回执未展开的 {omitted} 项需在恢复目录核对。</p>}
      <ul>
        {[...pending, ...included].map(file => (
          <li key={file.path}>
            <div>
              <code>{file.path}</code> · {stateLabel[file.state]}
              {file.resolutions.map((row, index) => (
                <small key={index}>
                  {row.action === 'save-copy' ? <>副本 <code>{row.path}</code> </> : '合并结果'}
                  {row.state === 'matches' ? '与写入记录一致' : row.state === 'changed' ? '已变化或缺失' : '待核实，勿重复写入'}
                </small>
              ))}
            </div>
            {(file.state === 'mergeable' || file.state === 'conflict') && (
              <button type="button" className="pi-candidate-open" aria-label={`继续审阅 ${file.path}`}
                onClick={() => open(file.path)}>继续审阅</button>
            )}
          </li>
        ))}
      </ul>
      <p>{testLabel[test]}{!progress.integratedVersion && unresolved > 0 && ' 测试结果只对应当前项目，另存副本不会解决原文件冲突。'}</p>
      {test !== 'passed' && !incomplete && (progress.testManifest ? (
        <div>
          <p>{onDraft
            ? '处理完改动后，请核实 package.json 的测试脚本，在本会话用 run_tests 复验，再刷新核对。'
            : '处理完改动后，在下方找到对应分工，选择「在 Work 打开」进行复验，再回到这里刷新核对。'}</p>
          {onDraft && <button type="button" className="pi-candidate-open" onClick={() => onDraft(request)}>
            将复验请求追加到草稿
          </button>}
        </div>
      ) : <p>未能核实可用的 package.json 测试脚本。请按项目约定单独复验。</p>)}
    </section>
  );
}

/** No scan on opening history. Only an explicit check or a confirmed write refreshes this receipt. */
export function ProjectCandidateProgress({ sessionId, messageId, writes, ...actions }: Actions & {
  sessionId: string; messageId: string; writes: number;
}) {
  const [attempt, setAttempt] = useState(0);
  const [progress, setProgress] = useState<CandidateProgress>();
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  useEffect(() => {
    if (!attempt && !writes) return;
    let live = true;
    setLoading(true);
    setError('');
    setProgress(undefined);
    window.friendPi.projectCandidate({ op: 'inspect', sessionId, messageId })
      .then(result => { if (live) setProgress(result); })
      .catch(reason => { if (live) setError(reason instanceof Error ? reason.message : '无法核对当前项目。'); })
      .finally(() => { if (live) setLoading(false); });
    return () => { live = false; };
  }, [sessionId, messageId, attempt, writes]);
  return (
    <>
      <button type="button" className="pi-candidate-open" disabled={loading} onClick={() => setAttempt(n => n + 1)}>
        {loading ? '正在核对项目…' : attempt || writes ? '刷新核对' : '核对处理进度'}
      </button>
      {error && <p role="alert">{error}</p>}
      {progress && <CandidateProgressSummary progress={progress} {...actions} />}
    </>
  );
}
