import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Icon, type IconName } from '../../renderer/Icons';
import {
  dataKinds, type CompanionDataPreview, type CompanionProps, type DataCommand, type DataKind,
} from '../companion-contract';
import './companion-data.css';

type Panel = 'export'|'delete'|'clear'|'restore';
type Scope = Pick<DataCommand, 'kinds'|'since'|'until'>;
const labels: Record<DataKind, string> = {memories:'记忆', conversation:'对话', matters:'事项与成果'};
const fullScope = (): Scope => ({kinds: [...dataKinds]});
const headings: Record<Panel, string> = {
  export: '选取导出范围', delete: '定向删除', clear: '确认清空助理数据？', restore: '从备份恢复',
};
const confirmations: Record<CompanionDataPreview['action'], string> = {
  delete: '确认删除', clear: '确认清空', restore: '确认恢复',
};
const dateLabel = new Intl.DateTimeFormat('zh-CN', {dateStyle: 'medium'});

function dateBoundary(value: string, last = false) {
  if (!value) return undefined;
  return new Date(value + (last ? 'T23:59:59.999' : 'T00:00:00.000')).getTime();
}

function rangeLabel({since, until}: Scope) {
  if (since !== undefined && until !== undefined) return dateLabel.format(since) + ' 至 ' + dateLabel.format(until);
  if (since !== undefined) return dateLabel.format(since) + ' 起';
  if (until !== undefined) return '截至 ' + dateLabel.format(until);
  return '全部时间';
}

function DataRow({icon, title, hint, children}: {
  icon: IconName; title: string; hint?: string; children: ReactNode;
}) {
  return <div className="companion-data-row">
    <span className="companion-data-icon"><Icon name={icon} size={17}/></span>
    <div className="companion-data-row-label"><strong>{title}</strong>{hint && <small>{hint}</small>}</div>
    <div className="companion-data-row-actions">{children}</div>
  </div>;
}

