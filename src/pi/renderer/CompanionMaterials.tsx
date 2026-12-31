import { Fragment, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Icon } from '../../renderer/Icons';
import {
  sourceLabels, sources, type CompanionRun, type CompanionView, type MaterialSelection, type SourceKind, type WatchTarget,
} from '../companion-contract';
import { errorText } from './personal-bridge';
import { materialRecipient, type RecipientSettings } from './personal-recipient';
import './CompanionMaterials.css';

type Props = {
  onClose?: () => void;
  view: CompanionView;
  run: CompanionRun;
  selection?: MaterialSelection;
  settings?: RecipientSettings;
  targets?: WatchTarget[];
  chatRequest?: string;
  onSelect: (value?: MaterialSelection) => void;
  onManual: () => void;
  onSettings: () => void;
};

function toggle<T>(items: T[], item: T) {
  return items.includes(item) ? items.filter(value => value !== item) : [...items, item];
}

function useExpired(expires?: number) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (expires === undefined) return;
    const timer = window.setTimeout(() => setNow(Date.now()), Math.max(0, expires - Date.now()));
    return () => window.clearTimeout(timer);
  }, [expires]);
  return expires !== undefined && Math.max(now, Date.now()) >= expires;
}

export function CompanionMaterials(props: Props) {
  const { view, selection, onSelect } = props;
  const current = view.profiles.find(profile => view.mainProfileId ? profile.id === view.mainProfileId : profile.active);
  const expired = useExpired(selection?.expires);
  const [scope, setScope] = useState<string>();
  const identity = current?.identity ?? '';
  const recipient = materialRecipient(current, props.settings);
  const key = JSON.stringify([view.owner, view.revision, identity, recipient, props.targets, props.chatRequest]);
  const granted = view.prefs.modelGrants[identity] ?? [];
  const allowed = !!recipient && (granted.includes('chat') || !!props.chatRequest);

  if (selection) {
    const valid = allowed && !expired && selection.owner === view.owner && selection.revision === view.revision &&
      selection.model === identity;
    return <div className="companion-materials cm-chosen">
      <span role="status">{valid
        ? '「' + selection.labels.join('、') + '」随下一条消息发给 ' + recipient
        : '本次资料已失效，请移除后重新选择。'}</span>
      <button type="button" className="companion-button is-plain" onClick={() => onSelect()}>移除本次资料</button>
    </div>;
  }
  if (!props.onClose && scope !== key) return <button type="button" className="companion-button is-plain companion-materials"
    onClick={() => setScope(key)}><Icon name="folder" size={16} />本次资料</button>;
  return <Picker key={key} {...props} model={identity} modelLabel={recipient}
    allowed={allowed} close={props.onClose ?? (() => setScope(undefined))} />;
}

