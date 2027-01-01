import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { Icon } from '../../renderer/Icons';
import { GitIcon } from './GitIcon';
import type { Message, View } from '../shared';
import { MeasuredRepair } from './WorkCheckParts';
import { checkAfterEdit, checkEvidence, retest, workChecks, measuredRepair, workCheckCaption, workCheckScope } from './work-issue-model';
import { useWorkCheckVersion } from './useWorkCheckVersion';
import { htmlPath } from './work-preview-model';
import { isAppliedFileChange, type ChangeTurn, type DiffResult } from './workbench-diff-model';
import type { WorkbenchSelection } from './Workbench';
import { moveTab, orderedTabs, readTabOrder, saveTabOrder, startTabDrag } from './work-tab-order';
import { WorkMenu } from './WorkMenu';
import './work-tab-manager.css';
export type WorkTool = 'files' | 'changes' | 'render' | 'checks';
const contentKinds = {
  browser: ['globe', '网页'],
  terminal: ['terminal', '终端'],
  files: ['folder', '文件'],
  changes: ['changes', '变更'],
  repository: ['source', 'Git'],
  side: ['chat', '侧边对话'],
} as const;

export interface WorkContentTab {
  id: string;
  kind: keyof typeof contentKinds;
  title?: string;
  path?: string;
  selected: boolean;
  onSelect: () => void;
  onClose?: () => void;
}

// The strip is the offset parent. Move only its horizontal viewport, never
// the transcript, workbench content or an ancestor of the window controls.
export function revealWorkTab(strip: HTMLElement, tab: HTMLElement) {
  if (!strip.clientWidth) return;
  const left = tab.offsetLeft - 4;
  const right = tab.offsetLeft + tab.offsetWidth + 4;
  if (left < strip.scrollLeft) strip.scrollLeft = Math.max(0, left);
  else if (right > strip.scrollLeft + strip.clientWidth)
    strip.scrollLeft = Math.min(strip.scrollWidth, right) - strip.clientWidth;
}

export function watchWorkTabs(strip: HTMLElement) {
  const wheel = (event: WheelEvent) => {
    // Native sideways gestures include inertia, trackpad diagonals and
    // horizontal wheels. Only translate a strictly vertical wheel.
    if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.deltaX || !event.deltaY) return;
    const max = strip.scrollWidth - strip.clientWidth;
    if (max <= 0) return;
    const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? strip.clientWidth : 1;
    const next = Math.min(max, Math.max(0, strip.scrollLeft + event.deltaY * unit));
    if (next === strip.scrollLeft) return;
    event.preventDefault();
    strip.scrollLeft = next;
  };
  const reveal = () => {
    const tab = strip.querySelector<HTMLElement>('[data-work-tab][data-current]');
    if (tab) revealWorkTab(strip, tab);
  };
  strip.addEventListener('wheel', wheel, { passive: false });
  const observer = new ResizeObserver(reveal);
  observer.observe(strip);
  reveal();
  return () => {
    observer.disconnect();
    strip.removeEventListener('wheel', wheel);
  };
}

