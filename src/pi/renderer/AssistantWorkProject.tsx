import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Icon } from '../../renderer/Icons';
import { PdfSpread, turnPdf } from './PdfReader';
import { ResultsTable } from './ResultsTable';
import type { AssistantWorkCommand, AssistantWorkExecution, AssistantWorkItem, AssistantWorkParticipation, AssistantWorkPreview } from '../assistant-work-access';
import {
  executionLocation, fileName, readWorkDetail, readWorkFile, readWorkThread, resolveWorkLocation, sameFile, type WorkDestination, type WorkFile, type WorkIndex,
} from './assistant-work-model';
import { useWorkRead, type AssistantWorkController } from './use-assistant-work';

export { useAssistantWork, type AssistantWorkController } from './use-assistant-work';

type ControllerProps = { controller: AssistantWorkController };
type TakeoverHandler = (sessionId: string) => void | Promise<void>;
type ParticipationDraft = {
  text: string; requestId?: string; version?: string;
  answer?: { questionId: string; text: string; version: string };
  pending?: AssistantWorkCommand['action']; error?: string;
  confirm?: { action: 'end' | 'takeover'; version: string };
};
const draftKey = (item: AssistantWorkItem, execution: AssistantWorkExecution) =>
  JSON.stringify([item.id, execution.taskId, execution.sessionId]);
const shortDate = new Intl.DateTimeFormat('zh-CN', {
  month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit',
});
const dateOf = (at: number) => Number.isFinite(new Date(at).valueOf()) ? shortDate.format(at) : '';
const titleOf = (item: AssistantWorkItem, task: AssistantWorkExecution) =>
  item.title === task.title ? item.title : item.title + ' · ' + task.title;

