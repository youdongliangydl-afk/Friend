import { WorkMenu } from './WorkMenu';
import { workFileError } from './work-file-preview';
import { useEffect, useMemo, useRef, useState } from 'react';
import type { FileResult, View } from '../shared';
import { Icon } from '../../renderer/Icons';
import { SourceComparison } from './SourceComparison';
import './work-preview-controls.css';
import { earlierEdits, beforePreview, htmlChanges, htmlPath } from './work-preview-model';

import { staticPage, comparisonPage } from './static-work-page';
export { staticPage };

function Sheet({ text, label, mobile, baseline, width }: {
  text: string; label: string; mobile: boolean; baseline?: string; width: number;
}) {
  const holder = useRef<HTMLDivElement>(null);
  const [scale, setScale] = useState(1);
  useEffect(() => {
    const el = holder.current!;
    const observer = new ResizeObserver(([entry]) => {
      const { width: available } = entry.contentRect;
      setScale(Math.max(0.01, Math.min(1, available / width)));
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [width]);
  const body = useMemo(() => baseline ? comparisonPage(baseline, text) : staticPage(text), [baseline, text]);
  return (
    <div className="work-frame">
      <div>
        {label}
        <small>{mobile ? width + ' px' : '适应宽度'}</small>
      </div>
      <div ref={holder} className="work-frame-size">
        <div style={mobile ? { width: width * scale } : undefined}>
          <iframe
            sandbox=""
            referrerPolicy="no-referrer"
            title={label}
            srcDoc={body}
            style={mobile ? { width, height: 100 / scale + '%', transform: `scale(${scale})` } : undefined}
          />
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
}

export function WorkPagePreview({ view, initial, onSource, onSelect, onContinue }: Props) {
  const choices = useMemo(() => htmlChanges(view.messages), [view.messages]);
  const path = htmlPath(initial) ? initial : choices.keys().next().value || '';
  const receipt = choices.get(path);
  const { id, workspace } = view.session;
  const [width, setWidth] = useState(390);
  const [mode, setMode] = useState<'fit' | 'phone' | 'both'>('both');
  const [startAtFirst, chooseFirst] = useState(false);
  const [refresh, reload] = useState(0);
  const binding = JSON.stringify([id, workspace, path, receipt?.id]);
  const [loaded, update] = useState<{ binding: string; disk?: FileResult; error?: string }>();
  const disk = loaded?.binding === binding ? loaded.disk : undefined;
  const error = loaded?.binding === binding ? loaded.error : undefined;
  useEffect(() => {
    if (!path) return;
    let live = true;
    const read = () =>
      window.friendPi
        .read(id, path)
        .then((disk) => {
          if (live) update({ binding, disk });
        })
        .catch((e) => {
          if (live) update({ binding, error: workFileError(e) });
        });
    void read();
    return () => {
      live = false;
    };
  }, [binding, id, path, refresh]);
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
  const both = mode === 'both' && !!prior?.text;
  return (
    <section
      className="work-page"
      aria-label="静态网页预览"
    >
      {!path ? (
        <div className="work-page-empty">
          <Icon name="file" size={25} />
          <strong>选择一个 HTML 文件</strong>
          <p>
            从「文件」打开 .html 或
            .htm，点击「预览」。有完整编辑记录时可对照修改前后。需要构建的应用，请在已运行的开发服务中验证。
          </p>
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
              <button role="option" aria-selected={mode === 'fit'} onClick={() => setMode('fit')}>适应宽度</button>
              <button role="option" aria-selected={mode !== 'fit' && !both} onClick={() => setMode('phone')}>手机预览</button>
              <button role="option" aria-selected={both && !first} disabled={!prior?.text}
                onClick={() => { chooseFirst(false); setMode('both'); }}>对照上次编辑</button>
              {prior?.text && chain.length > 0 && <button role="option" aria-selected={both && first}
                onClick={() => { chooseFirst(true); setMode('both'); }}>对照连续修改</button>}
            </WorkMenu>
            {mode !== 'fit' && <select aria-label="网页预览宽度" value={width} onChange={event => setWidth(+event.target.value)}>
              {[320, 375, 390, 414].map(n => <option key={n} value={n}>{n} px</option>)}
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
                仅显示静态内容，不运行脚本或加载外部资源。保存后可刷新。前后对照基于当前会话完整的编辑快照。
              </p>
            </WorkMenu>
          </div>
          {error ? (
            <div className="work-page-empty" role="alert">
              {error}
            </div>
          ) : !disk ? (
            <div role="status">正在读取文件…</div>
          ) : (
            <div className="work-frames" key={'frames:' + binding}>
              <Sheet label={both ? first ? '连续修改对照' : '修改前后对照' : '当前文件'}
                text={disk.text} baseline={both ? baseline : undefined} width={width} mobile={mode !== 'fit'} />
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
