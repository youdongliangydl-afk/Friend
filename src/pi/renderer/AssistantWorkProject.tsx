import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Icon } from '../../renderer/Icons';
import { PdfSpread, turnPdf } from './PdfReader';
import { ResultsTable } from './ResultsTable';
import type { AssistantWorkExecution, AssistantWorkItem, AssistantWorkPreview } from '../assistant-work-access';
import {
  executionLocation, fileName, readWorkDetail, readWorkFile, readWorkThread, resolveWorkLocation, sameFile, type WorkDestination, type WorkFile, type WorkIndex,
} from './assistant-work-model';
import { useWorkRead, type AssistantWorkController } from './use-assistant-work';

export { useAssistantWork, type AssistantWorkController } from './use-assistant-work';

type ControllerProps = { controller: AssistantWorkController };
const shortDate = new Intl.DateTimeFormat('zh-CN', {
  month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit',
});
const dateOf = (at: number) => Number.isFinite(new Date(at).valueOf()) ? shortDate.format(at) : '';
const titleOf = (item: AssistantWorkItem, task: AssistantWorkExecution) =>
  item.title === task.title ? item.title : item.title + ' · ' + task.title;

// Kept only for this mounted destination. Never cache messages, file bytes,
// access tokens, or an answer from a previous authorization check.
type ScrollPoint = { top?: number; left?: number };
type PreviewPlace = { file: WorkFile; page?: number; zoom?: string; raw?: boolean; limit: number; table: ScrollPoint; dialog: ScrollPoint };
type ReadingPlace = {
  list: ScrollPoint; picker: ScrollPoint; thread: ScrollPoint; files: ScrollPoint;
  expanded: boolean; preview?: PreviewPlace;
};
const newPlace = (): ReadingPlace => ({
  list: {}, picker: {}, thread: {}, files: {}, expanded: false, preview: undefined,
});

function useReadingPosition<T extends HTMLElement>(point: ScrollPoint, ready = true) {
  const ref = useRef<T>(null);
  useLayoutEffect(() => {
    const node = ref.current;
    if (!ready || !node) return;
    node.scrollTop = point.top ?? 0;
    node.scrollLeft = point.left ?? 0;
    const remember = () => {
      if (!node.getClientRects().length) return;
      point.top = node.scrollTop;
      point.left = node.scrollLeft;
    };
    node.addEventListener('scroll', remember, { passive: true });
    return () => {
      remember();
      node.removeEventListener('scroll', remember);
    };
  }, [point, ready]);
  return ref;
}

// Loading is not a denial. A rejected check, however, must discard the
// bookmark too, even if the same IDs later become accessible again.
function useClearOnDenial(place: ReadingPlace, denied: boolean) {
  useLayoutEffect(() => {
    if (denied) Object.assign(place, newPlace());
  }, [place, denied]);
}

// Kept outside the organizer and filesystem tree. Neither archive nor drag/drop
// operations may receive an assistant project, task or directory by accident.
export function AssistantWorkNav({ controller: c, recent }: ControllerProps & { recent?: boolean }) {
  const { index, target } = c;
  if (!c.enabled) return null;
  if (recent) {
    if (!index || !c.recents.length) return null;
    return (
      <section className="pi-assistant-work-nav" aria-label="最近查看">
        <div className="pi-section-title">最近查看</div>
        {c.recents.map((location) => {
          const match = resolveWorkLocation(index, { ...index, location });
          if (!match?.execution) return null;
          const label = titleOf(match.item, match.execution);
          return (
            <button type="button" key={location.sessionId} data-assistant-recent={location.sessionId}
              aria-current={target?.location?.sessionId === location.sessionId}
              title={label} onClick={() => c.open(location)}>
              <Icon name="history" size={15} /><span className="pi-label">{label}</span>
            </button>
          );
        })}
      </section>
    );
  }
  return (
    <section className="pi-assistant-work-nav" aria-label="助理项目">
      <button type="button" data-assistant-project="" aria-label="个人助理" aria-current={!!target && !target.location}
        aria-expanded={!!target} onClick={() => c.open()}>
        <Icon name="folder" size={16} /><span className="pi-label">个人助理</span>
        <Icon name="eye" size={14} />
      </button>
      {target && !!index?.items.length && (
        <div className="pi-assistant-work-children">
          {index.items.map((item) => (
            <button type="button" key={item.id} title={item.title} aria-current={target.location?.itemId === item.id}
              onClick={() => c.open(executionLocation(item, item.executions.length === 1 ? item.executions[0] : undefined))}>
              <Icon name="chat" size={14} /><span className="pi-label">{item.title}</span>
            </button>
          ))}
        </div>
      )}
    </section>
  );
}