// Kept only for this mounted destination. Never cache messages, file bytes,
// access tokens, or permission to submit a draft across an authorization change.
type ScrollPoint = { top?: number; left?: number };
type PreviewPlace = { file: WorkFile; page?: number; zoom?: string; raw?: boolean; limit: number; table: ScrollPoint; dialog: ScrollPoint };
type ReadingPlace = {
  list: ScrollPoint; picker: ScrollPoint; thread: ScrollPoint; files: ScrollPoint;
  expanded: boolean; preview?: PreviewPlace; drafts: Map<string, ParticipationDraft>;
};
const newPlace = (drafts = new Map<string, ParticipationDraft>()): ReadingPlace => ({
  list: {}, picker: {}, thread: {}, files: {}, expanded: false, preview: undefined, drafts,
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
    if (denied) Object.assign(place, newPlace(place.drafts));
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

function accessLabel(execution: AssistantWorkExecution) {
  return execution.access === 'answer' ? '等你答复' : execution.access === 'participate' ? '可参与' :
    execution.access === 'control' ? '可管理' : '仅查看';
}

type ParticipationProps = FileProps & ControllerProps & {
  place: ReadingPlace; onTakeover?: TakeoverHandler;
};

const holdLabels = {
  pausing: '正在暂停', paused: '已暂停', ending: '正在结束', ended: '已结束',
  verify: '结果待核对，请查看原回执。',
};

function WorkParticipation({ controller, index, item, execution, live, place, onTakeover, inline }:
  ParticipationProps & { live: AssistantWorkParticipation; inline?: boolean }) {
  const [, redraw] = useState(0);
  const key = draftKey(item, execution);
  const draft: ParticipationDraft = place.drafts.get(key) ?? { text: '' };
  const update = () => {
    place.drafts.set(key, draft);
    redraw(revision => revision + 1);
  };
  const question = live.question;
  const previous = draft.answer?.questionId !== question?.id && draft.answer?.text;
  const value = question ? (previous ? '' : draft.answer?.text ?? '') : draft.text;
  const available = !!question || (!inline && live.send);
  const version = question ? draft.answer?.version : draft.version;
  const stale = !!value && !!version && version !== live.version;
  const confirm = draft.confirm?.version === live.version ? draft.confirm.action : undefined;
  const confirmation = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (confirm) confirmation.current?.scrollIntoView({block:'nearest'});
  }, [confirm]);
  const change = (text: string) => {
    if (question) draft.answer = { questionId: question.id, text, version: live.version };
    else {
      draft.text = text;
      draft.version = live.version;
      draft.requestId = undefined;
    }
    draft.error = undefined;
    update();
  };
  const perform = async (command: AssistantWorkCommand) => {
    if (draft.pending) return;
    draft.pending = command.action;
    draft.error = undefined;
    draft.confirm = undefined;
    update();
    try {
      const result = await window.friendPi.assistantWork({
        op: 'participate', ownerId: index.ownerId, itemId: item.id, taskId: execution.taskId,
        sessionId: execution.sessionId, version: live.version, ...command,
      });
      if (result.sessionId !== execution.sessionId) throw Error('会话已变化，请刷新后重试。');
      if (command.action === 'send') {
        draft.text = '';
        draft.requestId = draft.version = undefined;
      }
      if (command.action === 'answer') draft.answer = undefined;
      if (command.action === 'takeover') await onTakeover?.(result.sessionId);
    } catch (error) {
      draft.error = error instanceof Error ? error.message.replace(/^Error invoking remote method '[^']+': Error: /, '') : '操作未完成，请重试。';
    } finally {
      draft.pending = undefined;
      controller.refresh();
      update();
    }
  };
  const hasOthers = item.executions.some(e => e.sessionId !== execution.sessionId);
  const state = !inline && live.state && holdLabels[live.state];
  const showState = state && state !== execution.statusLabel;
  const controls = !inline && (live.pause || live.continue || live.end || (live.takeover && !!onTakeover));
  if (!(available || draft.error || previous || showState || controls)) return null;
  return (
    <section className="pi-assistant-work-participation" aria-label={'参与会话 · ' + execution.title}>
      {showState && <strong role="status">{state}</strong>}
      {previous && <div role="status">
        <p>问题已更新，原答复未再次提交。</p>
        <textarea readOnly aria-label="原答复草稿" rows={2} value={previous} />
      </div>}
      {question && <div className="pi-assistant-work-question">
        <p><strong>{question.title}</strong>
          {question.detail && question.detail !== question.title && <span>{question.detail}</span>}
        </p>
        {!!question.options?.length && <div className="pi-assistant-work-controls">
          {question.options.map((option, i) => <button type="button" className="pi-button"
            key={i} disabled={!!draft.pending} aria-pressed={value === option}
            onClick={() => change(option)}>{option}</button>)}
        </div>}
      </div>}
      {live.waitingApproval && <small>操作待确认，当前步骤结束后答复。</small>}
      {stale && <div role="alert" className="pi-assistant-work-controls">
        <p>会话已更新，请核对草稿。</p>
        <button type="button" className="pi-button" onClick={() => change(value)}>已核对草稿</button>
      </div>}
      {available && <form onSubmit={event => {
        event.preventDefault();
        if (!value.trim() || stale) return;
        if (question) void perform({ action: 'answer', requestId: question.id, text: value });
        else void perform({ action: 'send', requestId: draft.requestId ??= crypto.randomUUID(), text: value });
      }}>
        <textarea aria-label={question ? '答复' : '补充要求或提问'} placeholder={question ? '填写答复' : '补充要求或提问'}
          rows={2} maxLength={question ? 4000 : 16000} value={value} disabled={!!draft.pending}
          onChange={event => change(event.target.value)} />
        <button type="submit" className="pi-button pi-primary" disabled={!!draft.pending || !value.trim() || stale}>
          {question ? '提交答复' : '发送'}
        </button>
      </form>}
      {controls && !confirm && <div className="pi-assistant-work-controls">
        {live.pause && <button type="button" className="pi-button" disabled={!!draft.pending}
          onClick={() => void perform({ action: 'pause' })}>暂停这项</button>}
        {live.continue && <button type="button" className="pi-button" disabled={!!draft.pending}
          onClick={() => void perform({ action: 'continue' })}>继续这项</button>}
        {live.end && <button type="button" className="pi-button" disabled={!!draft.pending}
          onClick={() => { draft.confirm = {action: 'end', version: live.version}; update(); }}>结束这项</button>}
        {live.takeover && onTakeover && <button type="button" className="pi-button" disabled={!!draft.pending}
          onClick={() => { draft.confirm = {action: 'takeover', version: live.version}; update(); }}>我来接管</button>}
      </div>}
      {!inline && confirm && live[confirm] && <div ref={confirmation} className="pi-assistant-work-confirm">
        <strong>{confirm === 'end' ? '结束' : '由你接管'}「{execution.title}」？</strong>
        {live.goal && live.goal !== execution.title && <p>{live.goal}</p>}
        <p>助理停止跟进此项{hasOthers && '，其他分工不变'}。会话、文件和草稿保留。</p>
        <p>已提交的操作不会撤回{confirm === 'takeover' && '，未提交的需重新确认'}。</p>
        <div className="pi-assistant-work-controls">
          <button type="button" className="pi-button" onClick={() => { draft.confirm = undefined; update(); }}>取消</button>
          <button type="button" className="pi-button pi-primary" disabled={!!draft.pending}
            onClick={() => void perform({ action: confirm })}>{confirm === 'end' ? '确认结束这项' : '只接管这一项'}</button>
        </div>
      </div>}
      {draft.error && <p role="alert">{draft.error}</p>}
    </section>
  );
}

