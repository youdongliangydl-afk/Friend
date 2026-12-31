import { WorkMenu } from './WorkMenu';
import { workFileError } from './work-file-preview';
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react';
import type { FileResult, View } from '../shared';
import { Icon } from '../../renderer/Icons';
import { SourceComparison } from './SourceComparison';
import './work-preview-controls.css';
import { earlierEdits, beforePreview, htmlChanges, htmlPath } from './work-preview-model';

import { staticPage, comparisonPage, pinnedStaticPage } from './static-work-page';
import { AreaIcon, AreaOverlay, AreaPanel } from './WorkAreaFeedback';
import { areaReference, currentArea, rememberPreview, reselectArea, savedPreview, type AreaEdit } from './work-area-model';
import { AreaVersionError, type PageAreaReference } from './page-area-reference';
export { staticPage };

function Sheet({ text, label, mobile, baseline, width, frame, area, change, busy }: {
  text: string; label: string; mobile: boolean; baseline?: string; width: number;
  frame: RefObject<HTMLIFrameElement | null>; area?: AreaEdit; change: (area: AreaEdit) => void; busy: boolean;
}) {
  const holder = useRef<HTMLDivElement>(null);
  const [scale, setScale] = useState(1);
  const height = area?.viewportHeight;
  useEffect(() => {
    const el = holder.current!;
    const observer = new ResizeObserver(([entry]) => {
      const { width: available } = entry.contentRect;
      setScale(Math.max(0.01, Math.min(1, available / width, height ? entry.contentRect.height / height : 1)));
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [width, height]);
  const page = useMemo(() => baseline ? comparisonPage(baseline, text) : staticPage(text), [baseline, text]);
  const body = useMemo(() => area ? pinnedStaticPage(page, area.scrollX, area.scrollY) : page,
    [page, area?.scrollX, area?.scrollY]);
  return (
    <div className="work-frame">
      <div>
        {label}
        <small>{mobile ? width + ' px' : '适应宽度'}</small>
      </div>
      <div ref={holder} className="work-frame-size">
        <div style={mobile || area ? { width: width * scale, height: height && height * scale } : undefined}>
          <iframe
            key={area ? [area.hash, area.scrollX, area.scrollY].join(':') : 'reading'}
            ref={frame}
            sandbox=""
            tabIndex={area ? -1 : undefined}
            referrerPolicy="no-referrer"
            title={label}
            srcDoc={body}
            style={mobile || area ? { width, height: height ?? 100 / scale + '%', transform: `scale(${scale})` } : undefined}
          />
          {area && <AreaOverlay key={area.hash} area={area} change={change} busy={busy} />}
        </div>
      </div>
    </div>
  );
}

interface Props {
  view: View;
  initial?: string;
  onSource: (path?: string) => void;
  onSelect: (path: string) => void;
  onContinue: (text: string) => void;
  onQuoteArea?: (ref: PageAreaReference) => Promise<boolean>;
  areaToReselect?: PageAreaReference;
  onReselectHandled?: () => void;
}

export function WorkPagePreview(props: Props) {
  const { initial, view } = props;
  const choices = useMemo(() => htmlChanges(view.messages), [view.messages]);
  const path = htmlPath(initial) ? initial : choices.keys().next().value || '';
  const owner = JSON.stringify([view.session.id, view.session.workspace, path]);
  return <Page key={owner} {...props} owner={owner} path={path} choices={choices} />;
}

function Page({ view, path, owner, choices, onSource, onSelect, onContinue, onQuoteArea, areaToReselect, onReselectHandled }:
  Props & { path: string; owner: string; choices: ReturnType<typeof htmlChanges> }) {
  const receipt = choices.get(path);
  const { id, workspace } = view.session;
  const frame = useRef<HTMLIFrameElement>(null);
  const [preview, setPreview] = useState(() => savedPreview(owner));
  const { width, mode } = preview;
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string>();
  useLayoutEffect(() => rememberPreview(owner, preview), [owner, preview]);
  const [startAtFirst, chooseFirst] = useState(false);
  const [refresh, reload] = useState(0);
  const binding = JSON.stringify([id, workspace, path, receipt?.id]);
  const request = onQuoteArea && areaToReselect?.sessionId === id && areaToReselect.workspace === workspace &&
    areaToReselect.path === path ? areaToReselect : undefined;
  const [loaded, update] = useState<{ binding: string; disk?: FileResult; error?: string; refresh?: number }>();
  const disk = !request && loaded?.binding === binding ? loaded.disk : undefined;
  const error = loaded?.binding === binding ? loaded.error : undefined;
  useEffect(() => {
    // Consuming a draft request clears the prop. Its fresh read already covers
    // this file and refresh, so clearing it must not schedule another read.
    if (!path || (!request && loaded?.binding === binding && loaded.refresh === refresh)) return;
    let live = true;
    const read = () =>
      window.friendPi
        .read(id, path, workspace)
        .then((disk) => {
          if (!live) return;
          // Mount the pinned preview once. Navigating a newly created opaque
          // iframe twice in one commit can leave Chromium with a blank layout.
          if (request && disk.hash) {
            setPreview({ mode: 'phone', width: request.viewportWidth, area: reselectArea(request, disk.hash) });
            setFailure(undefined);
            onReselectHandled?.();
          }
          update(request && !disk.hash ? { binding, error: '无法核对文件，请重新打开预览。' } : { binding, disk, refresh });
        })
        .catch((e) => {
          if (live) update({ binding, error: workFileError(e) });
        });
    void read();
    return () => {
      live = false;
    };
  }, [binding, id, path, workspace, refresh, request]);
  useEffect(() => {
    if (!path) return;
    // Returning focus from the sandbox to the width picker is not a disk refresh.
    const focus = (event: FocusEvent) => {
      if (event.relatedTarget instanceof HTMLIFrameElement) return;
      reload(n => n + 1);
    };
    window.addEventListener('focus', focus);
    return () => window.removeEventListener('focus', focus);
  }, [path]);
  const prior = disk && beforePreview(receipt, disk);
  const chain = useMemo(() => earlierEdits(view.messages, path, receipt), [view.messages, path, receipt]);
  const first = startAtFirst && chain.length > 0;
  const baseline = first && prior?.text ? chain.at(-1)?.before : prior?.text;
  const area = onQuoteArea && preview.area && disk?.hash ? currentArea(preview.area, disk.hash) : undefined;
  const both = mode === 'both' && !!prior?.text && !area;
  const setMode = (mode: 'fit' | 'phone' | 'both') => setPreview({ ...preview, mode });
  function change(next?: AreaEdit) {
    setFailure(undefined);
    setPreview({ ...preview, area: next });
  }
  useEffect(() => {
    if (!area?.selected || !disk?.hash) return;
    let live = true;
    let polling = false;
    const timer = setInterval(async () => {
      if (polling || document.hidden) return;
      polling = true;
      const hash = await window.friendPi.workFileHash(id, path, workspace).catch(() => undefined);
      if (live && hash !== disk.hash) reload(n => n + 1);
      polling = false;
    }, 5000);
    return () => { live = false; clearInterval(timer); };
  }, [id, path, workspace, area?.selected, disk?.hash]);
  // Once invalidated, a selection cannot revive even if an earlier version is restored.
  useLayoutEffect(() => {
    if (!request && area && preview.area !== area) change(area);
  }, [area, preview.area, request]);
  function toggle() {
    if (area) return change();
    const el = frame.current;
    if (!el?.clientWidth || !el.clientHeight || !disk?.hash) return;
    change({
      hash: disk.hash, viewportWidth: el.clientWidth, viewportHeight: el.clientHeight,
      scrollX: 0, scrollY: 0, comment: '',
    });
  }
  async function submit() {
    const ref = area && areaReference(area, id, workspace, path);
    if (!ref || !onQuoteArea || busy) return;
    setBusy(true);
    try {
      if (await onQuoteArea(ref)) {
        // Adding the reference may already have closed this tab. Remember the
        // same width for a later comparison with a verified edit receipt.
        const next = { width: ref.viewportWidth, mode: 'both' as const };
        rememberPreview(owner, next);
        setPreview(next);
      } else setFailure('未加入草稿，请回到原会话重试。');
    } catch (e) {
      if (e instanceof AreaVersionError) {
        if (e.changed && area) {
          update({ binding });
          change({ ...area, stale: true, selected: undefined });
        }
        else setFailure(e.message);
        reload(n => n + 1);
      } else setFailure(e instanceof Error ? e.message : '未加入草稿，请重试。');
    } finally {
      setBusy(false);
    }
  }
  return (
    <section
      className="work-page"
      aria-label="静态网页预览"
    >
      {!path ? (
        <div className="work-page-empty">
          <Icon name="file" size={25} />
          <strong>选择一个 HTML 文件</strong>
          <button className="pi-button" onClick={() => onSource()}>
            浏览项目文件
          </button>
        </div>
      ) : (
        <>
          <div className="work-preview-bar">
            {choices.size > 1 || (choices.size === 1 && !choices.has(path)) ? (
              <WorkMenu name="预览文件" label={path} choice>
                {[...new Set([path, ...choices.keys()])].map(f => (
                  <button key={f} role="option" aria-selected={f === path} onClick={() => onSelect(f)}>{f}</button>
                ))}
              </WorkMenu>
            ) : (
              <span title={path}>{path.length > 40 ? path.slice(0, 12) + '…' + path.slice(-24) : path}</span>
            )}
            <WorkMenu name="预览方式" choice
              label={both ? first ? '对照连续修改' : '对照上次编辑' : mode === 'fit' ? '适应宽度' : '手机预览'}>
              <button role="option" disabled={!!area} aria-selected={mode === 'fit'} onClick={() => setMode('fit')}>适应宽度</button>
              <button role="option" disabled={!!area} aria-selected={mode !== 'fit' && !both} onClick={() => setMode('phone')}>手机预览</button>
              <button role="option" aria-selected={both && !first} disabled={!!area || !prior?.text}
                onClick={() => { chooseFirst(false); setMode('both'); }}>对照上次编辑</button>
              {prior?.text && chain.length > 0 && <button role="option" disabled={!!area} aria-selected={both && first}
                onClick={() => { chooseFirst(true); setMode('both'); }}>对照连续修改</button>}
            </WorkMenu>
            {mode !== 'fit' && <select aria-label="网页预览宽度" value={width} disabled={!!area}
              onChange={event => setPreview({ ...preview, width: +event.target.value })}>
              {[...new Set([320, 375, 390, 414, width])].map(n => <option key={n} value={n}>{n} px</option>)}
            </select>}
            <button onClick={() => onSource(path)} title="打开原文件" aria-label="打开原文件"><Icon name="source" size={16} /></button>
            <WorkMenu name="预览操作" label="操作">
              <button aria-label="重新读取预览" onClick={() => reload((n) => n + 1)}>刷新预览</button>
              <button onClick={() => onSource(path)}><Icon name="source" size={15} />查看源码</button>
              <button
                disabled={!disk}
                onClick={() =>
                  onContinue(
                    '请继续检查「' +
                      path +
                      '」' +
                      (mode !== 'fit' ? '的手机布局' : '') +
                      '，需要调整的地方是：',
                  )
                }
              >
                <Icon name="chat" size={15} />引用到对话
              </button>
              <p>{path}</p>
              <p>
                静态预览
              </p>
            </WorkMenu>
            {onQuoteArea && !both && disk?.hash && <button type="button" className="work-area-trigger"
              aria-label="框选反馈" aria-pressed={!!area} disabled={busy} onClick={toggle}>
              <AreaIcon/>框选反馈
            </button>}
          </div>
          {error ? (
            <div className="work-page-empty" role="alert">
              {error}
            </div>
          ) : !disk ? (
            <div role="status">正在读取文件…</div>
          ) : (
            <div className="work-frames" key={'frames:' + binding} data-selecting={!!area || undefined}>
              <Sheet frame={frame} area={area} change={change} busy={busy}
                label={both ? first ? '连续修改对照' : '修改前后对照' : '当前文件'}
                text={disk.text} baseline={both ? baseline : undefined} width={area?.viewportWidth ?? width} mobile={mode !== 'fit'} />
              {area && <AreaPanel area={area} busy={busy} change={change} error={failure}
                cancel={() => change()} submit={() => void submit()} />}
            </div>
          )}
          {both && disk && baseline && (
            <SourceComparison key={binding + ':' + first} path={path} before={baseline} after={disk.text}
              baseline={first ? '连续修改前' : '上次编辑前'} open={() => onSource(path)} />
          )}
          {prior?.reason && <footer role="status">{prior.reason}</footer>}
        </>
      )}
    </section>
  );
}