function Message({ children, retry }: {children: ReactNode; retry?: () => void}) {
  return (
    <div role="status" className="pi-assistant-work-state">{children}
      {retry && <button type="button" onClick={retry}>重新查看</button>}
    </div>
  );
}

function Status({ label }: {label: string}) {
  return <span className="pi-assistant-work-status">{label}</span>;
}

function ItemList({ controller: c, index, place }: ControllerProps & { index: WorkIndex; place: ReadingPlace }) {
  const list = useReadingPosition<HTMLElement>(place.list);
  return (
    <section ref={list} className="pi-assistant-work-index" aria-label="个人助理项目">
      <h1>个人助理</h1>
      {!index.items.length ? <Message>暂时没有可查看的任务</Message> : (
        <div className="pi-assistant-work-list">
          {index.items.map((item) => {
            const only = item.executions.length === 1 ? item.executions[0] : undefined;
            return (
              <button type="button" key={item.id} data-work-item={item.id}
                onClick={() => c.open(executionLocation(item, only))}>
                <Icon name="chat" size={19} />
                <span className="pi-assistant-work-label">
                  <strong>{only ? titleOf(item, only) : item.title}</strong>
                  <small>{item.executions.length} 个执行会话　{dateOf(item.updated)}</small>
                </span>
                <Status label={item.statusLabel} />
                <Icon name="forward" size={15} />
              </button>
            );
          })}
        </div>
      )}
    </section>
  );
}

function PreviewBody({ data, position }: {data: AssistantWorkPreview; position: PreviewPlace}) {
  const [limit, setLimit] = useState(position.limit);
  const table = useReadingPosition<HTMLDivElement>(position.table);
  const [raw, setRaw] = useState(!!position.raw);
  if (data.kind !== 'text') return <Message>{data.reason || '该版本暂不支持预览'}</Message>;
  const rows = data.rows;
  return (
    <>
      {data.earlier && <p>来自当时读取的版本</p>}
      {data.table && <div className="aw-file-options">
        <div role="group" aria-label="表格显示方式">
          <button type="button" aria-pressed={!raw} onClick={() => setRaw(position.raw = false)}>表格</button>
          <button type="button" aria-pressed={raw} onClick={() => setRaw(position.raw = true)}>原始文本</button>
        </div>
        <span>{data.table.label}</span>
      </div>}
      {!raw && rows?.length && data.table ? (
        <ResultsTable name="原文件内容" rows={rows} rowNumbers viewport={table} partial={data.truncated} />
      ) : !raw && rows?.length ? (
        <>
          <div className="pi-assistant-work-table" tabIndex={0} ref={table}>
            <table aria-label="原文件内容"><tbody>
              {rows.slice(0, limit).map((row, i) => (
                <tr key={i} data-total={data.table?.totalRow === row.row || undefined}>
                  <th scope="row">{row.sheet || (row.page && '第 ' + row.page + ' 页')} {row.row}</th>
                  {row.cells.map((value, j) => i === 0 && data.table?.header
                    ? <th key={j} scope="col">{value}</th>
                    : <td key={j}>{value}</td>)}
                </tr>
              ))}
            </tbody></table>
          </div>
          {limit < rows.length &&
            <button type="button" onClick={() => {
              position.limit = limit + 100;
              setLimit(position.limit);
            }}>显示更多行</button>}
        </>
      ) : data.text ? <pre>{data.text}</pre> : !data.reason && <p>该版本没有可显示的文字</p>}
      {(data.truncated || data.reason) && <p>{data.reason || '仅显示部分内容'}</p>}
    </>
  );
}

