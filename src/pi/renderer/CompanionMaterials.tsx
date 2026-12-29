import { Fragment, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Icon } from '../../renderer/Icons';
import {
  sourceLabels, sources, type CompanionRun, type CompanionView, type MaterialSelection, type SourceKind,
} from '../companion-contract';
import { errorText } from './personal-bridge';
import './CompanionMaterials.css';

type Props = {
  onClose?: () => void;
  view: CompanionView;
  run: CompanionRun;
  selection?: MaterialSelection;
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
  const key = JSON.stringify([view.owner, view.revision, identity]);
  const granted = view.prefs.modelGrants[identity] ?? [];
  const allowed = granted.includes('chat') && granted.includes('apps');

  if (selection) {
    const valid = allowed && !expired && selection.owner === view.owner && selection.revision === view.revision &&
      selection.model === identity;
    return <div className="companion-materials cm-chosen">
      <span role="status">{valid
        ? '仅随下一条消息发送 · ' + selection.labels.join('、')
        : '本次资料已失效，请移除后重新选择。'}</span>
      <button type="button" className="companion-button is-plain" onClick={() => onSelect()}>移除本次资料</button>
    </div>;
  }
  if (!props.onClose && scope !== key) return <button type="button" className="companion-button is-plain companion-materials"
    onClick={() => setScope(key)}><Icon name="folder" size={16} />本次资料</button>;
  return <Picker key={key} {...props} model={identity} modelLabel={current?.label}
    allowed={allowed} close={props.onClose ?? (() => setScope(undefined))} />;
}

function Picker({ view, run, onSelect, onManual, onSettings, model, modelLabel, allowed, close }: Props & {
  model: string; modelLabel?: string; allowed: boolean; close: () => void;
}) {
  const [kinds, setKinds] = useState<SourceKind[]>([]);
  const [busyOnly, setBusyOnly] = useState(true);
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
        ? { op: 'materialPreview', kinds, busyOnly }
        : excerptId ? { op: 'materialPreview', workExcerpt: { token: preview.token, id: excerptId } }
          : { op: 'materialSelect', token: preview.token, ids });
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

  return <section className="companion-materials cm-picker" aria-label="本次资料" aria-busy={pending}
    onKeyDown={event => {
      if (event.key === 'Escape') { event.stopPropagation(); leave(); }
    }}>
    <header>
      <strong>{preview ? '核对随本轮发送的内容' : '选择本次资料'}</strong>
      {preview
        ? <button type="button" className="companion-button is-link" disabled={pending}
          onClick={() => { setPreview(undefined); setIds([]); setError(''); }}>重新选来源</button>
        : <button type="button" className="companion-button is-link"
          onClick={() => { leave(); onSettings(); }}>管理应用与服务</button>}
    </header>
    <div className="cm-scroll" key={preview?.token ?? 'sources'}>
      {!preview ? <>
        <p>仅在本机预览所选来源，不会开启持续关注。</p>
        <div className="cm-kinds">
          {sources.map(kind => {
            const grant = view.prefs.grants[kind];
            return <label key={kind}>
              <input type="checkbox" aria-label={sourceLabels[kind]} disabled={!grant.enabled || pending}
                checked={kinds.includes(kind)} onChange={() => setKinds(toggle(kinds, kind))} />
              <span>{sourceLabels[kind]}<small title={grant.enabled ? grant.scope : undefined}>{grant.enabled ? grant.scope : '未授权'}</small></span>
            </label>;
          })}
        </div>
        <label>
          <input type="checkbox" disabled={pending} checked={busyOnly} aria-label="只看忙闲时间"
            onChange={event => setBusyOnly(event.target.checked)} />
          <span>只看忙闲时间<small>取消勾选可引用其他来源的文字摘录。系统日历始终只提供时段。</small></span>
        </label>
      </> : expired ? <p role="alert">预览已过期，请重新选来源。</p>
        : preview.items.length === 0 ? <p role="status">{busyOnly
          ? '没有识别到明确时段。可以重新选来源，或手动补充时间。' : '没有可选资料。请检查来源范围或手动补充。'}</p>
        : <>
          <p>最多选择 8 条。回到主对话发送消息时，所选资料才会交给{modelLabel || '当前模型'}。</p>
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
    {!allowed && <p role="status">请在设置的「外部模型」中允许当前模型使用「对话与附件」和「应用信息」。</p>}
    {error && <p role="alert">{error}</p>}
    <footer>
      <button type="button" className="companion-button is-primary"
        disabled={pending || (preview ? !ids.length || expired || !allowed : !kinds.length)}
        onClick={() => void submit()}>
        {pending ? '正在核对…' : preview ? '允许本次读取' : '查看可选资料'}
      </button>
      <button type="button" className="companion-button" onClick={() => { leave(); onManual(); }}>改用手动补充</button>
      <button type="button" className="companion-button is-plain" onClick={leave}>暂不允许</button>
    </footer>
  </section>;
}
