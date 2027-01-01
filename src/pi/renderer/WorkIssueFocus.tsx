import { type ComponentType, type ReactNode, useEffect, useMemo, useRef, useState } from 'react';
import type { Message, View } from '../shared';
import { Icon } from '../../renderer/Icons';
import { checkEvidence, type IssueLocation } from './work-issue-model';
import { dictatedLocation, focusLines, locationSource } from './work-focus-model';
import { staticPage } from './WorkPagePreview';
import { htmlPath } from './work-preview-model';
import type { WorkCall } from './useWorkCall';

type Finding = ReturnType<typeof checkEvidence>;
type Region = NonNullable<Finding['region']>;
type Location = NonNullable<WorkCall['locate']>;
type Source = NonNullable<ReturnType<typeof locationSource>>;

// This is a sandboxed, static reconstruction at the reported viewport,
// never a screenshot of the running app. No scripts or remote resources.
export function Crop({ rect, text }: { rect: Region; text: string }) {
  const box = useRef<HTMLDivElement>(null);
  const [width, resize] = useState(0);
  const body = useMemo(() => staticPage(text), [text]);
  useEffect(() => {
    const observer = new ResizeObserver(([e]) => resize(e.contentRect.width));
    observer.observe(box.current!);
    return () => observer.disconnect();
  }, []);
  const height = Math.min(rect.height, Math.max(130, rect.h + 80));
  const top = Math.max(0, Math.min(rect.y + rect.h / 2 - height / 2, rect.height - height));
  const scale = Math.min(1.5, width / rect.width, 210 / height);
  return (
    <figure>
      <div ref={box} className="wf-crop" style={{ height: Math.round(scale * height) }}>
        <div
          style={{
            width: rect.width,
            height,
            transform: `scale(${scale})`,
            left: (width - rect.width * scale) / 2,
          }}
        >
          <iframe
            tabIndex={-1}
            title="检查区域的静态预览"
            sandbox=""
            referrerPolicy="no-referrer"
            srcDoc={body}
            width={rect.width}
            height={rect.height}
            style={{ top: -top }}
          />
          <div style={{ left: rect.x, top: rect.y - top, width: rect.w, height: rect.h }} />
        </div>
      </div>
      <figcaption>
        静态预览 · {rect.width} × {rect.height}
      </figcaption>
    </figure>
  );
}

export function StaleLocation({source, comparison, back, current, error}: {
  source:Pick<Source,'path'|'line'>; comparison?:Finding['comparison']; back:()=>void; current?:()=>void; error?:string;
}) {
  return <section className="wf-stale" role="alert">
    <h3>{error ?? '文件或行号已变更'}</h3>
    <dl>
      <dt>上次检查</dt><dd>{source.path} · 第 {source.line} 行</dd>
      {comparison && <><dt>当时实测</dt><dd>{comparison.actual.value}{comparison.actual.unit} ／ 目标 {comparison.expected.operator}{comparison.expected.value}{comparison.expected.unit}</dd></>}
    </dl>
    <footer><button type="button" onClick={back}>看上次结果</button>
      {current && <button type="button" onClick={current}>查看当前文件</button>}</footer>
  </section>;
}

function Context({ source, rect, open, current, back, comparison, fallback, children }: {
  source: Source; rect?: Region; open?: () => void; current:()=>void; back:()=>void;
  comparison?:Finding['comparison']; fallback?:ReactNode; children:ReactNode;
}) {
  const [snapshot, set] = useState<{ lines?: ReturnType<typeof focusLines>; error?: string }>();
  const [revision, reload] = useState(0);
  const { path, line } = source;
  const sessionId = source.sessionId;
  useEffect(() => {
    let live = true;
    set(undefined);
    void window.friendPi
      .read(sessionId, path)
      .then((file) => {
        if (!live) return;
        const lines = focusLines(source, file);
        set({lines});
      })
      .catch(() => {
        if (live) set({ error: '无法读取当前文件' });
      });
    const focus = () => reload((n) => n + 1);
    window.addEventListener('focus', focus);
    return () => {
      live = false;
      window.removeEventListener('focus', focus);
    };
  }, [source.hash, source.text, source.line, sessionId, path, revision]);
  if (!snapshot) return <p role="status">核对文件版本中</p>;
  if (!snapshot.lines) return <StaleLocation source={source} comparison={comparison}
    error={snapshot.error} back={back} current={snapshot.error?undefined:current}/>;
  const preview = rect && htmlPath(path) && rect.width <= 2048 && rect.height <= 4096 && rect.h <= 220
    ? <Crop rect={rect} text={source.text} /> : fallback;
  if (!open) return <>{children}{preview}</>;
  return (
    <>
      {children}
      {preview}
      <section className="wf-code" aria-label="出错行附近的代码">
        <header>
          <b>{path}</b>
          <span>第 {line} 行</span>
        </header>
        <pre tabIndex={0}>
          {snapshot.lines.map((l) => (
            <code key={l.line} data-selected={l.line === line || undefined}>
              <span>{l.line}</span>
              {l.text}
              {'\n'}
            </code>
          ))}
        </pre>
      </section>
      <div>
        <button className="wf-full" onClick={open}>
          打开完整文件 ↗
        </button>
      </div>
    </>
  );
}