type FileProps = {
  index: WorkIndex; item: AssistantWorkItem; execution: AssistantWorkExecution;
};
function FilePreview({ index, item, execution, position, close }: FileProps & {
  position: PreviewPlace; close: (denied?: boolean) => void;
}) {
  const { file } = position;
  const isPdf = file.role !== 'source' && /\.pdf$/iu.test(file.path);
  const [page, setPage] = useState(position.page ?? 1);
  const [zoom, setZoom] = useState(position.zoom ?? 'fit');
  const [{ count, limit }, setPages] = useState({ count: 0, limit: 0 });
  const read = useMemo(() => () => readWorkFile(window.friendPi, index, item, execution, file, isPdf ? page : undefined),
    [index, item, execution, file, isPdf, page]);
  const preview = useWorkRead(read);
  const pdf = preview?.value?.pdf;
  const [strip, setStrip] = useState<Record<number, string>>();
  const [broken, setBroken] = useState<number>();
  const turn = (next: number) => {
    if (!Number.isSafeInteger(next) || next < 1 || next > limit || next === page) return;
    position.page = next;
    setPage(next);
  };
  useLayoutEffect(() => { if (pdf?.thumbnails) setStrip(pdf.thumbnails); }, [pdf]);
  useLayoutEffect(() => { if (pdf) setPages({ count: pdf.pageCount, limit: pdf.limit }); }, [pdf]);
  const dialog = useReadingPosition<HTMLDialogElement>(position.dialog, !!preview?.value);
  useLayoutEffect(() => {
    if (preview?.error) close(true);
  }, [preview?.error, close]);
  useLayoutEffect(() => {
    const el = dialog.current!;
    el.showModal();
    return () => el.close();
  }, []);
  return (
    <dialog ref={dialog} className="pi-assistant-work-preview aw-file" aria-label={fileName(file.path)}
      onKeyDown={e => {
        e.stopPropagation();
        if (isPdf) turnPdf(e, page, limit, turn);
      }}
      onCancel={(e) => { e.preventDefault(); close(); }}>
      <header>
        <span className="aw-file-type" data-pdf={isPdf}>{isPdf ? 'PDF' : /\.csv$/iu.test(file.path) ? 'CSV' : <Icon name="file" size={17} />}</span>
        <div><strong title={file.path}>{fileName(file.path)}</strong>
          <small>{titleOf(item, execution)} · {file.role === 'source' ? '来源文件' : '结果文件'}</small>
        </div>
        <span><Icon name="eye" size={14} />仅查看</span>
        <button type="button" aria-label="关闭预览" onClick={() => close()}>×</button>
      </header>
      {pdf && broken !== pdf.page ? (
        <PdfSpread page={page} count={pdf.pageCount} move={turn} thumbnails={strip}>
        <div className="aw-pdf-paper" key={pdf.page} tabIndex={0}>
          <img alt={fileName(file.path) + ' 第 ' + pdf.page + ' 页'} src={pdf.data}
            style={{ width: zoom === 'fit' ? '100%' : zoom }} onError={() => setBroken(pdf.page)} />
        </div>
        </PdfSpread>
      ) : pdf ? <Message>本页图像无法显示。</Message>
        : preview?.value ? <PreviewBody data={preview.value} position={position} />
        : <Message>正在打开这个版本…</Message>}
      {isPdf && count > 0 && <footer>
        <select aria-label="缩放" value={zoom} onChange={e => setZoom(position.zoom = e.target.value)}>
          <option value="fit">适合宽度</option>
          {['125%', '150%', '200%'].map(scale => <option key={scale}>{scale}</option>)}
        </select>
        <button type="button" aria-label="上一页" disabled={page <= 1} onClick={() => turn(page - 1)}><Icon name="back" size={15} /></button>
        <select aria-label="PDF 页码" value={page} data-page-number={page} onChange={e => turn(Number(e.target.value))}>
          {Array.from({ length: limit }, (_, i) =>
            <option key={i} value={i + 1}>第 {i + 1} 页 / {count}</option>)}
        </select>
        <button type="button" aria-label="下一页" disabled={page >= limit} onClick={() => turn(page + 1)}>
          <Icon name="forward" size={15} />
        </button>
        {count > limit && <small>仅预览前 {limit} 页</small>}
      </footer>}
    </dialog>
  );
}