function ContentTabs({ items: source, sessionId, browse }: {
  items: WorkContentTab[];
  sessionId?: string;
  browse?: () => void;
}) {
  const [query, filter] = useState('');
  const [order, setOrder] = useState(() => readTabOrder(sessionId));
  const items = orderedTabs(source, order);
  const cancelDrag = useRef<(() => void) | undefined>(undefined);
  const blockClick = useRef(false);
  const moved = useRef<HTMLButtonElement | null>(null);
  function reorder(from: number, to: number, button: HTMLButtonElement) {
    const next = moveTab(items, order, from, to);
    if (next === order) return;
    moved.current = button;
    setOrder(next);
    saveTabOrder(sessionId, next);
  }
  const strip = useRef<HTMLElement>(null);
  // Fresh callback identities on every streaming update must not pull the
  // reader back to the selected tab while they scroll through the others.
  const layout = JSON.stringify(items.map(t => [t.id, t.kind, t.title, t.selected, !!t.onClose]));
  const identities = JSON.stringify(items.map(t => [t.kind, t.id]));
  useLayoutEffect(() => () => {
    cancelDrag.current?.();
    cancelDrag.current = undefined;
  }, [identities]);
  useLayoutEffect(() => {
    const stop = watchWorkTabs(strip.current!);
    const button = moved.current;
    moved.current = null;
    if (button && strip.current!.contains(button)) {
      button.focus({ preventScroll: true });
      revealWorkTab(strip.current!, button.parentElement!);
    }
    return stop;
  }, [layout]);

  return (
    <div className="work-dock work-content-dock">
      <nav
        ref={strip}
        aria-label={browse ? "已打开的文件" : "项目工作台"}
        className="work-content-strip"
        onPointerDownCapture={() => {
          cancelDrag.current?.();
          blockClick.current = false;
        }}
        onClickCapture={e => {
          if (!blockClick.current || !e.detail) return;
          e.preventDefault();
          e.stopPropagation();
          blockClick.current = false;
        }}
        onKeyDown={e => {
          if (e.defaultPrevented || e.nativeEvent.isComposing || e.ctrlKey || e.metaKey ||
              e.shiftKey || !['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) return;
          const buttons = Array.from(e.currentTarget.querySelectorAll<HTMLButtonElement>('[data-work-tool]'));
          const from = buttons.findIndex(button => button.parentElement?.contains(e.target as Node));
          if (from < 0) return;
          if (e.altKey) {
            if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
            e.preventDefault();
            e.stopPropagation();
            cancelDrag.current?.();
            reorder(from, from + (e.key === 'ArrowLeft' ? -1 : 1), buttons[from]);
            return;
          }
          const index = e.key === 'Home' ? 0 : e.key === 'End' ? buttons.length - 1 :
            (from + (e.key === 'ArrowLeft' ? -1 : 1) + buttons.length) % buttons.length;
          e.preventDefault();
          e.stopPropagation();
          buttons[index].focus({ preventScroll: true });
        }}
      >
        {items.map(item => {
          const [icon, label] = contentKinds[item.kind];
          const title = item.title?.trim();
          const detail = title && title !== label ? title : undefined;
          const name = detail ? label + ' · ' + detail : label;
          return (
            <div
              className="work-content-tab"
              key={item.id}
              data-work-tab={item.id}
              data-current={item.selected || undefined}
              onFocus={e => revealWorkTab(e.currentTarget.parentElement!, e.currentTarget)}
            >
              <button
                type="button"
                data-work-tool={item.kind}
                aria-keyshortcuts="Alt+ArrowLeft Alt+ArrowRight"
                onPointerDown={e => {
                  const button = e.currentTarget;
                  cancelDrag.current = startTabDrag(strip.current!, button, e.nativeEvent,
                    () => { blockClick.current = true; }, (from, to) => reorder(from, to, button));
                }}
                title={item.path ?? name}
                aria-label={name}
                aria-pressed={item.selected}
                onClick={() => item.onSelect()}
              >
                {item.kind === 'repository' ? <GitIcon /> :
                  <Icon name={browse && item.kind === 'files' ? 'file' : icon} size={15} />}
                {(!browse || !detail) && <span>{label}</span>}
                {detail && <span className="work-tab-title">{!browse && '· '}{detail}</span>}
              </button>
              {item.onClose && (
                <button
                  type="button"
                  data-tab-close
                  title={'关闭 ' + name}
                  aria-label={'关闭标签 ' + name}
                  onClick={() => item.onClose?.()}
                >
                  <span aria-hidden="true">×</span>
                </button>
              )}
            </div>
          );
        })}
      </nav>
      {browse && <>
        {items.length > 2 && <WorkMenu name="全部打开的文件" label={'全部 ' + items.length}>
          <input type="search" placeholder="查找打开的文件" aria-label="查找打开的文件"
            value={query} onChange={e => filter(e.target.value)} />
          {items.filter(t => (t.path || t.title || '').toLowerCase().includes(query.trim().toLowerCase())).map(t =>
            <button key={t.id} aria-pressed={t.selected} onClick={() => { filter(''); t.onSelect(); }}>
              {t.path || t.title || contentKinds[t.kind][1]}
            </button>)}
        </WorkMenu>}
        <button className="pi-icon-button" type="button" onClick={browse} aria-label="浏览项目文件" title="浏览项目文件">
          <Icon name="folder" size={17} />
        </button>
      </>}
    </div>
  );
}

export interface WorkDockControls {
  selected: 'files' | 'changes' | 'terminal' | 'side';
  browse: () => void;
  changes: () => void;
  terminal: () => void;
  side: () => void;
  sidePending: boolean;
}

export function WorkTools({ active, items, children, sessionId, controls }: {
  controls?: WorkDockControls;
  sessionId?: string;
  active: boolean;
  items: WorkContentTab[];
  children: ReactNode;
}) {
  if (!active) return <>{children}</>;
  if (controls) {
    const files = items.filter(t => t.kind === 'browser' || (t.kind === 'files' && !!t.title));
    const sides = items.filter(t => t.kind === 'side');
    const row = controls.selected === 'files' ? files : controls.selected === 'side' && sides.length > 1 ? sides : [];
    return <>
      <nav className="studio-tools" aria-label="工作台工具">
        {(['files', 'changes', 'terminal', 'side'] as const).map(kind =>
          <button key={kind} type="button" data-studio-tool={kind}
            disabled={kind === 'side' && controls.sidePending}
            aria-pressed={controls.selected === kind} onClick={kind === 'files' ? controls.browse : controls[kind]}>
            {contentKinds[kind][1]}
          </button>)}
      </nav>
      {!!row.length && <ContentTabs key={sessionId + ':' + controls.selected} items={row} sessionId={sessionId}
        browse={controls.selected === 'files' ? controls.browse : undefined} />}
    </>;
  }
  return items.length ? <ContentTabs key={sessionId} items={items} sessionId={sessionId} /> : null;
}

// Read-only output from the selected session. Opening it never starts a shell.
export function WorkOutput({ view, onTrace }: { view: View; onTrace: (id: string) => void }) {
  const event = view.messages.findLast(
    (m) => m.role === 'tool' && !m.priorWorkspace && (m.tool === 'run_tests' || m.tool === 'run_shell'),
  );
  const version = useWorkCheckVersion(view, event);
  if (!event) return null;
  const test = event.tool === 'run_tests';
  const caption = test && workCheckCaption(checkEvidence(view, event).status, version);
  const scope = test && workCheckScope(version);
  let text = event.text;
  if (text.startsWith('{') && text.length < 200000) {
    try {
      const log = JSON.parse(text);
      const parts = [log?.output, log?.stdout, log?.stderr].filter((p) => typeof p === 'string');
      if (parts.length) text = parts.join('\n');
    } catch {
      /* Keep raw output when it is not a tool envelope. */
    }
  }
  return (
    <details className="work-output" key={event.id}>
      <summary>
        <Icon name="terminal" size={14} />
        {test ? '最近的项目测试' : '最近的终端记录'}
        <span>
          {caption ? caption.text : event.running
            ? '执行中'
            : event.error
              ? '有异常'
              : typeof event.exitCode === 'number'
                ? '退出码 ' + event.exitCode
                : '查看输出'}
        </span>
      </summary>
      {scope && <p className="work-test-scope">{scope}</p>}
      <pre>
        {event.command && event.command + '\n'}
        {text.slice(0, 12000)}
        {text.length > 12000 && '\n…请查看完整轨迹'}
      </pre>
      <button onClick={() => onTrace(event.entryId ?? event.id)}>在轨迹中查看</button>
    </details>
  );
}

export interface ReviewActions {
  preview: (path: string) => void;
  checks: (id: string) => void;
  daily?: boolean;
  active?: WorkbenchSelection['tab'];
}

// Use the existing bounded, cached snapshot diff. Never attribute a prior
// test to the most recent edit or infer which assertion a changed line fixes.
export function WorkReview({
  view,
  turn,
  lookup,
  actions,
  grouped,
  latest = true,
}: {
  view: View;
  turn: ChangeTurn;
  lookup: (m: Message) => DiffResult | undefined;
  actions: ReviewActions;
  latest?: boolean;
  grouped?: { file: ReactNode; openFile: () => void; changes?: () => void; rewind?: () => void };
}) {
  const [details, expand] = useState(false);
  const [code, reveal] = useState(false);
  const last = turn.changes.at(-1);
  const run = last && isAppliedFileChange(last) ? checkAfterEdit(view, last) : undefined;
  const recent = workChecks(view, true);
  const current = !!run && (latest || recent.find(m => m.tool === 'run_tests') === run);
  const version = useWorkCheckVersion(view, run, current);
  if (!last || !isAppliedFileChange(last)) return null;
  const diff = last.truncated ? undefined : lookup(last);
  const excerpt = diff && 'parts' in diff ? diff.parts.filter((p) => p.added || p.removed).slice(0, 2) : [];
  const page = turn.changes.findLast((m) => htmlPath(m.file))?.file;
  const check = run && checkEvidence(view, run);
  const previous = run && recent[recent.indexOf(run) + 1];
  const match = actions.daily && run && previous && recent.includes(run) ? retest(view, previous, run) : undefined;
  const showRecordedEffect = !version || version.status === 'current';
  const repair = run && previous && recent.includes(run) && showRecordedEffect && measuredRepair(view, previous, run);
  const editIndex = view.messages.indexOf(last);
  const preview = page && !view.messages.some((m, index) => m.role === 'tool' &&
    ((m.applied && m.file === page) || m.tool === 'run_shell') && index > editIndex);
  const daily = actions.daily;
  const comparison = check?.ambiguous ? undefined : check?.comparison;
  const caption = check && workCheckCaption(check.status, version, !current);
  const scope = workCheckScope(version);
  const reason = version?.status === 'failed' && !version.measurement && comparison
    ? ` · 实测 ${comparison.actual.value}${comparison.actual.unit} / 目标 ${comparison.expected.operator}${comparison.expected.value}${comparison.expected.unit}`
    : version?.status === 'failed' && check?.code
      ? ' · ' + check.code
      : '';
  if (!grouped && !check && !page && !excerpt.length) return null;
  return (
    <section
      className="work-review"
      data-daily={daily || undefined}
      data-work-change={grouped ? turn.id : undefined}
      aria-label={grouped ? '本轮文件与检查' : '最近一次修改与检查'}
    >
      {grouped && (
        <header className="wf-change-head">
          {grouped.file}
          <button className="wf-detail-toggle" aria-expanded={details} onClick={() => expand(!details)}>
            {details ? '收起详情' : '变更详情'} <span aria-hidden="true">{details ? '⌃' : '⌄'}</span>
          </button>
        </header>
      )}
      {repair && repair.after.path === last.file && <MeasuredRepair pair={repair} />}
      {!repair && daily && match && showRecordedEffect && match.after.path === last.file && (
        <p className="wr-effect">第 {match.after.line} 行 · 实测从 {match.before.actual.value} {match.before.actual.unit} 变为 {match.after.actual.value} {match.after.actual.unit}</p>
      )}
      {!!excerpt.length && (!daily || code) && (
        <div className="work-snippet">
          {!grouped && <div title={last.file}>{last.file} · 最近改动节选</div>}
          {excerpt.map((part, i) => (
            <code key={i} data-added={part.added || undefined}>
              {part.added ? '+ ' : '− '}
              {part.value.slice(0, 300).split('\n', 1)[0]}
            </code>
          ))}
        </div>
      )}
      {grouped && details && (
        <div className="wf-file-actions">
          <button onClick={grouped.openFile}>打开文件</button>
          {grouped.changes && <button onClick={grouped.changes}>查看完整变更</button>}
          {grouped.rewind && <button onClick={grouped.rewind}>从此轮回退</button>}
        </div>
      )}
      <div className="work-review-actions">
        {grouped && !daily && !details && (
          <button className="wf-file" onClick={grouped.openFile}>
            打开文件 ↗
          </button>
        )}
        {caption && run &&
          (!recent.includes(run) ? (
            <span data-check={caption.state}>{caption.text}{reason}</span>
          ) : (
            <button onClick={() => actions.checks(run.id)} data-check={caption.state}>
              {caption.text}{reason} ›
            </button>
          ))}
        {daily && !!excerpt.length && <button aria-expanded={code} onClick={() => reveal(!code)}>
          {code ? '收起代码差异' : '查看代码差异'}
        </button>}
        {preview && page && actions.active !== 'render' && (
          <button
            className="work-open-preview"
            onClick={() => actions.preview(page)}
            title="有完整快照时自动对照修改前后"
          >
            {daily ? '查看页面' : '查看预览'}
          </button>
        )}
      </div>
      {scope && !repair && <p className="work-test-scope">{scope}</p>}
    </section>
  );
}
