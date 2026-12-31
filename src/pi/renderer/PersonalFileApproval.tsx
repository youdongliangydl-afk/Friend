import { useMemo, useRef, useState } from 'react';
import { Icon } from '../../renderer/Icons';
import type { Pending } from '../shared';
import type { Act } from './Conversation';
import { errorText } from './personal-bridge';
import { compareSnapshot, diffRows } from './workbench-diff-model';

type Stage = 'choose' | 'copy' | 'replace';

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
  const [stage, setStage] = useState<Stage>('choose');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const inFlight = useRef(false);
  const { target, before, after, personalFile } = pending;
  // Deletion can only be confirmed through a host-issued, versioned trash decision.
  const replace = pending.risk === 'write' && !!target && before !== undefined && after !== undefined;
  const copy = replace && personalFile?.destination;
  const diff = useMemo(() => compareSnapshot({ before, after }), [before, after]);
  const examples = useMemo(() => 'parts' in diff ?
    diffRows(diff).flatMap(row => row.kind === 'change' ? [row] : []).slice(0, 3) : [], [diff]);

  async function answer(action: 'copy' | 'replace' | 'cancel') {
    if (inFlight.current || (action !== 'cancel' && (action !== stage || !replace))) return;
    inFlight.current = true;
    setBusy(true);
    setError('');
    try {
      if (action === 'copy') {
        if (!copy) throw Error('请重新核对副本位置。');
        const receipt = await act({ type: 'savePersonalCopy', id: sessionId, requestId: pending.id });
        onFileReceipt?.(receipt.message || '请核对副本是否已保存。');
      } else {
        await act({ type: 'answer', id: sessionId, requestId: pending.id, value: action === 'replace' });
      }
    } catch (reason) {
      setError(reason instanceof Error ? errorText(reason) : '操作未确认，请重新核对。');
      setBusy(false);
      inFlight.current = false;
    }
  }

  return <div className="pi-pending-card pa-file-review" data-request-id={pending.id}>
    <section className="pi-pending-body" aria-label="文件改动">
      {target && <FileReviewTarget path={target} detail={personalFile &&
        '最后修改 ' + new Date(personalFile.modified).toLocaleString('zh-CN')} />}
      {replaced && <p>旧稿已撤回，请核对新稿。</p>}
      {replace ? <>
        {personalFile && !copy && <p>无法在原文件夹另存副本。</p>}
        {pending.tool === 'project_publish' && <p>{pending.title}。{pending.detail}</p>}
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
        {stage === 'copy' && copy ? <>
          <FileReviewTarget path={copy} destination detail="保留原件" />
          {pending.tool === 'project_publish' && <p>本批其他改动不会写入。</p>}
        </> : <p className="pa-file-impact">仅对当前版本生效，覆盖后可能无法撤销。</p>}
      </> : <p>无法确认文件改动，请取消后重新核对。</p>}
      {error && <p className="pi-danger" role="alert">{error}</p>}
      <div className="pi-pending-actions">
        {stage === 'choose' ? <>
          {copy && <button type="button" className="pi-button pi-primary" disabled={busy}
            onClick={() => setStage('copy')}>另存副本</button>}
          {replace && <button type="button" className="pi-button" disabled={busy}
            onClick={() => setStage('replace')}>核对覆盖原文件</button>}
        </> : <>
          <button type="button" className={stage === 'copy' ? 'pi-button pi-primary' : 'pi-button pa-file-destructive'}
            disabled={busy} onClick={() => void answer(stage)}>{stage === 'copy' ? '确认另存副本' : '确认覆盖原文件'}</button>
          <button type="button" className="pi-button" disabled={busy} onClick={() => { setStage('choose'); setError(''); }}>返回</button>
        </>}
        <button type="button" className="pi-button" disabled={busy} onClick={() => void answer('cancel')}>取消</button>
      </div>
    </section>
  </div>;
}
