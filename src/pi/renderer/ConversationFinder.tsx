import { fileViewport, revealFilteredStep, scrollToRange } from './reveal-search';
import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import type { Message, View } from '../shared';
import { Icon } from '../../renderer/Icons';
import { ProjectMatches, useProjectMatches, type FileSpot } from './ProjectMatches';
import {
  conversationContexts,
  includesContext,
  listsMessages,
  matchSnippet,
  type ChatFilter,
  type MatchContext,
} from './finder-context';
import { loadTurnMarks, supportsTurnPreviews, TURN_MARKS } from './turn-preview';
import './conversation-finder.css';

const allHighlight = 'pi-finder-matches';
const activeHighlight = 'pi-finder-current';

type TextRun = { text: string; nodes: Text[] };
type SearchSection = {
  key: string;
  run: TextRun;
  owner: HTMLElement;
  disclosure?: HTMLDetailsElement;
};
type Match = {
  key: string;
  messageId: string;
  owner: HTMLElement;
  disclosure?: HTMLDetailsElement;
  range?: Range;
  context?: MatchContext;
  snippet: ReturnType<typeof matchSnippet>;
  bookmark?: boolean;
};
type ChatResult = Pick<Match, 'key' | 'context' | 'snippet'>;
const chatFilters: Record<ChatFilter, string> = {
  all: '全部内容',
  user: '用户提问',
  assistant: '助手回复',
  tool: '工具回执',
  toolError: '出错工具',
  marked: '已标记轮次',
};
const roles = { user: '提问', assistant: '回复', tool: '工具' };

// Search the displayed text, treating inline markup as one continuous text run.
// Block boundaries and controls are deliberately separate from the message body.
const structural = 'p,div,h1,h2,h3,h4,h5,h6,li,ul,ol,blockquote,pre,figure,table,thead,tbody,tr,td,th,br';
// Change-panel chrome (card headings/counts, folded raw snapshots, file tree) is not diff row body text.
const diffChrome =
  '.pwd-card-top,.pwd-card-meta,.pwd-card-body > details,.pwd-turn-heading,.pwd-gap,.pwd-unavailable,.pwd-empty,.pwd-tree,' +
  '.pwd-gutter,.pwd-split-head,.pwd-eol';
const excluded =
  'svg,dialog,summary,figcaption,script,style,input,textarea,select,[aria-hidden="true"],[hidden],.markdown-mermaid,' +
  diffChrome;
function textRuns(root: Element): TextRun[] {
  const runs: TextRun[] = [];
  let nodes: Text[] = [];
  function finish() {
    if (nodes.length) runs.push({ text: nodes.map((node) => node.data).join(''), nodes });
    nodes = [];
  }
  function visit(node: Node) {
    if (node instanceof Text) {
      if (node.length) nodes.push(node);
      return;
    }
    if (!(node instanceof Element)) return;
    if (node.matches(excluded)) return;
    if (node.matches('button') && !node.matches('.pia-inline-task')) {
      finish();
      return;
    }
    const separate = node.matches(structural);
    if (separate) finish();
    for (const child of node.childNodes) visit(child);
    if (separate) finish();
  }
  for (const child of root.childNodes) visit(child);
  finish();
  return runs;
}

function literalMatcher(query: string): RegExp {
  return new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'giu');
}

function sectionsForMessage(owner: HTMLElement): SearchSection[] {
  const elements = owner.querySelectorAll<HTMLElement>(
    ':scope > .pi-message-body > :is(.pi-user-text,.markdown,.pi-model-error), ' +
      ':scope > .pi-message-body > .pi-sent-chip > span, ' +
      ':scope > .pi-message-body > .pi-file-card strong, ' +
      ':scope > .pi-message-body > .pi-source-list .pi-source > span, ' +
      ':scope > .pi-message-body > .pi-tool-steps > li',
  );
  return Array.from(elements).flatMap((element, index) =>
    textRuns(element).map((run, part) => ({ owner, run, key: `body:${index}:${part}` })),
  );
}

