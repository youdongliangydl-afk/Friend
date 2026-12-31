import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { parseConversationLink, referenceUnavailable, type ConversationLine, type ConversationSource } from '../conversation-reference';
import { insertConversation, retainConversationTags, type DraftReference } from './conversation-draft';
import type { conversationEditor } from './conversation-editor';
import type { MentionOption } from './mention-options';
import './conversation-references.css';

type Editor = RefObject<HTMLTextAreaElement | null>;
type Props = {
  id: string;
  draft: string;
  projection: ReturnType<typeof conversationEditor>;
  input: Editor;
  query?: string;
  personal: boolean;
  enabled: boolean;
  edit: (text: string) => void;
  fail: (error: string) => void;
  open?: (id: string) => void;
};

const same = (a: ConversationSource, b?: ConversationSource) => a.id === b?.id && a.version === b.version;

function time(at: number) {
  return new Date(at).toLocaleString('zh-CN', {
    month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false,
  });
}

export function useConversationReferences({ id, draft, projection, input, query, personal, enabled, edit, fail, open }: Props) {
  const { rows, text } = projection;
  const [review, setReview] = useState(false);
  const [sources, setSources] = useState<ConversationSource[]>();
  const active = enabled && (query !== undefined || rows.length > 0);
  const ticket = useRef(0);
  const inserting = useRef(false);
  useLayoutEffect(() => {
    // A temporary Personal reply editor shares the session ID but not its draft.
    if (!personal || enabled) retainConversationTags(id, draft);
    if (!rows.length) setReview(false);
    return () => { ticket.current++; inserting.current = false; };
  }, [id, draft, rows.length, personal, enabled]);

  useEffect(() => {
    if (!active) { setSources(undefined); return; }
    let version = 0;
    const refresh = () => {
      const run = ++version;
      void window.friendPi.conversationSources(id).then(result => {
        if (run === version) setSources(result);
      }).catch(() => { if (run === version) setSources([]); });
    };
    refresh();
    const stop = window.friendPi.changed(refresh);
    const stopPersonal = personal ? window.friendPi.companionChanged(refresh) : undefined;
    return () => { version++; stop(); stopPersonal?.(); };
  }, [id, active, personal]);

  const options = useMemo((): MentionOption[] => {
    if (query === undefined || !sources) return [];
    const needle = query.normalize('NFKC').toLowerCase();
    return sources.filter(s => (s.project + ' ' + s.title).normalize('NFKC').toLowerCase().includes(needle))
      .map(source => ({
        key: 'whole:' + source.id, group: personal ? '历史对话' : 'Work · 完整会话', kind: 'wholeConversation',
        label: source.title, value: source.id, detail: source.project + ' · ' + time(source.updated),
      }));
  }, [sources, query, personal]);

  const pendingSelection = useRef<{field: HTMLTextAreaElement; value: string; position: number} | undefined>(undefined);
  useLayoutEffect(() => {
    const selection = pendingSelection.current;
    if (!selection) return;
    pendingSelection.current = undefined;
    const { field, value, position } = selection;
    if (!field.isConnected || field !== input.current || value !== draft || field.value !== text) return;
    field.focus();
    field.setSelectionRange(position, position);
  }, [input, draft, projection, text]);

  function replace(value: string, position: number) {
    const field = input.current;
    if (field) pendingSelection.current = { field, value, position };
    edit(value);
    setReview(false);
    fail('');
  }

  function insert(sourceId: string, start: number, end: number, origin: 'link' | 'mention') {
    const field = input.current;
    if (!enabled || !field) { fail(referenceUnavailable); return; }
    const request = ++ticket.current;
    inserting.current = true;
    const previous = origin === 'mention' ? sources?.find(s => s.id === sourceId) : undefined;
    void window.friendPi.conversationSources(id).then(items => {
      if (request !== ticket.current || !field.isConnected || field.value !== text) return;
      const source = items.find(s => s.id === sourceId);
      if (!source || (origin === 'mention' && !same(source, previous))) {
        fail(referenceUnavailable + (personal ? ' 可在设置中核对资料来源和外部模型授权。' : ''));
        return;
      }
      const before = projection.slice(0, start);
      const after = projection.slice(end, text.length);
      const { value, position, title } = insertConversation(id, before + after,
        before.length, before.length, { source, origin }, personal);
      replace(value, personal ? start + title.length : position);
    }).catch(error => {
      if (request === ticket.current) fail(error instanceof Error ? error.message : referenceUnavailable);
    }).finally(() => { if (request === ticket.current) inserting.current = false; });
  }

  function paste(text: string) {
    if (!/^friend:\/\/conversation\//i.test(text.trim())) return false;
    const sourceId = parseConversationLink(text);
    if (!sourceId) { fail('会话链接格式无效，请重新复制。'); return true; }
    const field = input.current;
    if (field) insert(sourceId, field.selectionStart, field.selectionEnd, 'link');
    return true;
  }

  function remove(row: DraftReference) {
    const tail = projection.slice(row.end, text.length);
    replace(projection.slice(0, row.start) + (personal ? tail : tail.replace(/^ /, '')), row.start);
  }
  function erase(key: string) {
    const field = input.current;
    if (!field || !['Backspace','Delete'].includes(key) || field.selectionStart !== field.selectionEnd) return false;
    const pos = field.selectionStart - (key === 'Backspace' ? 1 : 0);
    const row = rows.find(item => item.start <= pos && item.end > pos);
    if (!row) return false;
    remove(row);
    return true;
  }

  const valid = (row: DraftReference) => sources?.some(source => same(source, row.selected?.source));
  const invalid = rows.some(row => !row.selected || valid(row) === false);
  return {
    options, loading: active && !sources, paste, insert, erase, count: rows.length,
    readyToSend: () => {
      if (inserting.current || (rows.length && (!enabled || !sources))) { fail('正在核对会话权限，请稍后发送。'); return false; }
      if (invalid) { fail(referenceUnavailable); return false; }
      return true;
    },
    description: personal && rows.length ? (invalid ? referenceUnavailable :
      '引用对话 ' + rows.map(row => text.slice(row.start, row.end)).join('、')) : undefined,
    inline: !!rows.length && <InlineReferences input={input} draft={text} rows={rows}
      inspect={personal ? undefined : () => setReview(true)} valid={valid}/>,
    summary: !personal && !!rows.length && <div className="pi-conversation-scope">
      <span role="status">{invalid ? '会话引用已失效，请移除后重新选择' : rows.length + ' 个完整会话 · 按原权限读取'}</span>
      <button type="button" onClick={() => setReview(true)}>检查范围</button>
      {review && <ConversationReferenceReview {...{id, rows, remove, open, valid, personal}} back={() => setReview(false)}/>}
    </div>,
  };
}

// Preserve the native textarea and its selection, IME and dictation behaviour.
// Personal leaves every pointer/selection event to the native editor.
function InlineReferences({ input, draft, rows, inspect, valid }: {
  input: Editor; draft: string; rows: DraftReference[]; inspect?: () => void;
  valid: (row: DraftReference) => boolean | undefined;
}) {
  const mirror = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const field = input.current, layer = mirror.current;
    if (!field || !layer) return;
    const scroll = () => { layer.scrollTop = field.scrollTop; };
    const measure = () => {
      const style = getComputedStyle(field);
      Object.assign(layer.style, {
        font: style.font, lineHeight: style.lineHeight, letterSpacing: style.letterSpacing,
        whiteSpace: style.whiteSpace, overflowWrap: style.overflowWrap, wordBreak: style.wordBreak,
        padding: style.padding, tabSize: style.tabSize,
        top: field.offsetTop + field.clientTop + 'px', left: field.offsetLeft + field.clientLeft + 'px',
        width: field.clientWidth + 'px', height: field.clientHeight + 'px',
      });
      scroll();
    };
    const observer = new ResizeObserver(measure);
    observer.observe(field);
    field.addEventListener('scroll', scroll);
    measure();
    return () => { observer.disconnect(); field.removeEventListener('scroll', scroll); };
  }, [input, draft]);
  return <div ref={mirror} className="pi-conversation-mirror">
    {rows.map((row, i) => <Fragment key={row.start}>
      <span aria-hidden="true">{draft.slice(rows[i - 1]?.end ?? 0, row.start)}</span>
      {!inspect ? <span aria-hidden="true" className="pi-conversation-title"
        data-invalid={!row.selected || valid(row) === false || undefined}>{draft.slice(row.start, row.end)}</span> :
      <span role="button" tabIndex={0} title="核对引用范围" aria-label={'检查完整会话 ' + row.tag}
        className="pi-conversation-tag" onClick={inspect} onKeyDown={event => {
          if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); inspect(); }
        }}>{row.tag}</span>}
    </Fragment>)}
    <span aria-hidden="true">{draft.slice(rows.at(-1)?.end)}{'\u200b'}</span>
  </div>;
}

