import { useMemo, useRef, useState } from 'react';
import { Icon } from '../../renderer/Icons';
import type { Pending } from '../shared';
import type { Act } from './Conversation';
import { errorText } from './personal-bridge';
import { compareSnapshot, diffRows } from './workbench-diff-model';

export function FileReviewTarget({ path, detail, detailId, destination }: {
  path: string; detail?: string; detailId?: string; destination?: boolean;
}) {
  const split = path.lastIndexOf('/') + 1;
  return <span className="pa-file-target" data-destination={destination}>
    <Icon name={destination ? 'copy' : 'file'} size={19}/>
    <span>
      <strong>{destination && '另存为　'}<bdi>{path.slice(split) || path}</bdi></strong>
      {(detail || split > 0) && <small>
        {split > 0 && split < path.length && <bdi>{path.slice(0, split)}</bdi>}
        {detail && <span id={detailId}>{detail}</span>}
      </small>}
    </span>
  </span>;
}

export function PersonalFileApproval({ pending, sessionId, act, replaced, onFileReceipt }: {
  pending: Pending; sessionId: string; act: Act; replaced: boolean; onFileReceipt?: (message: string) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const inFlight = useRef(false);
  const { target, before, after, personalFile, title, detail } = pending;
  const replace = pending.risk === 'write' && !!target && before !== undefined && after !== undefined;
  const copy = replace && personalFile?.destination;
  const remove = pending.risk === 'delete' && !!target && !!title?.trim() && !!detail?.trim();
  const diff = useMemo(() => compareSnapshot({ before, after }), [before, after]);
  const examples = useMemo(() => 'parts' in diff ?
    diffRows(diff).flatMap(row => row.kind === 'change' ? [row] : []).slice(0, 3) : [], [diff]);

  async function answer(action: 'copy' | 'allow' | 'cancel') {
    if (inFlight.current || (action === 'copy' && !copy) || (action === 'allow' && !replace && !remove)) return;
    inFlight.current = true;
    setBusy(true);
    setError('');
    try {
      if (action === 'copy') {
        const receipt = await act({ type: 'savePersonalCopy', id: sessionId, requestId: pending.id });
        onFileReceipt?.(receipt.message || '另存结果待核实');
      } else {
        await act({ type: 'answer', id: sessionId, requestId: pending.id, value: action === 'allow' });
      }
    } catch (reason) {
      setError(reason instanceof Error ? errorText(reason) : '操作结果待核实');
      setBusy(false);
      inFlight.current = false;
    }
  }

  return <div className="pi-pending-card pa-file-review" data-request-id={pending.id}>
    <section className="pi-pending-body" aria-label="文件改动">
      {target && <FileReviewTarget path={target} detail={personalFile &&
        '最后修改 ' + new Date(personalFile.modified).toLocaleString('zh-CN')} />}
      {replaced && <p>旧稿已撤回</p>}
      {replace ? <>
        {pending.tool === 'project_publish' && <p>{title}</p>}
        {!!examples.length && <div className="pa-file-diff">
          {examples.map((row, index) => <div key={index}>
            {row.before && <code><span>原第 {row.before.number} 行</span><bdi>{row.before.text.slice(0, 160)}{row.before.text.length > 160 && '…'}</bdi></code>}
            {row.after && <code className="pa-file-added"><span>新第 {row.after.number} 行</span><bdi>{row.after.text.slice(0, 160)}{row.after.text.length > 160 && '…'}</bdi></code>}
          </div>)}
        </div>}
        <details className="pi-pending-preview">
          <summary>对比全文<small>{'parts' in diff ? `新增 ${diff.plus} 行，移除 ${diff.minus} 行` : diff.reason}</small></summary>
          <div className="pi-code-diff">
            <div><small>当前文件</small><pre tabIndex={0} aria-label="当前文件全文">{before || '（空文件）'}</pre></div>
            <div><small>准备保存的版本</small><pre tabIndex={0} aria-label="准备保存的版本全文">{after || '（空文件）'}</pre></div>
          </div>
        </details>
        <p className="pa-file-impact">覆盖原文件可能无法撤销</p>
        {copy && <FileReviewTarget path={copy} destination />}
      </> : remove ? <>
        {title !== target && <strong>{title}</strong>}
        {detail !== title && detail !== target && <p className="pa-file-impact">{detail}</p>}
      </> : <p>文件改动待核实</p>}
      {error && <p className="pi-danger" role="alert">{error}</p>}
      <div className="pi-pending-actions">
        {copy && <button type="button" className="pi-button pi-primary" disabled={busy}
          onClick={() => void answer('copy')}>另存副本</button>}
        {(replace || remove) && <button type="button" className="pi-button pa-file-destructive" disabled={busy}
          onClick={() => void answer('allow')}>{replace ? '覆盖原文件' : '确认删除'}</button>}
        <button type="button" className="pi-button" disabled={busy} onClick={() => void answer('cancel')}>取消</button>
      </div>
    </section>
  </div>;
}