// ToolMessage mounts its result on disclosure. Read only its explicit result fields
// while closed, then resolve them to the real text nodes when navigating to a match.
const toolResultKeys = ['summary', 'command', 'content', 'stdout', 'stderr', 'error'] as const;
function toolSections(message: Message, owner: HTMLElement, preview = false): SearchSection[] {
  const sections: SearchSection[] = [];
  const disclosure = owner.querySelector<HTMLDetailsElement>(':scope > details') ?? undefined;
  function add(key: string, selector: string, projected?: string) {
    const element = owner.querySelector<HTMLElement>(selector);
    const run = element ? textRuns(element)[0] : undefined;
    if (run || projected) {
      sections.push({ key, owner, run: run ?? { text: projected!, nodes: [] }, disclosure });
    }
  }
  add('label', '.pi-tool-label');
  add('target', '.pi-tool-target');
  if (preview) return sections;
  if (message.text) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(message.text);
    } catch {
      // Plain tool output.
    }
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const fields = parsed as Record<string, unknown>;
      const shown = toolResultKeys.filter((key) => typeof fields[key] === 'string' && fields[key]);
      shown.forEach((key, index) =>
        add(key, `.pi-tool-result > div:nth-child(${index + 1}) > pre`, String(fields[key]).slice(0, 3000)),
      );
    } else {
      add('output', ':scope > details > .pi-tool-output', message.text);
    }
  }
  if (message.before !== undefined) add('before', '.pi-code-diff > div:first-child > pre', message.before);
  if (message.after !== undefined) {
    add('after', '.pi-code-diff > div:last-child > pre', message.after);
  }
  return sections;
}

function collectMatches(
  scroll: HTMLElement,
  messages: Message[],
  query: string,
  file = false,
  filter: ChatFilter = 'all',
  marks: ReadonlySet<string> = new Set(),
): Match[] {
  const result: Match[] = [];
  if (!query && !listsMessages(filter)) return result;
  const matcher = literalMatcher(query);
  const contexts = file ? undefined : conversationContexts(messages);
  const messageMap = new Map(messages.map((message) => [message.id, message]));
  const cards = file
    ? [scroll]
    : scroll.querySelectorAll<HTMLElement>('[data-message-id],.pi-message.is-streaming');
  cards.forEach((owner) => {
    const messageId = owner.dataset.messageId ?? 'streaming';
    const message = messageMap.get(messageId);
    const context = contexts?.get(messageId);
    if (!file && !includesContext(filter, context, marks)) return;
    const sections: SearchSection[] = file
      ? textRuns(scroll).map((run, i) => ({ key: 'file:' + i, run, owner }))
      : message?.role === 'tool'
        ? toolSections(message, owner, !query)
        : sectionsForMessage(owner);
    if (!query) {
      const bookmark = filter === 'marked' ? context?.turn?.id === messageId : context?.role === 'tool';
      if (bookmark) {
        // A receipt is one navigation target here; avoid copying large outputs just for a preview.
        let preview = '';
        for (const { run } of sections) {
          preview += (preview ? ' ' : '') + run.text.slice(0, Math.max(0, 51 - preview.length));
          if (preview.length >= 51) break;
        }
        result.push({
          key: messageId,
          messageId,
          owner,
          context,
          bookmark: true,
          snippet: matchSnippet(preview, 0, 0),
        });
      }
      return;
    }
    for (const { key, run, disclosure } of sections) {
      // Match offsets increase monotonically. Advance through the text nodes once
      // even when the run contains a large syntax-highlighted code block.
      let nodeIndex = 0;
      let offset = 0;
      function advance(to: number) {
        while (nodeIndex < run.nodes.length - 1 && offset + run.nodes[nodeIndex].length < to) {
          offset += run.nodes[nodeIndex].length;
          nodeIndex++;
        }
      }
      for (const found of run.text.matchAll(matcher)) {
        if (file && result.length >= 10000) return;
        const start = found.index;
        const end = start + found[0].length;
        let range: Range | undefined;
        if (run.nodes.length) {
          advance(start + 1);
          range = document.createRange();
          range.setStart(run.nodes[nodeIndex], start - offset);
          advance(end);
          range.setEnd(run.nodes[nodeIndex], end - offset);
        }
        result.push({
          key: `${messageId}:${key}:${start}`,
          messageId,
          owner,
          disclosure,
          range,
          context,
          snippet: matchSnippet(run.text, start, found[0].length),
        });
      }
    }
  });
  return result;
}