export function WorkIssueFocus({
  view,
  row,
  locate,
  back,
  open,
  compare: Compare,
  region: Diagram,
}: {
  view: View;
  row: Message;
  locate: Location;
  back: () => void;
  open: (path: string, line?: number) => void;
  compare: ComponentType<NonNullable<Finding['comparison']>>;
  region: ComponentType<Region>;
}) {
  const evidence = checkEvidence(view, row);
  const { problem, changed, truncated, locations, region, regionLocation, comparison } = evidence;
  const [target, choose] = useState<IssueLocation | 'region' | undefined>(() =>
    /示意|截图|预览|局部图|按钮|区域/.test(locate.text) && !locate.ambiguous
      ? 'region'
      : dictatedLocation(locate.text, locations, locate.ambiguous),
  );
  const point = target === 'region' ? regionLocation : target;
  const source = useMemo(
    () => point && locationSource(view, row, point),
    [view.messages, view.session.id, view.session.workspace, row, point],
  );
  const selected =
    regionLocation && regionLocation.path === point?.path && regionLocation.line === point?.line;
  const heading = useRef<HTMLHeadingElement>(null);
  const lines = locations.filter(l=>l.line);
  const regionSource=regionLocation && locationSource(view,row,regionLocation);
  const button = regionSource && htmlPath(regionSource.path) && /<button\b|role\s*=\s*["']button["']/iu.test(regionSource.text);
  const visual = button ? '看按钮' : '看区域';
  useEffect(() => {
    heading.current?.focus();
  }, [target]);
  const issue = !problem
    ? '无可定位的失败'
    : changed
      ? '检查已有更新'
      : truncated
        ? '输出不完整'
        : target === 'region' && !region
          ? '无页面坐标'
          : !locations.some((l) => l.line) && !region
            ? '无可靠行号或测量位置'
            : undefined;
  return (
    <div className="wi-detail wf-location">
      <div>
        <button className="wf-back" onClick={back}>
          ‹ 返回检查
        </button>
      </div>
      {(issue || !target) && <h3 tabIndex={-1} ref={heading}>{issue || '选择检查位置'}</h3>}
      {!issue && (!target ? (
        <div className="wf-choice">
          {lines.map(l=><button type="button" key={l.path + ':' + l.line} onClick={()=>choose(l)}>
            <Icon name="source" size={16}/><b>看代码</b><span>{l.path}　 第 {l.line} 行</span><Icon name="forward" size={13}/>
          </button>)}
          {region && <button type="button" onClick={()=>choose('region')}>
            <Icon name="workbench" size={16}/><b>{visual}</b><span>{region.w} × {region.h} px</span><Icon name="forward" size={13}/>
          </button>}
        </div>
      ) : source ? (
        <Context source={source} rect={selected?region:undefined} comparison={comparison}
          back={back} current={()=>open(source.path)}
          fallback={target==='region' && region ? <Diagram {...region}/> : undefined}
          open={target==='region'?undefined:()=>open(source.path,source.line)}>
          <h3>{target==='region'?'问题示意':row.tool==='run_tests'?'项目测试未通过':'命令执行失败'}</h3>
          {comparison && <Compare {...comparison}/>}
        </Context>
      ) : target==='region' && region && !regionLocation ? (
        <><h3>上次检查的问题示意</h3><Diagram {...region}/></>
      ) : (
        <p role="status">缺少文件版本记录</p>
      ))}
    </div>
  );
}
