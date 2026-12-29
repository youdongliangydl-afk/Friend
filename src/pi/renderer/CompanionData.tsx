import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Icon, type IconName } from '../../renderer/Icons';
import {
  dataKinds, type CompanionDataPreview, type CompanionProps, type DataCommand, type DataKind,
} from '../companion-contract';
import './companion-data.css';

type Panel = 'export'|'migrate'|'delete'|'profile'|'clear'|'restore';
type Scope = Pick<DataCommand, 'kinds'|'since'|'until'|'includeProfile'>;
const labels: Record<DataKind, string> = {memories:'助理记忆', conversation:'主对话记录', matters:'事项、成果与长期目标'};
const fullScope = (): Scope => ({kinds: [...dataKinds]});
const personalScope = (): Scope => ({kinds:['memories'], includeProfile:true});
const headings: Record<Panel, string> = {
  export:'导出可阅读副本', migrate:'备份或恢复', delete:'定向删除',
  profile:'核对清除范围', clear:'核对全部助理数据', restore:'核对恢复差异',
};
const dateLabel = new Intl.DateTimeFormat('zh-CN', {dateStyle:'medium'});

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

function unaffected(scope: Scope, clear: boolean) {
  const kept = ['项目原文件', '普通 Work 会话', '已导出的副本', '禁记规则'];
  if (!scope.kinds.includes('conversation')) kept.push('主对话历史');
  if (!scope.kinds.includes('matters')) kept.push('事项和成果');
  if (!scope.kinds.includes('memories')) kept.push('助理记忆正文');
  if (!scope.includeProfile && !clear) kept.push('个人资料与关注规则');
  if (!clear) kept.push('来源授权');
  return kept.join('、') + '不受影响。';
}