function openAncestors(match: Match): boolean {
  let opened = false;
  let element: HTMLElement | null =
    match.range?.startContainer.parentElement ?? match.disclosure ?? match.owner;
  if (!match.range && match.disclosure && !match.disclosure.open) {
    match.disclosure.open = true;
    opened = true;
  }
  while (element) {
    const details: HTMLDetailsElement | null = element.closest('details');
    if (!details) break;
    // Text in a native summary is visible without expanding that disclosure.
    const summary = details.querySelector(':scope > summary');
    if (!details.open && !summary?.contains(element)) {
      details.open = true;
      opened = true;
    }
    element = details.parentElement;
  }
  return opened;
}

function paint(matches: Match[], current?: Match) {
  if (!CSS.highlights || typeof Highlight === 'undefined') return;
  if (!matches.length) {
    CSS.highlights.delete(allHighlight);
    CSS.highlights.delete(activeHighlight);
    return;
  }
  const all = new Highlight();
  const active = new Highlight();
  active.priority = 1;
  for (const match of matches) {
    if (!match.range) continue;
    if (match === current) active.add(match.range);
    else all.add(match.range);
  }
  CSS.highlights.set(allHighlight, all);
  CSS.highlights.set(activeHighlight, active);
}

type Scope = 'chat' | 'file' | 'project';

function visibleFile(layout: HTMLElement) {
  return [...layout.querySelectorAll<HTMLElement>('.pi-right-panel [data-read-file]')].find(
    (el) => el.getClientRects().length > 0,
  );
}
function cursor(initialQuery?: string, initialMessageId?: string) {
  return {
    owner: '',
    query: '',
    filter: 'all' as ChatFilter,
    matches: [] as Match[],
    index: 0,
    locate: false,
    initialQuery: initialQuery?.trim(),
    initialMessageId,
  };
}