function TaskFiles({ index, item, execution, place }: FileProps & { place: ReadingPlace }) {
  const files = useReadingPosition<HTMLElement>(place.files);
  const [active, setActive] = useState(place.preview);
  const [denied, setDenied] = useState(false);
  const available = active && execution.files.some((entry) =>
    sameFile(entry, active.file) && entry.role === active.file.role);
  function open(file: WorkFile) {
    const position = { file: { path: file.path, version: file.version, role: file.role }, limit: 100, table: {}, dialog: {} };
    place.preview = position;
    setActive(position);
    setDenied(false);
  }
  function close(unavailable = false) {
    place.preview = undefined;
    setActive(undefined);
    setDenied(unavailable);
  }
  useLayoutEffect(() => {
    if (active && !available) close(true);
  }, [active, available]);
  return (
    <aside ref={files} className="pi-assistant-work-files" aria-label="任务文件">
      <h2>任务文件</h2>
      {denied && <p role="status">暂时无法查看这个版本</p>}
      {execution.fileStatus ? <p>{execution.fileStatus}</p> : !execution.files.length && <p>暂无可查看的文件</p>}
      {execution.files.map((f, i) => {
        const label = fileName(f.path);
        const duplicate = execution.files.some((other) => other !== f && fileName(other.path) === label);
        return (
          <button type="button" key={JSON.stringify([f.path, f.version, i])}
            data-work-file={f.role ?? 'result'} title={f.path} onClick={() => open(f)}>
            <Icon name="file" size={17} />
            <span className="pi-assistant-work-label"><strong>{duplicate ? f.path : label}</strong>
              <small>{f.role === 'source' ? '来源文件' : '结果文件'}</small></span>
            <Icon name="forward" size={14} />
          </button>
        );
      })}
      {active && available && <FilePreview index={index} item={item} execution={execution} position={active} close={close} />}
    </aside>
  );
}

const statusNames = new Map([
  ['running', '进行中'], ['waiting', '等待中'], ['done', '已完成'], ['failed', '未完成'],
  ['review', '待核对'], ['stopped', '已停止'], ['cancelled', '已取消'], ['missed', '已错过'],
  ['paused', '已暂停'], ['scheduled', '已安排'],
]);

function Thread({ controller, index, item, execution, place }: FileProps & ControllerProps & { place: ReadingPlace }) {
  const { visited, refresh } = controller;
  const read = useMemo(() => () => readWorkThread(window.friendPi, index, item, execution),
    [index, item, execution]);
  const result = useWorkRead(read);
  const thread = useReadingPosition<HTMLElement>(place.thread, !!result?.value);
  useClearOnDenial(place, !!result?.error);
  useEffect(() => {
    if (result?.value) visited(executionLocation(item, execution));
  }, [result, visited, item, execution]);
  if (!result?.value) return result?.error
    ? <Message retry={refresh}>暂时无法查看这件事</Message> : <Message>读取执行会话…</Message>;
  const { messages, truncated } = result.value;
  return (
    <div className="pi-assistant-work-body">
      <section ref={thread} className="pi-assistant-work-thread" aria-label="执行会话" tabIndex={0}>
        <h1>{execution.title}</h1>
        <div className="pi-assistant-work-line">
          <Status label={execution.statusLabel} /><time>{dateOf(execution.updated)}</time>
        </div>
        {truncated && <p className="pi-assistant-work-note">仅显示最近可以查看的部分记录</p>}
        {messages.map((message) => (
          <article key={message.id}>
            <Icon name={message.role === 'user' ? 'smart' : 'workbench'} />
            <div><b>{message.role === 'user' ? '任务要求' : '执行记录'}</b>
              <time>{dateOf(message.at)}</time>
              <p>{message.text}</p>
            </div>
          </article>
        ))}
        {!messages.length && <p className="pi-assistant-work-note">暂时没有可查看的对话记录</p>}
        {!!execution.runs.length &&
          <details className="pi-assistant-work-runs" open={place.expanded}
            onToggle={(event) => { place.expanded = event.currentTarget.open; }}>
            <summary>执行轮次 · {execution.runs.length}</summary>
            {execution.runs.map((run) => (
              <div key={run.id}><time>{dateOf(run.at)}</time>
                <b>{statusNames.get(run.status) || '执行记录'}</b>
                {run.summary && <p>{run.summary}</p>}
              </div>
            ))}
          </details>}
      </section>
      <TaskFiles index={index} item={item} execution={execution} place={place} />
    </div>
  );
}

