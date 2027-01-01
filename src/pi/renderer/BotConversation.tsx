import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { Icon } from '../../renderer/Icons';
import type { Bot, BotAct, BotGroup } from '../bots-contract';
import type { ResolvedVisualReference } from '../answer-visual-contract';
import { quoteMessage, replaceTextQuote, resolveQuote, withVisualQuote } from '../message-quote';
import { desktopPrefs } from '../preferences';
import type { Message, MessageQuote, Settings } from '../shared';
import { Composer } from './Composer';
import { Conversation, type Act } from './Conversation';
import { createRoomDraft, roomCanSend, roomControl, roomFile, roomMembers, roomMessage, roomView } from './bots-native-chat';

type Props = {
  group: BotGroup;
  bots: Bot[];
  settings: Settings;
  act: BotAct;
  fileId?: string;
  onFile: (id: string) => void;
  onClearFile: () => void;
  onSettings: () => void;
};

const drafts = new Map<string, ReturnType<typeof createRoomDraft>>();
const noAttachments: string[] = [];
const noOpen = () => {};

export function BotConversation(props: Props) {
  return <RoomChat key={props.group.id} {...props} />;
}

function RoomChat({ group, bots, settings, act, fileId, onFile, onClearFile, onSettings }: Props) {
  const members = useMemo(() => roomMembers(group, bots), [group, bots]);
  const { view, authors, speaker } = useMemo(() => roomView(group, members, settings), [group, members, settings]);
  const [draft] = useState(() => {
    const existing = drafts.get(group.id);
    if (existing) return existing;
    const next = createRoomDraft(group.id, group.draft ?? '');
    drafts.set(group.id, next);
    return next;
  });
  const { text, sending, warning } = useSyncExternalStore(draft.subscribe, draft.snapshot);
  const [quote, setQuote] = useState<MessageQuote>();
  const [quoteError, setQuoteError] = useState('');
  const [focus, focusComposer] = useState(0);
  const selected = roomFile(group, fileId);
  const live = useRef({ fileId, onClearFile, mounted: false });
  live.current.fileId = fileId;
  live.current.onClearFile = onClearFile;
  useLayoutEffect(() => {
    live.current.mounted = true;
    return () => { live.current.mounted = false; };
  }, []);
  useEffect(() => {
    if (selected?.id) focusComposer(version => version + 1);
  }, [selected?.id]);

  const roomAct: Act = async request => {
    const result = await act(roomControl(group, settings, request));
    return { id: result.id };
  };
  function chooseQuote(message: Message, text: string) {
    try {
      setQuote(replaceTextQuote(resolveQuote(quoteMessage(message, text), view.messages), quote));
      setQuoteError('');
      focusComposer(version => version + 1);
    } catch (error) {
      setQuoteError(error instanceof Error ? error.message : '这条消息无法引用。');
    }
  }
  function chooseVisual(ref: ResolvedVisualReference) {
    try {
      setQuote(withVisualQuote(quote, ref));
      setQuoteError('');
      focusComposer(version => version + 1);
    } catch (error) {
      setQuoteError(error instanceof Error ? error.message : '这处划线无法引用。');
    }
  }
  const fileIdsByMessage = useMemo(() => new Map(group.messages.map(message => [message.id, message.fileIds])), [group.messages]);
  const empty = group.status === 'idle' && !view.messages.length && !group.error;
  return <div className={'pi-chat-area pi-ordinary-chat' + (empty ? ' pi-start-chat' : '')} data-bots-group={group.id}>
    <Conversation view={view} act={roomAct} botRoom={{ authors, speaker }} onQuote={chooseQuote}
      answerVisualScope={{ surface:'bots', conversationId:group.id }} onVisualQuote={chooseVisual}
      plainTextInput={desktopPrefs(settings).plainTextInput} onOpenFile={noOpen} onOpenUrl={noOpen}
      renderExtra={message => fileIdsByMessage.get(message.id)?.map(id => {
        const file = roomFile(group, id);
        if (!file) return null;
        const version = `第 ${file.version} 版`;
        return <div className="pi-delivery-wrap" key={id}>
          <button type="button" className="pi-file-card" aria-label={'预览 ' + file.name + ' · ' + version}
            onClick={() => onFile(id)}>
            <span className="pi-file-mark"><b>{file.format.toUpperCase()}</b></span>
            <span><strong>{file.name}</strong><small>{version}</small></span>
            <span className="pi-preview-link"><Icon name="eye" size={14} />预览</span>
          </button>
        </div>;
      })} />
    {empty && <div className="pi-start-welcome"><h1>这次想一起做什么？</h1></div>}
    <Composer view={view} settings={settings} act={roomAct} botMembers={members} draft={text}
      setDraft={next => draft.write(next, act)} attachments={noAttachments} setAttachments={noOpen}
      onSettings={onSettings} modelDisabled={group.status === 'deciding' || sending} focusVersion={focus} messageQuote={quote}
      quoteAuthor={quote ? authors.get(quote.id) : undefined}
      onQuoteChange={setQuote} replyMode={!roomCanSend(group) || sending ? 'unavailable' : undefined}
      personalStatus={(warning || quoteError) && <div className="pi-draft-status" role="status">
        {quoteError || warning}
        {quoteError ? <button type="button" onClick={() => setQuoteError('')}>关闭</button> :
          <button type="button" onClick={() => draft.write(text, act)}>重试</button>}
      </div>}
      taskReference={selected && { id: selected.id, file: true, title: selected.name, meta: `第 ${selected.version} 版` }}
      onLocateTaskReference={selected ? () => onFile(selected.id) : undefined} onClearTaskReference={onClearFile}
      onSend={async (body, _mode, attachments, waitSummary, references, project) => {
        if (attachments.length || waitSummary || references?.length || project) throw Error('讨论组只能引用本组资料。');
        const request = roomMessage(group, members, view.messages, body, quote, fileId);
        await draft.send(request, act);
        if (!live.current.mounted) return;
        setQuote(current => current === quote ? undefined : current);
        if (fileId && live.current.fileId === fileId) live.current.onClearFile();
      }} />
  </div>;
}