function InlineQuestion(props: ParticipationProps) {
  const { index, item, execution } = props;
  const read = useMemo(() => () => readWorkThread(window.friendPi, index, item, execution), [index, item, execution]);
  const result = useWorkRead(read);
  if (result?.error) return <Message retry={props.controller.refresh}>问题已变化，请刷新。</Message>;
  const live = result?.value?.participation;
  return live ? <WorkParticipation {...props} live={live} inline /> : null;
}

function Thread({ controller, index, item, execution, place, onTakeover }: FileProps & ControllerProps & {
  place: ReadingPlace; onTakeover?: TakeoverHandler;
}) {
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
  const { messages, truncated, participation } = result.value;
  return (
    <div className="pi-assistant-work-body">
      <section ref={thread} className="pi-assistant-work-thread" aria-label="执行会话" tabIndex={0}>
        <h1>{execution.title}</h1>
        <div className="pi-assistant-work-line">
          <Status label={execution.statusLabel} /><small>{accessLabel(execution)}</small><time>{dateOf(execution.updated)}</time>
        </div>
        {truncated && <p className="pi-assistant-work-note">仅显示最近记录</p>}
        {messages.map((message) => (
          <article key={message.id}>
            <Icon name={message.role === 'user' ? 'smart' : 'workbench'} />
            <div><b>{message.role === 'user' ? '会话输入' : '执行记录'}</b>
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
        {participation && <WorkParticipation controller={controller} index={index} item={item}
          execution={execution} live={participation} place={place} onTakeover={onTakeover} />}
      </section>
      <TaskFiles index={index} item={item} execution={execution} place={place} />
    </div>
  );
}

function ItemDetail({ controller: c, index, target, place, onTakeover }: ControllerProps & {
  index: WorkIndex; target: WorkDestination; place: ReadingPlace; onTakeover?: TakeoverHandler;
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
      <h1>{item.title} <small>{executions.length} 个会话</small></h1>
      {item.report && <>
        <div className="pi-ho-verdict">
          {item.report.decision && <><b><Icon name="check" size={17}/>你的决定</b>
            <strong>{item.report.decision}</strong></>}
          <details><summary>查看原汇报</summary><p>{item.report.text}</p></details>
        </div>
      </>}
      {executions.map(execution => {
        const review = execution.review;
        const sources = review?.sources.length ? review.sources :
          execution.files.filter(f => f.role === 'source').map(f => fileName(f.path));
        return <Fragment key={execution.sessionId}><button type="button" data-work-execution={execution.sessionId}
          onClick={() => c.open(executionLocation(item, execution))}>
          <Icon name="chat" size={18}/>
          <span>
            <strong>{execution.title}</strong>
            {review?.disposition && <b data-choice={review.disposition}>
              {review.disposition === 'adopted' ? '本次采纳' : '原草案 · 未采用'}
            </b>}
            {review?.summary && <span className="pi-ho-summary">{review.summary}</span>}
            <small>
              <span data-access={execution.access}>{execution.access !== 'answer' && execution.statusLabel + ' · '}{accessLabel(execution)}</span>
              <time>{dateOf(execution.updated)}</time>
              {sources.length > 0 && <><Icon name="file" size={14}/>{sources.join('、')}</>}
            </small>
          </span>
          <span className="pi-ho-thread"><Icon name="forward" size={15}/></span>
        </button>
        {(execution.access === 'answer' || place.drafts.get(draftKey(item, execution))?.answer) &&
          <InlineQuestion index={index} item={item} execution={execution} controller={c} place={place} />}
        </Fragment>;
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
            {current.sessionId !== execution.sessionId && <small>{accessLabel(execution)}</small>}
          </button>
        ))}
      </nav>
      {current && <Thread key={current.sessionId} index={index} item={item} execution={current} controller={c} place={place} onTakeover={onTakeover} />}
    </>
  );
}

type ProjectProps = ControllerProps & { modeSwitch?: ReactNode; onExpand?: () => void; onSearch: () => void; onTakeover?: TakeoverHandler };
export function AssistantWorkProject({ controller: c, modeSwitch, onExpand, onSearch, onTakeover }: ProjectProps) {
  const { target, index } = c;
  // The controller preserves this exact owner/project/item/task/session target
  // across revalidation, replacing it for every explicit navigation.
  const drafts = useMemo(() => new Map<string, ParticipationDraft>(), [target?.ownerId, target?.projectId]);
  const place = useMemo(() => newPlace(drafts), [target, drafts]);
  const selected = index && target && resolveWorkLocation(index, target);
  useClearOnDenial(place, !!c.failed || !!(index && target?.location && !selected));
  if (!target) return null;
  return (
    <main className="pi-content pi-assistant-work" aria-label="个人助理项目">
      <header className="pi-titlebar">
        {modeSwitch}
        {onExpand && <button type="button" className="pi-icon-button" aria-label="展开侧栏"
          onClick={onExpand}><Icon name="sidebar" size={17} /></button>}
        <button type="button" className="pi-assistant-work-crumb"
          aria-label={selected?.execution && selected.item.executions.length > 1 ? '返回执行会话列表' :
            target.location ? '返回个人助理项目' : '返回工作区'}
          onClick={() => selected?.execution && selected.item.executions.length > 1 ?
            c.open(executionLocation(selected.item)) : target.location ? c.open() : c.close()}>
          <Icon name="back" size={16} /><span>个人助理</span>
        </button>
        {selected?.execution && <span className="pi-title">{selected.item.title}</span>}
        <span className="pi-spacer" />
        {!target.location && <span className="pi-assistant-work-read"><Icon name="eye" size={15} />列表仅查看</span>}
        <button className="pi-icon-button" type="button" aria-label="搜索工作区" title="搜索工作区"
          onClick={onSearch}><Icon name="search" size={17} /></button>
        <button className="pi-icon-button" type="button" aria-label="关闭个人助理项目" title="返回工作区"
          onClick={c.close}>×</button>
      </header>
      {!c.ownerId ? <Message>暂时没有可查看的任务</Message> : c.failed
        ? <Message retry={c.refresh}>暂时无法查看这个项目</Message> : !index
        ? <Message>读取个人助理项目…</Message> : target.location
        ? <ItemDetail controller={c} index={index} target={target} place={place} onTakeover={onTakeover} />
        : <ItemList controller={c} index={index} place={place} />}
    </main>
  );
}