export function ConversationFinder({
  view,
  onClose,
  initialQuery,
  initialMessageId,
  startInFile,
  onRevealChat,
  onProjectMatch,
}: {
  view: View;
  onClose: () => void;
  initialQuery?: string;
  initialMessageId?: string;
  startInFile?: boolean;
  onRevealChat: () => void;
  onProjectMatch: (match?: FileSpot) => void;
}) {
  const [draft, setDraft] = useState(initialQuery ?? '');
  const [query, setQuery] = useState(initialQuery ?? '');
  const [scope, setScope] = useState<Scope>(startInFile ? 'file' : 'chat');
  const [filter, setFilter] = useState<ChatFilter>('all');
  const [chatExpanded, setChatExpanded] = useState(false);
  const [chatResults, setChatResults] = useState<ChatResult[]>([]);
  const chatList = useRef<HTMLDivElement>(null);
  const canMark = supportsTurnPreviews(view.session);
  const [hasFile, setHasFile] = useState(!!startInFile);
  const [diffFile, setDiffFile] = useState(false);
  const [count, setCount] = useState({ current: 0, total: 0 });
  const bar = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const composing = useRef(false);
  const frame = useRef(0);
  const props = useRef({ view, query, scope, filter, onClose, onRevealChat });
  const states = useRef({ chat: cursor(initialQuery, initialMessageId), file: cursor() });
  const canSearchProject = view.session.kind !== 'assistant' && !view.session.archived;
  const inProject = scope === 'project';
  const project = useProjectMatches(view.session.id, query.trim(), inProject, onProjectMatch);
  const focus = () => input.current?.focus({ preventScroll: true });

  const refresh = useCallback(() => {
    const layout = bar.current?.closest<HTMLElement>('.pi-main-layout');
    if (!layout) return;
    const latest = props.current;
    const page = visibleFile(layout);
    setHasFile(!!page);
    // The change panel exposes its visible diff list as a file-like scroll container.
    setDiffFile(!!page?.hasAttribute('data-review-diff'));
    if (latest.scope === 'project') {
      paint([]);
      return;
    }
    if (latest.scope === 'file' && !page) {
      // A disk preview can disappear briefly while its contents are refreshing.
      if (layout.querySelector('.pi-right-panel:not([hidden]) [aria-busy="true"]')) return;
      setScope('chat');
      latest.onRevealChat();
      return;
    }
    const file = latest.scope === 'file' ? page : undefined;
    const scroll =
      file ??
      layout.querySelector<HTMLElement>(
        '.pi-chat-area:not(.pi-side-chat) > .pi-scroll-shell > .pi-chat-scroll',
      );
    if (!scroll) {
      paint([]);
      return;
    }
    const previous = states.current[latest.scope];
    const needle = latest.query.trim();
    const owner = file?.dataset.readFile ?? latest.view.session.id;
    const chatFilter = file ? 'all' : latest.filter;
    const changed = previous.query !== needle || previous.owner !== owner || previous.filter !== chatFilter;
    const old = previous.matches[previous.index];
    const rail = scroll.parentElement?.querySelector('.pi-turn-rail');
    const marks =
      chatFilter !== 'marked'
        ? new Set<string>()
        : rail
          ? new Set(
              [...rail.querySelectorAll<HTMLElement>('[data-marked="true"]')].map((el) => el.dataset.turnId!),
            )
          : loadTurnMarks(localStorage, latest.view.session.id);
    const matches = collectMatches(scroll, latest.view.messages, needle, !!file, chatFilter, marks);
    let index = changed ? 0 : Math.min(previous.index, Math.max(0, matches.length - 1));
    if (!changed && old) {
      const preserved = matches.findIndex((match) => match.key === old.key);
      if (preserved !== -1) index = preserved;
    }
    if (needle !== previous.initialQuery) previous.initialMessageId = undefined;
    if (previous.initialMessageId) {
      const selected = matches.findIndex((match) => match.messageId === previous.initialMessageId);
      if (selected >= 0) {
        index = selected;
        previous.locate = true;
        previous.initialMessageId = undefined;
      }
    }
    const current = matches[index];
    previous.locate ||= changed || (!old && !!current);
    Object.assign(previous, { owner, query: needle, filter: chatFilter, matches, index });
    paint(matches, current);
    setCount((before) => {
      const next = { current: current ? index + 1 : 0, total: matches.length };
      return before.current === next.current && before.total === next.total ? before : next;
    });
    if (!current) previous.locate = false;
    if (!file) {
      const results = matches.map(({ key, context, snippet }) => ({ key, context, snippet }));
      setChatResults((old) => (JSON.stringify(old) === JSON.stringify(results) ? old : results));
    }
    if (current?.bookmark && previous.locate) {
      current.owner.scrollIntoView({ block: 'center', inline: 'nearest' });
      scroll.dispatchEvent(new Event('pi-quote-located'));
      previous.locate = false;
    } else if (current && previous.locate) {
      const opened = openAncestors(current);
      const target = current.range?.startContainer.parentElement ?? current.disclosure ?? current.owner;
      // The hidden attribute change reschedules this refresh after the trace expands.
      if (revealFilteredStep(target)) return;
      // The visible diff list is itself the scroll container, so it needs no inner viewport lookup.
      const viewport = file && !file.hasAttribute('data-review-diff') ? fileViewport(file) : scroll;
      if (current.range && scrollToRange(viewport, current.range)) {
        // Capture the same reading anchor as a quote jump, before closing the bar resizes the transcript.
        if (!file) scroll.dispatchEvent(new Event('pi-quote-located'));
        previous.locate = false;
      } else if (!opened && !current.disclosure) previous.locate = false;
    }
  }, []);

  const schedule = useCallback(() => {
    if (frame.current) return;
    frame.current = requestAnimationFrame(() => {
      frame.current = 0;
      refresh();
    });
  }, [refresh]);
  function changeScope(next: Scope) {
    if (next === 'chat') onRevealChat();
    if (next !== 'project') states.current[next].locate = true;
    setScope(next);
    focus();
  }
  function navigate(delta: number) {
    if (scope === 'project') {
      project.step(delta);
      focus();
      return;
    }
    if (scope === 'chat') onRevealChat();
    const current = states.current[scope];
    if (!current.matches.length) return;
    current.initialMessageId = undefined;
    current.index = (current.index + delta + current.matches.length) % current.matches.length;
    current.locate = true;
    schedule();
  }
  function chooseChat(key: string) {
    onRevealChat();
    const current = states.current.chat;
    const index = current.matches.findIndex((match) => match.key === key);
    if (index < 0) return;
    current.initialMessageId = undefined;
    current.index = index;
    current.locate = true;
    setChatExpanded(false);
    schedule();
    focus();
  }
  useLayoutEffect(() => {
    focus();
    input.current?.select();
    const layout = bar.current?.closest<HTMLElement>('.pi-main-layout');
    const onPanel = () => layout?.querySelector('.pi-right-panel');
    let observed = onPanel();
    const rightObserver = new MutationObserver(schedule);
    const bindPanel = () => {
      rightObserver.disconnect();
      observed = onPanel();
      if (observed)
        rightObserver.observe(observed, {
          subtree: true,
          childList: true,
          characterData: true,
          attributes: true,
          attributeFilter: ['open', 'hidden', 'data-read-file'],
        });
    };
    const markObserver = new MutationObserver(schedule);
    const storageChanged = (event: StorageEvent) => {
      if (event.key === TURN_MARKS || event.key === null) schedule();
    };
    const observer = new MutationObserver(() => {
      if (observed !== onPanel()) bindPanel();
      schedule();
    });
    if (layout) {
      const transcript = layout.querySelector('.pi-chat-area:not(.pi-side-chat) .pi-chat-scroll');
      if (transcript)
        observer.observe(transcript, {
          subtree: true,
          childList: true,
          characterData: true,
          attributes: true,
          attributeFilter: ['open', 'hidden'],
        });
      if (transcript?.parentElement)
        markObserver.observe(transcript.parentElement, {
          subtree: true,
          attributes: true,
          attributeFilter: ['data-marked'],
        });
      // Track right-pane changes. Menus, the finder itself and terminal output never feed a re-scan.
      observer.observe(layout, { childList: true });
      bindPanel();
    }
    function escape(event: KeyboardEvent) {
      if (
        event.key !== 'Escape' ||
        event.defaultPrevented ||
        event.isComposing ||
        event.keyCode === 229 ||
        composing.current
      )
        return;
      if (document.querySelector('dialog[open],[aria-modal="true"]') || !bar.current?.getClientRects().length)
        return;
      if (event.target instanceof Element && event.target.closest('.xterm,.pi-shortcut-recording')) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      props.current.onClose();
    }
    document.addEventListener('keydown', escape, true);
    window.addEventListener('resize', schedule);
    window.addEventListener('storage', storageChanged);
    refresh();
    return () => {
      observer.disconnect();
      rightObserver.disconnect();
      markObserver.disconnect();
      window.removeEventListener('storage', storageChanged);
      document.removeEventListener('keydown', escape, true);
      window.removeEventListener('resize', schedule);
      cancelAnimationFrame(frame.current);
      frame.current = 0;
      paint([]);
    };
  }, [schedule, refresh]);
  useLayoutEffect(() => {
    const old = props.current;
    props.current = { view, query, scope, filter, onClose, onRevealChat };
    if (old.scope !== scope || old.query !== query || old.filter !== filter) refresh();
    else if (old.view !== view && scope === 'chat') schedule();
  }, [view, query, scope, filter, onClose, onRevealChat, refresh, schedule]);
  useLayoutEffect(() => {
    const list = chatList.current;
    const current = list?.querySelector<HTMLElement>('[aria-current="true"]');
    if (!current || !list) return;
    const box = list.getBoundingClientRect();
    const rect = current.getBoundingClientRect();
    if (rect.top < box.top || rect.bottom > box.bottom) list.scrollTop += rect.top - box.top;
  }, [chatExpanded, count.current]);

  const active = inProject ? { current: project.index + 1, total: project.count } : count;
  const term = query.trim();
  const chat = scope === 'chat';
  const hasResults = !!term || (chat && listsMessages(filter));
  const modes = {
    chat: '在当前会话中搜索',
    file: diffFile ? '在审查差异中搜索' : '在文件中搜索',
    project: '在项目文件中搜索',
  };
  const id =
    scope === 'chat'
      ? '搜索当前会话'
      : scope === 'file'
        ? diffFile
          ? '搜索审查差异'
          : '搜索当前文件'
        : '搜索项目内容';
  const tabs: Scope[] = ['chat'];
  if (hasFile) tabs.push('file');
  if (canSearchProject) tabs.push('project');
  return (
    <div
      className="pi-conversation-finder-bar"
      ref={bar}
      role="search"
      aria-label="会话内查找"
      data-scope={scope}
    >
      <div className="pi-finder-controls">
        <div className="pi-finder-top">
          {tabs.length > 1 && (
            <div className="pi-finder-modes" role="group" aria-label="搜索范围">
              {tabs.map((mode) => (
                <button
                  type="button"
                  key={mode}
                  title={modes[mode]}
                  aria-label={modes[mode]}
                  aria-pressed={scope === mode}
                  onClick={() => changeScope(mode)}
                >
                  <Icon
                    name={
                      mode === 'chat' ? 'chat' : mode === 'file' ? (diffFile ? 'changes' : 'file') : 'folder'
                    }
                    size={17}
                  />
                </button>
              ))}
            </div>
          )}
          <Icon name="search" size={15} />
          <input
            ref={input}
            aria-label={id}
            placeholder={chat ? '在当前会话中查找' : modes[scope]}
            value={draft}
            spellCheck={false}
            autoComplete="off"
            aria-activedescendant={
              inProject && project.expanded && project.cursor >= 0 ? 'pi-match-' + project.cursor : undefined
            }
            onChange={(event) => {
              setDraft(event.target.value);
              if (!composing.current) setQuery(event.target.value);
            }}
            onCompositionStart={() => {
              composing.current = true;
            }}
            onCompositionEnd={(event) => {
              composing.current = false;
              setQuery(event.currentTarget.value);
            }}
            onKeyDown={(event) => {
              if (composing.current || event.nativeEvent.isComposing || event.keyCode === 229) return;
              const arrows = inProject && ['ArrowUp', 'ArrowDown'].includes(event.key);
              if (event.key !== 'Enter' && !arrows) return;
              event.preventDefault();
              event.stopPropagation();
              if (arrows) project.step(event.key === 'ArrowUp' ? -1 : 1, true);
              else if (inProject) project.submit(event.shiftKey);
              else navigate(event.shiftKey ? -1 : 1);
            }}
          />
          {draft && (
            <button
              type="button"
              className="pi-finder-clear"
              title="清空查找"
              aria-label="清空查找"
              onClick={() => {
                setDraft('');
                setQuery('');
                focus();
              }}
            >
              ×
            </button>
          )}
        </div>
        <div className="pi-finder-navigation" hidden={!chat && !term}>
          {chat && (
            <select
              aria-label="会话内容筛选"
              value={filter}
              onChange={(event) => {
                setFilter(event.target.value as ChatFilter);
                focus();
              }}
            >
              {(Object.keys(chatFilters) as ChatFilter[])
                .filter((value) => canMark || value !== 'marked')
                .map((value) => (
                  <option key={value} value={value}>
                    {chatFilters[value]}
                  </option>
                ))}
            </select>
          )}
          <small aria-live="polite" aria-atomic="true" className="pi-finder-count">
            {hasResults
              ? inProject && project.busy
                ? '搜索中…'
                : (inProject && active.current === 0 ? '' : active.current + ' / ') +
                  active.total +
                  ((inProject ? project.truncated : scope === 'file' && active.total === 10000) ? '+' : '')
              : ''}
          </small>
          {hasResults &&
            [-1, 1].map((d) => (
              <button
                key={d}
                type="button"
                title={d < 0 ? '上一个结果（Shift+Enter）' : '下一个结果（Enter）'}
                aria-label={d < 0 ? '上一个结果' : '下一个结果'}
                onMouseDown={(e) => e.preventDefault()}
                disabled={!active.total}
                onClick={() => navigate(d)}
              >
                <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
                  <path
                    d={d < 0 ? 'M10 3 5 8l5 5' : 'M6 3l5 5-5 5'}
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.5"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  />
                </svg>
              </button>
            ))}
          {chat && hasResults && (
            <button
              className="pi-finder-disclose"
              type="button"
              aria-label="会话匹配列表"
              aria-expanded={chatExpanded}
              aria-controls={chatExpanded ? 'pi-chat-match-list' : undefined}
              onClick={() => {
                setChatExpanded(!chatExpanded);
                focus();
              }}
            >
              {chatExpanded ? '收起' : '列表'}
            </button>
          )}
          {inProject && (
            <>
              <button
                className="pi-finder-reload"
                type="button"
                aria-label="刷新项目搜索"
                title="重新读取项目文件"
                onClick={() => {
                  project.reload();
                  focus();
                }}
              >
                ↻
              </button>
              {!!project.count && (
                <button
                  className="pi-finder-disclose"
                  type="button"
                  aria-expanded={project.expanded}
                  onClick={() => {
                    project.setExpanded(!project.expanded);
                    focus();
                  }}
                >
                  {project.expanded ? '收起列表' : '查看列表'}
                </button>
              )}
            </>
          )}
        </div>
        <button
          type="button"
          className="pi-finder-close"
          title="关闭查找（Esc）"
          aria-label="关闭查找"
          onMouseDown={(e) => e.preventDefault()}
          onClick={onClose}
        >
          <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
            <path
              d="m4 4 8 8M4 12l8-8"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.5"
              strokeLinecap="round"
            />
          </svg>
        </button>
      </div>
      {chat && hasResults && chatExpanded && (
        <div className="pi-chat-finder-results">
          <div
            className="pi-chat-match-list"
            id="pi-chat-match-list"
            role="group"
            aria-label="会话匹配结果"
            ref={chatList}
          >
            {chatResults.length ? (
              chatResults.map(({ key, context, snippet }, index) => (
                <button
                  key={key}
                  type="button"
                  aria-current={count.current === index + 1}
                  onClick={() => chooseChat(key)}
                >
                  <span className="pi-chat-match-meta">
                    {context?.turn ? `第 ${context.turn.number} 轮` : '独立消息'}
                    {context && ' · ' + (context.failed ? '出错工具' : roles[context.role])}
                  </span>
                  <span className="pi-chat-match-snippet">
                    {snippet.before}
                    <mark>{snippet.match}</mark>
                    {snippet.after}
                  </span>
                </button>
              ))
            ) : (
              <p role="status">没有匹配的内容</p>
            )}
          </div>
        </div>
      )}
      {inProject && term && <ProjectMatches model={project} focus={focus} />}
    </div>
  );
}