export function CompanionData({view, run, erasePage}: CompanionProps & {erasePage?: boolean}) {
  const [panel, setPanel] = useState<Panel>();
  const [selection, setSelection] = useState<DataKind[]>([...dataKinds]);
  const [includeProfile, setIncludeProfile] = useState(true);
  const [readable, setReadable] = useState(true);
  const [dated, setDated] = useState(false);
  const [start, setStart] = useState('');
  const [end, setEnd] = useState('');
  const [pending, setPending] = useState(false);
  const [preview, setPreview] = useState<CompanionDataPreview>();
  const [notice, setNotice] = useState<{text: string; error?: boolean}>();
  const [previewScope, setPreviewScope] = useState<Scope>();
  const [final, setFinal] = useState(false);
  const detail = useRef<HTMLElement>(null);
  const activeRequest = useRef<string | undefined>(undefined);
  const viewOwner = useRef(view.owner);
  viewOwner.current = view.owner;
  const started = useRef(false);

  useEffect(() => {
    if (erasePage && !started.current) {
      started.current = true;
      previewRemoval('profile');
    }
  }, [erasePage]);
  useEffect(() => { if (panel) detail.current?.focus(); }, [panel, preview, final]);

  const scope: Scope = {
    kinds: selection, since: dated ? dateBoundary(start) : undefined, until: dated ? dateBoundary(end, true) : undefined,
    ...(panel === 'export' && includeProfile && selection.includes('memories') && !dated && {includeProfile:true}),
  };
  const badRange = scope.since !== undefined && scope.until !== undefined && scope.since > scope.until;
  const undated = dated && !start && !end;
  const canSelect = selection.length > 0 && !badRange && !undated;
  const previewTotal = preview && Object.values(preview.counts).reduce((total, count) => total + count, 0)
    + (preview.profileCounts?.fields ?? 0) + (preview.profileCounts?.rules ?? 0);
  const danger = panel === 'profile' || panel === 'delete' || panel === 'clear';

  function resetPreview() {
    setFinal(false);
    setPreview(undefined);
    setPreviewScope(undefined);
  }
  function open(next?: Panel, withDate = false) {
    if (activeRequest.current) return;
    setPanel(next);
    setSelection([...dataKinds]);
    setDated(withDate);
    setIncludeProfile(true);
    setReadable(true);
    setStart('');
    setEnd('');
    resetPreview();
    setNotice(undefined);
  }

  function previewRemoval(next: 'profile'|'clear') {
    open(next);
    void request({op:'data', action:'preview', ...(next === 'profile' ? personalScope() : fullScope()),
      previewFor:next === 'clear' ? 'clear' : 'delete'});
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
        setFinal(false);
        setPreview(result.dataPreview);
        setPreviewScope({kinds: command.kinds, since: command.since, until: command.until,
          includeProfile:command.includeProfile});
      } else {
        resetPreview();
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
      if (command.ticket) resetPreview();
    } finally {
      if (activeRequest.current === owner) {
        activeRequest.current = undefined;
        setPending(false);
      }
    }
  }

  const anchor = erasePage ? '清除个人数据' : '导出与迁移';
  return <div className="companion-data" data-pref-anchor={anchor}>
    {!panel && <div className="companion-data-sections">
      {notice && <p className={notice.error ? 'companion-data-error' : 'companion-data-notice'}
        role={notice.error ? 'alert' : 'status'}>{notice.text}</p>}
      {!erasePage && <section>
        {erasePage === undefined && <h2>导出与迁移</h2>}
        <div className="companion-data-tiles">
          <button type="button" onClick={() => open('export')}>
            <Icon name="file" size={22}/><strong>导出可阅读副本</strong>
            <small>带走一份可阅读的记录，供个人留存。</small><span>选择范围 ›</span>
          </button>
          <button type="button" onClick={() => open('migrate')}>
            <Icon name="workbench" size={22}/><strong>备份或恢复</strong>
            <small>迁移到新电脑，核对哪些内容需要另存。</small><span>核对范围 ›</span>
          </button>
        </div>
        <p className="companion-data-notice">只包含已保存的助理记录与受支持的文字快照。项目原件和附件请另存。</p>
      </section>}
      {erasePage !== false && <section>
        {erasePage === undefined && <h2>清除个人数据</h2>}
        <div className="companion-data-group">
          <DataRow icon="single" title="助理记忆与关注规则" hint="保留主对话、事项与项目文件">
            <button type="button" onClick={() => previewRemoval('profile')}>核对清除范围</button>
          </DataRow>
          <DataRow icon="settings" title="定向删除" hint="选择要删除的记录">
            <button type="button" onClick={() => open('delete', true)}>按时间</button>
            <button type="button" onClick={() => open('delete')}>按类别</button>
          </DataRow>
          <DataRow icon="archive" title="清空助理数据" hint="同时清除主对话、事项、目标并重置助理设置">
            <button type="button" className="companion-data-danger" onClick={() => previewRemoval('clear')}>核对全部…</button>
          </DataRow>
        </div>
      </section>}
    </div>}

    {panel && <section key={final ? 'final' : 'review'} ref={detail}
      className={'companion-data-detail' + (danger ? ' companion-data-destructive' : '')}
      role={final ? 'alertdialog' : 'dialog'} aria-labelledby="companion-data-panel-heading" tabIndex={-1}
      onKeyDown={event => {
        if (event.key === 'Escape' && !pending) { event.stopPropagation(); if (final) setFinal(false); else open(); }
      }}>
      <h2 id="companion-data-panel-heading">{final
        ? panel === 'clear' ? '确认清空全部助理数据？' : panel === 'profile' ? '确认清除个人数据？' : '确认永久删除所选记录？'
        : headings[panel]}</h2>
      {panel === 'profile' && !final && <p>清除后，助理将不再参考这些已保存的个人信息。</p>}
      {panel === 'clear' && <p>将永久删除此电脑上的 Friend 助理数据。</p>}
      {panel === 'migrate' && <>
        <p>在这台电脑上备份，再到新电脑选择备份并核对恢复差异。可阅读副本无法用于恢复。</p>
        <DataRow icon="chat" title="主对话文字、记忆和事项历史" hint="只迁移已保存、受支持的文字快照，单份成果正文最多 1 MiB。">
          <span>可迁移</span>
        </DataRow>
        <DataRow icon="folder" title="Work 项目原件、PDF 和附件" hint="请自行复制到新设备，历史缺失内容无法补回。">
          <span>需另存</span>
        </DataRow>
        <DataRow icon="shield" title="账号、权限和偏好" hint="重新连接服务并授权。称呼、关注和不推荐规则可先导出副本，在新电脑重新设置。">
          <span>需重设</span>
        </DataRow>
      </>}
      {panel === 'restore' && pending && !preview && <p role="status">正在读取备份…</p>}
      {(panel === 'export' || panel === 'delete') && !preview && <>
        {panel === 'export' && <p>导出所选内容，保留本机记录。原件、二进制附件与账号凭据不包含在内。副本可能含个人信息，请妥善保管。</p>}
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
            {panel === 'export' && selection.includes('memories') && !dated &&
              <label><input type="checkbox" disabled={pending} checked={includeProfile}
                onChange={event => setIncludeProfile(event.target.checked)}/>同时导出个人资料与关注规则</label>}
          </fieldset>
          {panel === 'export' && <label>副本格式
            <select disabled={pending} value={readable ? 'text' : 'json'}
              onChange={event => setReadable(event.target.value === 'text')}>
              <option value="text">纯文本（.txt）</option><option value="json">结构化数据（.json）</option>
            </select>
          </label>}
          <label><input type="checkbox" checked={dated} disabled={pending}
            onChange={event => setDated(event.target.checked)}/>限定日期</label>
          {dated && <div className="companion-data-dates">
            <label>起始日期<input type="date" value={start} disabled={pending} onChange={event => setStart(event.target.value)}/></label>
            <label>结束日期<input type="date" value={end} disabled={pending} onChange={event => setEnd(event.target.value)}/></label>
          </div>}
          {dated && selection.includes('matters') && <small>事项与目标按创建时间筛选。</small>}
          {dated && panel === 'export' && <small>限定日期时不包含个人资料与关注规则。</small>}
          {badRange && <p className="companion-data-error" role="alert">结束日期须在起始日期当天或之后。</p>}
        </div>
      </>}
      {preview && previewScope && <>
        {preview.action === 'delete' && <p>{rangeLabel(previewScope)}</p>}
        {preview.action === 'restore' && <p>备份中预计可新增的内容</p>}
        <dl className="companion-data-counts">
          {dataKinds.filter(kind => previewScope.kinds.includes(kind)).map(kind => (
            <div key={kind}><dt>{labels[kind]}</dt><dd>{preview.counts[kind]} 条</dd></div>
          ))}
          {preview.profileCounts && <>
            <div><dt>个人资料</dt><dd>{preview.profileCounts.fields} 项</dd></div>
            <div><dt>关注与不推荐规则</dt><dd>{preview.profileCounts.rules} 条</dd></div>
          </>}
        </dl>
        <ul className="companion-data-effects">
          {preview.details.map(text => <li key={text}>{text}</li>)}
        </ul>
        {danger && <p className="companion-data-consequences"><strong>清除后不可撤销。</strong>
          {unaffected(previewScope, preview.action === 'clear')}</p>}
        {preview.blocked && <p className="companion-data-error" role="status">{preview.blocked}</p>}
        {preview.action === 'delete' && !previewTotal && <p role="status">没有符合条件的记录。</p>}
      </>}
      {notice && <p className={notice.error ? 'companion-data-error' : 'companion-data-notice'} role={notice.error ? 'alert' : 'status'}>
        {notice.text}
      </p>}
      <div className="companion-data-detail-actions">
        {danger && !final && <button type="button" disabled={pending} onClick={() => open('export')}>先导出副本</button>}
        <button type="button" disabled={pending} onClick={() => final ? setFinal(false) : open()}>取消</button>
        {preview && previewScope && (danger && !final ?
          <button type="button" className="companion-data-danger"
            disabled={pending || !!preview.blocked || preview.action === 'delete' && !previewTotal}
            onClick={() => setFinal(true)}>继续核对…</button> :
          <button type="button" className={danger ? 'companion-data-primary-danger' : 'companion-data-primary'}
            disabled={pending || !!preview.blocked || preview.action === 'delete' && !previewTotal}
            onClick={() => void request({op:'data', action:preview.action, ticket:preview.ticket, ...previewScope})}>
            {pending ? '正在处理…' : panel === 'clear' ? '确认清空' : panel === 'profile' ? '确认清除' : danger ? '确认删除' : '确认恢复'}
          </button>)}
        {!preview && panel === 'export' && <button type="button" className="companion-data-primary"
          disabled={pending || !canSelect}
          onClick={() => void request({op:'data', action:'export', ...scope, ...(readable && {readable:true as const})})}>导出副本</button>}
        {!preview && panel === 'delete' && <button type="button" className="companion-data-primary"
          disabled={pending || !canSelect} onClick={() => void request({op:'data', action:'preview', ...scope})}>预览影响</button>}
        {!preview && (panel === 'clear' || panel === 'profile') && <button type="button" className="companion-data-primary"
          disabled={pending} onClick={() => previewRemoval(panel)}>{pending ? '正在核对…' : '重新预览'}</button>}
        {panel === 'migrate' && <>
          <button type="button" disabled={pending}
            onClick={() => { open('restore'); void request({op:'data', action:'restore', ...fullScope()}); }}>查看恢复差异</button>
          <button type="button" className="companion-data-primary" disabled={pending}
            onClick={() => void request({op:'data', action:'backup', ...fullScope()})}>创建备份</button>
        </>}
        {!preview && panel === 'restore' && !pending && <button type="button" className="companion-data-primary"
          onClick={() => void request({op:'data', action:'restore', ...fullScope()})}>选择备份</button>}
      </div>
      {panel === 'profile' && !final && <div className="companion-data-alternate">
        <button type="button" disabled={pending} onClick={() => open()}>其他清除方式 · 按时间、按类别或清空全部</button>
      </div>}
    </section>}
  </div>;
}