export function CompanionData({view, run}: CompanionProps) {
  const [panel, setPanel] = useState<Panel>();
  const [selection, setSelection] = useState<DataKind[]>([...dataKinds]);
  const [dated, setDated] = useState(false);
  const [start, setStart] = useState('');
  const [end, setEnd] = useState('');
  const [pending, setPending] = useState(false);
  const [preview, setPreview] = useState<CompanionDataPreview>();
  const [notice, setNotice] = useState<{text: string; error?: boolean}>();
  const [previewScope, setPreviewScope] = useState<Scope>();
  const detail = useRef<HTMLElement>(null);
  const confirm = useRef<HTMLButtonElement>(null);
  const activeRequest = useRef<string | undefined>(undefined);
  const viewOwner = useRef(view.owner);
  viewOwner.current = view.owner;

  useEffect(() => {
    activeRequest.current = undefined;
    setPanel(undefined);
    setPending(false);
    setPreview(undefined);
    setNotice(undefined);
  }, [view.owner]);
  useEffect(() => { if (panel) detail.current?.focus(); }, [panel]);
  useEffect(() => {
    if (preview && !preview.blocked && preview.action === 'restore') confirm.current?.focus();
    else if (preview) detail.current?.focus();
  }, [preview]);

  const scope = {kinds: selection, since: dated ? dateBoundary(start) : undefined, until: dated ? dateBoundary(end, true) : undefined};
  const badRange = scope.since !== undefined && scope.until !== undefined && scope.since > scope.until;
  const undated = dated && !start && !end;
  const canSelect = selection.length > 0 && !badRange && !undated;
  const previewTotal = preview && Object.values(preview.counts).reduce((total, count) => total + count, 0);
  const detailDanger = panel === 'delete' || panel === 'clear';

  function open(next: Panel, withDate = false) {
    if (activeRequest.current) return;
    setPanel(next);
    setSelection([...dataKinds]);
    setDated(withDate);
    setStart('');
    setEnd('');
    setPreview(undefined);
    setPreviewScope(undefined);
    setNotice(undefined);
  }

  function close() {
    if (activeRequest.current) return;
    setPanel(undefined);
    setPreview(undefined);
    setPreviewScope(undefined);
    setNotice(undefined);
  }

  async function request(command: DataCommand) {
    if (activeRequest.current) return;
    const owner = view.owner;
    activeRequest.current = owner;
    setPending(true);
    setNotice(undefined);
    try {
      const result = await run(command);
      if (activeRequest.current !== owner || viewOwner.current !== owner) return;
      if (result.dataPreview) {
        setPreview(result.dataPreview);
        setPreviewScope({kinds: command.kinds, since: command.since, until: command.until});
      } else {
        setPreview(undefined);
        setPreviewScope(undefined);
        setPanel(undefined);
        if (result.message) setNotice({text: result.message});
      }
    } catch (error) {
      if (activeRequest.current !== owner || viewOwner.current !== owner) return;
      setNotice({
        text: error instanceof Error
          ? error.message.replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/, '')
          : '数据操作未完成，请重试。',
        error: true,
      });
      if (command.ticket) {
        setPreview(undefined);
        setPreviewScope(undefined);
      }
    } finally {
      if (activeRequest.current === owner) {
        activeRequest.current = undefined;
        setPending(false);
      }
    }
  }

  return <div className={'companion-data' + (panel ? ' companion-data-expanded' : '')}>
    <div className="companion-data-sections">
      <section>
        <h2>导出与迁移</h2>
        <div className="companion-data-group">
          <DataRow icon="file" title="导出数据" hint="对话、记忆与事项">
            <button type="button" disabled={pending} onClick={() => open('export')}>选取范围</button>
          </DataRow>
          <DataRow icon="archive" title="备份到文件" hint="保留本机的助理资料">
            <button type="button" disabled={pending} onClick={() => void request({op:'data', action:'backup', ...fullScope()})}>创建备份</button>
          </DataRow>
          <DataRow icon="workbench" title="迁移到新电脑" hint="从备份恢复助理资料">
            <button type="button" disabled={pending} onClick={() => { open('restore'); void request({op:'data', action:'restore', ...fullScope()}); }}>
              导入备份
            </button>
          </DataRow>
        </div>
      </section>
      <section>
        <h2>删除数据</h2>
        <div className="companion-data-group">
          <DataRow icon="settings" title="定向删除" hint="选择要删除的范围">
            <button type="button" disabled={pending} onClick={() => open('delete', true)}>按时间</button>
            <button type="button" disabled={pending} onClick={() => open('delete')}>按类别</button>
          </DataRow>
          <DataRow icon="archive" title="清空助理数据">
            <button type="button" className="companion-data-danger" disabled={pending}
              onClick={() => { open('clear'); void request({op:'data', action:'preview', previewFor:'clear', ...fullScope()}); }}>
              清空…
            </button>
          </DataRow>
        </div>
      </section>
      {!panel && notice && <p className={notice.error ? 'companion-data-error' : 'companion-data-notice'} role={notice.error ? 'alert' : 'status'}>
        {notice.text}
      </p>}
      {!panel && pending && <p className="companion-data-notice" role="status">正在处理…</p>}
    </div>

    {panel && <section ref={detail}
      className={'companion-data-detail' + (detailDanger ? ' companion-data-destructive' : '')}
      role="dialog" aria-labelledby="companion-data-panel-heading" tabIndex={-1}
      onKeyDown={event => {
        if (event.key === 'Escape' && !pending) { event.stopPropagation(); close(); }
      }}>
      <span className="companion-data-detail-icon"><Icon name={detailDanger ? 'archive' : 'file'} size={20}/></span>
      <h2 id="companion-data-panel-heading">{headings[panel]}</h2>
      {panel === 'clear' && <p>将永久删除此电脑上的 Friend 助理数据。</p>}
      {panel === 'restore' && pending && !preview && <p role="status">正在读取备份…</p>}
      {(panel === 'export' || panel === 'delete') && !preview &&
        <div className="companion-data-scope">
          <fieldset>
            <legend>数据类别</legend>
            {dataKinds.map(kind => <label key={kind}>
              <input type="checkbox" checked={selection.includes(kind)} disabled={pending}
                onChange={event => {
                  const checked = event.target.checked;
                  setSelection(previous => checked ? [...previous, kind] : previous.filter(item => item !== kind));
                }}/>
              {labels[kind]}
            </label>)}
          </fieldset>
          <label><input type="checkbox" checked={dated} disabled={pending}
            onChange={event => setDated(event.target.checked)}/>限定日期</label>
          {dated && <div className="companion-data-dates">
            <label>起始日期<input type="date" value={start} disabled={pending} onChange={event => setStart(event.target.value)}/></label>
            <label>结束日期<input type="date" value={end} disabled={pending} onChange={event => setEnd(event.target.value)}/></label>
          </div>}
          {badRange && <p className="companion-data-error" role="alert">结束日期须在起始日期当天或之后。</p>}
        </div>}
      {preview && <>
        {preview.action === 'delete' && previewScope && <p>{rangeLabel(previewScope)}</p>}
        <dl className="companion-data-counts">
          {dataKinds.filter(kind => previewScope?.kinds.includes(kind)).map(kind => (
            <div key={kind}><dt>{labels[kind]}</dt><dd>{preview.counts[kind]}</dd></div>
          ))}
        </dl>
        <ul className="companion-data-effects">
          {preview.details.map(text => <li key={text}>{text}</li>)}
        </ul>
        {preview.blocked && <p className="companion-data-error" role="status">{preview.blocked}</p>}
      </>}
      {notice && <p className={notice.error ? 'companion-data-error' : 'companion-data-notice'} role={notice.error ? 'alert' : 'status'}>
        {notice.text}
      </p>}
      <div className="companion-data-detail-actions">
        <button type="button" disabled={pending} onClick={close}>取消</button>
        {preview && previewScope && <button ref={confirm} type="button"
          className={detailDanger ? 'companion-data-primary-danger' : 'companion-data-primary'}
          disabled={pending || !!preview.blocked || preview.action === 'delete' && !previewTotal}
          onClick={() => void request({op:'data', action:preview.action, ticket:preview.ticket, ...previewScope})}>
          {pending ? '正在处理…' : confirmations[preview.action]}
        </button>}
        {!preview && panel === 'export' && <button type="button" className="companion-data-primary"
          disabled={pending || !canSelect} onClick={() => void request({op:'data', action:'export', ...scope})}>导出…</button>}
        {!preview && panel === 'delete' && <button type="button" className="companion-data-primary"
          disabled={pending || !canSelect} onClick={() => void request({op:'data', action:'preview', ...scope})}>预览影响</button>}
        {!preview && panel === 'clear' && <button type="button" className="companion-data-primary"
          disabled={pending} onClick={() => void request({op:'data', action:'preview', previewFor:'clear', ...fullScope()})}>
          {pending ? '正在核对…' : '重新预览'}
        </button>}
        {!preview && panel === 'restore' && !pending && <button type="button" className="companion-data-primary"
          onClick={() => void request({op:'data', action:'restore', ...fullScope()})}>选择备份</button>}
      </div>
    </section>}
  </div>;
}