type ReviewProps = {
  id: string; rows: DraftReference[]; personal: boolean; valid: (row: DraftReference) => boolean | undefined;
  back: () => void; open?: (id: string) => void; remove: (row: DraftReference) => void;
};

export function ConversationReferenceReview(props: ReviewProps) {
  return props.personal ? null : <WorkReferenceReview {...props}/>;
}

function WorkReferenceReview({ id, rows, valid, back, open, remove }: ReviewProps) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [preview, setPreview] = useState<{ owner: string; source: ConversationSource; lines: ConversationLine[] }>();
  const [issue, setIssue] = useState('');
  const attempt = useRef(0);
  useLayoutEffect(() => {
    const node = dialog.current!;
    node.showModal();
    return () => { attempt.current++; node.close(); };
  }, []);
  useLayoutEffect(() => {
    if (preview && (preview.owner !== id || !rows.some(row => valid(row) && same(preview.source, row.selected?.source))))
      setPreview(undefined);
  }, [id, rows, valid, preview]);
  async function inspect(source: ConversationSource, navigate: boolean) {
    const run = ++attempt.current;
    setIssue('');
    setPreview(undefined);
    try {
      const { id: sid, version } = source;
      if (navigate) {
        const live = await window.friendPi.conversationSources(id);
        if (!live.some(row => same(row, source))) throw Error();
        if (run === attempt.current) { back(); open?.(sid); }
      } else {
        const lines = await window.friendPi.conversationPreview(id, {id: sid, version});
        if (run === attempt.current) setPreview({owner: id, source, lines});
      }
    } catch {
      if (run === attempt.current) setIssue(referenceUnavailable);
    }
  }
  return <dialog className="pi-reference-review" ref={dialog} aria-label="本次引用"
    onCancel={event => { event.preventDefault(); back(); }}>
    <h2>本次引用</h2>
    <p>仅本轮使用有权访问的用户与助理对话正文。对常见凭据脱敏，不含附件内容、工具回执及原项目历史。</p>
    {rows.map(row => {
      const source = row.selected?.source, available = valid(row);
      const shown = available && preview?.owner === id && same(preview.source, source);
      return <section key={row.start}>
        <header><strong>{available && source ? source.project + ' / ' + source.title : row.tag}</strong>
          <span>完整会话</span></header>
        <div><small>{available && source
          ? (row.selected?.origin === 'link' ? '由会话链接引入' : '由 @ 选择') + ' · ' + time(source.updated)
          : available === undefined ? '正在核对…' : '会话已变化或无法访问'}</small>
          {available && source && <>
            <button type="button" onClick={() => shown ? setPreview(undefined) : void inspect(source, false)}>
              {shown ? '收起' : '核对原文'}</button>
            {open && <button type="button" onClick={() => void inspect(source, true)}>打开原会话</button>}
          </>}
          <button type="button" onClick={() => remove(row)}>移除</button>
        </div>
        {shown && <article>{preview.lines.map((line, i) => <p key={i}>
          <b>{line.role === 'assistant' ? 'Friend' : '你'}</b>{line.text}</p>)}</article>}
      </section>;
    })}
    {issue && <p role="alert">{issue}</p>}
    <footer><button type="button" className="pi-button" onClick={back}>返回草稿</button></footer>
  </dialog>;
}