function ItemDetail({ controller: c, index, target, place }: ControllerProps & {
  index: WorkIndex; target: WorkDestination; place: ReadingPlace;
}) {
  const read = useMemo(() => () => readWorkDetail(window.friendPi, index, target),
    [index, target]);
  const data = useWorkRead(read);
  const picker = useReadingPosition<HTMLElement>(place.picker, !!data?.value);
  useClearOnDenial(place, !!data?.error);
  if (!data?.value) return data?.error
    ? <Message retry={c.refresh}>暂时无法查看这件事</Message> : <Message>读取任务…</Message>;
  const { item, executions, current } = data.value;
  if (!current) return (
    <nav className="pi-assistant-work-index pi-ho-review" ref={picker} aria-label="执行会话列表">
      <h1>{item.title}</h1>
      {item.report && <>
        <div className="pi-ho-verdict">
          {item.report.decision && <><b><Icon name="check" size={17}/>你的决定</b>
            <strong>{item.report.decision}</strong></>}
          <details><summary>查看原汇报</summary><p>{item.report.text}</p></details>
        </div>
      </>}
      <h2>核对历史 <small>{executions.length} 个执行会话</small></h2>
      {executions.map(execution => {
        const review = execution.review;
        const sources = review?.sources.length ? review.sources :
          execution.files.filter(f => f.role === 'source').map(f => fileName(f.path));
        return <button type="button" key={execution.sessionId} data-work-execution={execution.sessionId}
          onClick={() => c.open(executionLocation(item, execution))}>
          <Icon name="chat" size={18}/>
          <span>
            <strong>{execution.title}</strong>
            {review?.disposition && <b data-choice={review.disposition}>
              {review.disposition === 'adopted' ? '本次采纳' : '原草案 · 未采用'}
            </b>}
            {review?.summary && <span className="pi-ho-summary">{review.summary}</span>}
            <small>{sources.length > 0 && <><Icon name="file" size={14}/>{sources.join('、')} · </>}
              {dateOf(execution.updated)} {execution.statusLabel}</small>
          </span>
          <span className="pi-ho-thread">查看会话<Icon name="forward" size={15}/></span>
        </button>;
      })}
    </nav>
  );
  return (
    <>
      <nav ref={picker} className="pi-assistant-work-picker" aria-label="执行会话列表">
        {executions.map((execution) => (
          <button type="button" key={execution.sessionId} data-work-execution={execution.sessionId}
            aria-current={current?.sessionId === execution.sessionId}
            onClick={() => c.open(executionLocation(item, execution))}>
            <Icon name="chat" size={15} /><span>{execution.title}</span>
          </button>
        ))}
      </nav>
      {current && <Thread key={current.sessionId} index={index} item={item} execution={current} controller={c} place={place} />}
    </>
  );
}

type ProjectProps = ControllerProps & { modeSwitch?: ReactNode; onExpand?: () => void; onSearch: () => void };
export function AssistantWorkProject({ controller: c, modeSwitch, onExpand, onSearch }: ProjectProps) {
  const { target, index } = c;
  // The controller preserves this exact owner/project/item/task/session target
  // across revalidation, replacing it for every explicit navigation.
  const place = useMemo(newPlace, [target]);
  const selected = index && target && resolveWorkLocation(index, target);
  useClearOnDenial(place, !!c.failed || !!(index && target?.location && !selected));
  if (!target) return null;
  return (
    <main className="pi-content pi-assistant-work" aria-label="个人助理 · 仅查看">
      <header className="pi-titlebar">
        {modeSwitch}
        {onExpand && <button type="button" className="pi-icon-button" aria-label="展开侧栏"
          onClick={onExpand}><Icon name="sidebar" size={17} /></button>}
        <button type="button" className="pi-assistant-work-crumb"
          aria-label={selected?.execution && selected.item.executions.length > 1 ? '返回核对历史' :
            target.location ? '返回个人助理项目' : '返回工作区'}
          onClick={() => selected?.execution && selected.item.executions.length > 1 ?
            c.open(executionLocation(selected.item)) : target.location ? c.open() : c.close()}>
          <Icon name="back" size={16} /><span>个人助理</span>
        </button>
        {selected && <span className="pi-title">{selected.item.title}</span>}
        <span className="pi-spacer" />
        <span className="pi-assistant-work-read"><Icon name="eye" size={15} />仅查看</span>
        <button className="pi-icon-button" type="button" aria-label="搜索工作区" title="搜索工作区"
          onClick={onSearch}><Icon name="search" size={17} /></button>
        <button className="pi-icon-button" type="button" aria-label="关闭个人助理项目" title="返回工作区"
          onClick={c.close}>×</button>
      </header>
      {!c.ownerId ? <Message>暂时没有可查看的任务</Message> : c.failed
        ? <Message retry={c.refresh}>暂时无法查看这个项目</Message> : !index
        ? <Message>读取个人助理项目…</Message> : target.location
        ? <ItemDetail controller={c} index={index} target={target} place={place} />
        : <ItemList controller={c} index={index} place={place} />}
    </main>
  );
}
