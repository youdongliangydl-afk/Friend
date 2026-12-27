import { useEffect, useMemo, useRef, useState } from 'react';
import type { FileResult, View } from '../shared';
import { Icon } from '../../renderer/Icons';
import { FileDelta } from './Changes';
import { earlierEdits, beforePreview, htmlChanges, htmlPath } from './work-preview-model';

// Parse into an inert template. Keep only inline, static content. The opaque
// sandbox and the frame's own policy apply even to malformed input.
function staticPage(text: string) {
  const template = document.createElement('template');
  template.innerHTML = text;
  const remove =
    'script,iframe,frame,frameset,meta,base,link,object,embed,portal,video,audio,source,track,template,animate,animateMotion,animateTransform,set,foreignObject,use';
  template.content.querySelectorAll(remove).forEach((n) => n.remove());
  for (const node of template.content.querySelectorAll('*')) {
    for (const a of Array.from(node.attributes)) {
      if (
        /^on|^((xlink:)?href|src(set|doc)?|action|formaction|ping|background|poster|autofocus|target|data|download|contenteditable|autoplay)$/i.test(
          a.name,
        )
      ) {
        if (
          node.localName === 'img' &&
          a.name === 'src' &&
          /^data:image\/(png|jpeg|gif|webp);base64,/i.test(a.value)
        )
          continue;
        node.removeAttribute(a.name);
      }
    }
    if (node.matches('input,textarea,button,select')) node.setAttribute('inert', '');
  }
  return `<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:; form-action 'none'; base-uri 'none'"><style>html{background:white;scrollbar-width:thin}</style></head><body>${template.innerHTML}</body></html>`;
}

function Sheet({ text, label, mobile }: { text: string; label: string; mobile: boolean }) {
  const holder = useRef<HTMLDivElement>(null);
  const [scale, setScale] = useState(1);
  useEffect(() => {
    const el = holder.current!;
    const observer = new ResizeObserver(([entry]) => {
      const { width, height } = entry.contentRect;
      setScale(Math.max(0.01, Math.min(1, width / 390, height / 844)));
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  const body = useMemo(() => staticPage(text), [text]);
  return (
    <div className="work-frame">
      <div>
        {label}
        <small>{mobile ? '390 × 844' : '适应宽度'}</small>
      </div>
      <div ref={holder} className="work-frame-size">
        <div style={mobile ? { width: 390 * scale, height: 844 * scale } : undefined}>
          <iframe
            sandbox=""
            referrerPolicy="no-referrer"
            title={label}
            srcDoc={body}
            style={mobile ? { width: 390, height: 844, transform: `scale(${scale})` } : undefined}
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
  onChanges: () => void;
  onContinue: (text: string) => void;
}

export function WorkPagePreview({ view, initial, onSource, onChanges, onContinue }: Props) {
  const choices = useMemo(() => htmlChanges(view.messages), [view.messages]);
  const [selected, select] = useState(htmlPath(initial) ? initial : '');
  const path = selected || choices.keys().next().value || '';
  const receipt = choices.get(path);
  const { id, workspace } = view.session;
  const [mode, setMode] = useState<'fit' | 'phone' | 'both'>('phone');
  const [startAtFirst, chooseFirst] = useState(false);
  const [refresh, reload] = useState(0);
  const binding = JSON.stringify([id, workspace, path, receipt?.id, refresh]);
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
          if (live) update({ binding, error: String(e) });
        });
    void read();
    return () => {
      live = false;
    };
  }, [binding, id, path]);
  useEffect(() => {
    if (!path) return;
    const focus = () => reload((n) => n + 1);
    window.addEventListener('focus', focus);
    return () => window.removeEventListener('focus', focus);
  }, [path]);
  const prior = disk && beforePreview(receipt, disk);
  const chain = useMemo(() => earlierEdits(view.messages, path, receipt), [view.messages, path, receipt]);
  const first = startAtFirst && chain.length > 0;
  const baseline = first && prior?.text ? chain.at(-1)?.before : prior?.text;
  const both = mode === 'both' && !!prior?.text;
  return (
    <section className="work-page" aria-label="静态网页预览">
      {!path ? (
        <div className="work-page-empty">
          <Icon name="file" size={25} />
          <strong>选择一个 HTML 文件</strong>
          <p>
            从项目文件打开 .html 或
            .htm，点击「预览」。有完整编辑记录时可对照修改前后。需要构建的应用，请在已运行的开发服务中验证。
          </p>
          <button className="pi-button" onClick={() => onSource()}>
            浏览项目文件
          </button>
        </div>
      ) : (
        <>
          <div className="work-page-head">
            <select
              aria-label="预览文件"
              value={path}
              onChange={(e) => {
                select(e.target.value);
                chooseFirst(false);
              }}
            >
              {[...new Set([path, ...choices.keys()])].map((f) => (
                <option key={f} value={f}>
                  {f}
                </option>
              ))}
            </select>
            <button onClick={() => onSource(path)}>源码</button>
            <button onClick={onChanges}>变更</button>
            <button onClick={() => reload((n) => n + 1)} aria-label="重新读取预览" title="重新读取磁盘文件">
              刷新
            </button>
          </div>
          <div className="work-page-tools">
            {(
              [
                ['fit', '适应'],
                ['phone', '手机'],
                ['both', '前后对照'],
              ] as const
            ).map(([m, label]) => (
              <button
                key={m}
                disabled={m === 'both' && !prior?.text}
                title={m === 'both' ? prior?.reason : undefined}
                aria-pressed={both ? m === 'both' : mode === 'fit' ? m === 'fit' : m === 'phone'}
                onClick={() => setMode(m)}
              >
                {label}
              </button>
            ))}
            {both && chain.length > 0 && (
              <select
                aria-label="比较基线"
                value={first ? 'first' : 'last'}
                onChange={(e) => chooseFirst(e.target.value === 'first')}
              >
                <option value="last">上次编辑前</option>
                <option value="first">连续修改前</option>
              </select>
            )}
            <button
              className="work-cite"
              disabled={!disk}
              onClick={() =>
                onContinue(`请继续检查「${path}」${mode !== 'fit' ? '的手机布局' : ''}，需要调整的地方是：`)
              }
            >
              引用到对话
            </button>
          </div>
          {error ? (
            <div className="work-page-empty" role="alert">
              {error}
            </div>
          ) : !disk ? (
            <div role="status">正在读取文件…</div>
          ) : (
            <div className="work-frames" key={binding}>
              {both && baseline && (
                <Sheet label={first ? '连续修改前' : '上次编辑前'} text={baseline} mobile />
              )}
              <Sheet label="当前文件" text={disk.text} mobile={mode !== 'fit'} />
            </div>
          )}
          {both && disk && baseline && (
            <details className="work-inline-diff" key={binding}>
              <summary>
                <Icon name="changes" size={14} />
                源码对照
                <FileDelta before={baseline} after={disk.text} compact />
              </summary>
              <FileDelta before={baseline} after={disk.text} />
            </details>
          )}
          <footer>
            {prior?.reason && <div>{prior.reason}</div>}
            静态预览仅显示内联内容，不运行脚本或加载外部资源。保存后可刷新。
            {both ? '对照来自当前会话的源码快照。' : ''}
          </footer>
        </>
      )}
    </section>
  );
}