function Picker({ view, run, onSelect, onManual, onSettings, model, modelLabel, allowed, close, targets, chatRequest }: Props & {
  model: string; modelLabel?: string; allowed: boolean; close: () => void;
}) {
  const available = sources.filter(kind => !targets || targets.some(target => target.kind === kind));
  const [kinds, setKinds] = useState<SourceKind[]>(() => targets ? available.filter(kind => view.prefs.grants[kind].enabled) : []);
  const [busyOnly, setBusyOnly] = useState(!targets);
  const [preview, setPreview] = useState<CompanionView['materials']>();
  const [ids, setIds] = useState<string[]>([]);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const expired = useExpired(preview?.expires);
  const attempt = useRef(0);
  useLayoutEffect(() => () => { attempt.current++; }, []);
  useEffect(() => {
    if (!preview) return;
    // A confirmed selection receives a fresh token independent of this preview.
    return () => { void run({ op: 'materialClear', token: preview.token }).catch(() => {}); };
  }, [preview, run]);

  function leave() {
    attempt.current++;
    close();
  }

  async function submit(excerptId?: string) {
    if (pending) return;
    const request = ++attempt.current;
    setPending(true);
    setError('');
    try {
      const result = await run(!preview
        ? { op: 'materialPreview', kinds, busyOnly,
          ...(targets && { targets: targets.filter(target => kinds.includes(target.kind)) }) }
        : excerptId ? { op: 'materialPreview', workExcerpt: { token: preview.token, id: excerptId } }
          : { op: 'materialSelect', token: preview.token, ids, onceFor: model, chatRequest });
      const next = preview && !excerptId ? result.selection : result.materials;
      if (request !== attempt.current || result.owner !== view.owner || result.revision !== view.revision ||
        !next || next.model !== model || next.expires <= Date.now()) {
        if (next) void run({ op: 'materialClear', token: next.token }).catch(() => {});
        if (request !== attempt.current) return;
        throw Error('资料或授权已变化，请重新选择。');
      }
      if (preview && result.selection) {
        leave();
        onSelect(result.selection);
      } else {
        if (excerptId) setIds(ids.filter(id => id !== excerptId));
        setPreview(result.materials);
      }
    } catch (cause) {
      if (request === attempt.current) setError(errorText(cause));
    } finally {
      if (request === attempt.current) setPending(false);
    }
  }

  const rows = preview?.items ?? [];
  const selected = rows.filter(row => ids.includes(row.id));
  const choosing = !expired && rows.length > 0;
  return <section className="companion-materials cm-picker" aria-label="本次资料" aria-busy={pending}
    onKeyDown={event => {
      if (event.key === 'Escape') { event.stopPropagation(); leave(); }
    }}>
    <header>
      <div className="cm-heading">
        <strong>{preview ? '本次资料' : '选择本次资料'}</strong>
        {choosing && <small role="status">{selected.length ? '已选 ' + selected.length + ' 段摘录' : '最多 8 段摘录'}</small>}
      </div>
      {preview
        ? <button type="button" className="companion-button is-link" disabled={pending}
          onClick={() => { setPreview(undefined); setIds([]); setError(''); }}>重新选来源</button>
        : <button type="button" className="companion-button is-link"
          onClick={() => { leave(); onSettings(); }}>管理应用与服务</button>}
    </header>
    {choosing && modelLabel && <div className="cm-recipient">
      <span>{allowed ? '随下一条消息发给' : '接收方'}</span><b>{modelLabel}</b>
    </div>}
    <div className="cm-scroll" key={preview?.token ?? 'sources'}>
      {!preview ? <>
        <div className="cm-kinds">
          {available.map(kind => {
            const grant = view.prefs.grants[kind];
            const scope = targets ? targets.filter(t => t.kind === kind).map(t =>
              t.object + (t.filter ? ' · ' + t.filter : '')).join('、') : grant.scope;
            return <label key={kind}>
              <input type="checkbox" aria-label={sourceLabels[kind]} disabled={!grant.enabled || pending}
                checked={kinds.includes(kind)} onChange={() => setKinds(toggle(kinds, kind))} />
              <span>{sourceLabels[kind]}<small title={grant.enabled ? scope : undefined}>{grant.enabled ? scope : '未授权'}</small></span>
            </label>;
          })}
        </div>
        <label>
          <input type="checkbox" disabled={pending} checked={busyOnly} aria-label="只看忙闲时间"
            onChange={event => setBusyOnly(event.target.checked)} />
          <span>只看忙闲时间</span>
        </label>
      </> : expired ? <p role="alert">预览已过期，请重新选来源。</p>
        : preview.items.length === 0 ? <p role="status">{busyOnly
          ? '未识别时段，请重选来源或补充时间。' : '没有可选资料，请重选来源或手动补充。'}</p>
        : <>
          {preview.items.map(item => <Fragment key={item.id}>
            <label>
              <input type="checkbox" disabled={pending || (!ids.includes(item.id) && ids.length >= 8)}
                checked={ids.includes(item.id)} onChange={() => setIds(toggle(ids, item.id))} />
              <span>{sourceLabels[item.kind]} · {item.title}
                  {item.workExcerpt && ' · 用户摘录'}
                  <small>{item.summary}</small></span>
            </label>
            {item.canExcerpt && <button type="button" className="companion-button is-link"
              aria-label={'预览会话摘录 ' + item.title} disabled={pending}
              onClick={() => void submit(item.id)}>预览最近 3 条对话</button>}
          </Fragment>)}
        </>}
    </div>
    {!modelLabel ? <p role="status">请先选择可用模型。</p>
      : !allowed && <p role="status">请先在主对话中授权本轮对话。</p>}
    {error && <p role="alert">{error}</p>}
    <footer>
      <button type="button" className="companion-button is-primary"
        disabled={pending || !modelLabel || (preview ? !selected.length || expired || !allowed : !kinds.length)}
        onClick={() => void submit()}>
        {pending ? '正在核对…' : preview ? '仅允许这一次' : '查看可选资料'}
      </button>
      <button type="button" className="companion-button" onClick={() => { leave(); onManual(); }}>改用手动补充</button>
      <button type="button" className="companion-button is-plain" onClick={leave}>先用现有资料</button>
    </footer>
  </section>;
}
