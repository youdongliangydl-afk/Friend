import { useCallback, useEffect, useLayoutEffect, useReducer, useRef, useState, type KeyboardEvent } from 'react';
import type { WorkExecutionLink } from '../personal-board-contract';
import { LocalDeskAux } from './LocalDeskAux';
import { PersonalDecisionList } from './PersonalDecisionList';
import type { PersonalDecisionFeed } from './personal-decision-feed';
import ProjectCandidateDialog from './ProjectCandidateDialog';
import { ProjectCandidateProgress } from './ProjectCandidateProgress';
import { ProjectFollowupSettings } from './ProjectFollowupSettings';
import { PersonalCollaborationPanel } from './PersonalCollaborationPanel';
import { holdPreview, personalMutationRequest } from './local-desk-model';
import {
  boardReducer,
  detailRequest,
  entryIsNew,
  initialBoardState,
  listRequest,
  openWorkRequest,
  parseDetail,
  parseList,
  parseThread,
  parseWorkExecutionLink,
  runEntryFlow,
  savedFileListed,
  snapshotStillListed,
  threadRequest,
  type BoardDetail,
  type BoardEntry,
} from './personal-board-model';
import {
  BoardDetailView,
  BoardListView,
  BoardThreadView,
  type BoardSnapshotView,
} from './personal-board-views';
import { errorText, localDeskApi, onHostChanged, personalTasksApi } from './personal-bridge';
import './personal-task-board.css';

// Only the explicit progress button requests inspection. Re-read this exact
// receipt after a write or an uncertain write, without starting another run.
export function PersonalCandidateActions({ sessionId, messageId }: { sessionId: string; messageId: string }) {
  const [path, setPath] = useState<string>();
  const [writes, setWrites] = useState(0);
  return (
    <>
      <ProjectCandidateProgress sessionId={sessionId} messageId={messageId} writes={writes} open={setPath} />
      {path && <ProjectCandidateDialog sessionId={sessionId} messageId={messageId} path={path}
        onClose={changed => {
          setPath(undefined);
          if (changed) setWrites(n => n + 1);
        }} />}
    </>
  );
}

type Props = {
  ownerId: string;
  decisionFeed: PersonalDecisionFeed;
  onNewMatter: () => void;
  onMainChat: () => void;
  onOpenWork: (link: WorkExecutionLink, from: Omit<BoardEntry, 'request'>, current: () => boolean) => Promise<void>;
  onOpenSource?: (sessionId: string, workspace: string) => void;
  onOpenReport?: (id: string, itemId: string, title: string, version?: number) => void;
  /** A task reference or report to open; each request number is consumed once. */
  entry?: BoardEntry;
};

type ReportFileReference = { reportId?: string; itemId: string };
type SnapshotState = BoardSnapshotView & { sourceId: string; path: string; version: string; reportId?: string };

/**
 * The Personal task board. Every read and every open is a fresh request the host
 * re-validates for this owner; nothing is taken from the global snapshot, and a late
 * answer can never land on a newer selection. The linked Work execution is checked afresh.
 */
export function PersonalTaskBoard({ ownerId, decisionFeed, onNewMatter, onMainChat, onOpenWork, onOpenSource, onOpenReport, entry }: Props) {
  const [state, dispatch] = useReducer(boardReducer, undefined, initialBoardState);
  const [snapshot, setSnapshot] = useState<SnapshotState>();
  const [entryNotice, setEntryNotice] = useState('');
  const entryToken = useRef(0);
  const navigationToken = useRef(0);
  const consumedEntry = useRef<number | undefined>(undefined);
  const ownerRef = useRef(ownerId);
  const seq = useRef(0);
  const snapSeq = useRef(0);
  const detailRead = useRef(0);
  const missedChange = useRef<number | undefined>(undefined);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const lastRead = useRef(0);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const stateRef = useRef(state);
  stateRef.current = state;

  const readList = useCallback(
    async (requestId: number) => {
      const api = personalTasksApi();
      const request = listRequest(ownerId);
      dispatch({ type: 'list:start', requestId });
      if (!api) {
        dispatch({ type: 'list:unsupported', requestId });
        return;
      }
      if (!request) {
        dispatch({ type: 'list:fail', requestId, message: '任务面板参数无效，请重新打开。' });
        return;
      }
      try {
        const parsed = parseList(await api(request));
        if (!parsed) {
          dispatch({ type: 'list:fail', requestId, message: '任务列表无法识别，未显示任何任务。' });
          return;
        }
        dispatch({ type: 'list:ok', requestId, items: parsed.items, dropped: parsed.dropped });
      } catch (error) {
        dispatch({ type: 'list:fail', requestId, message: errorText(error) });
      }
    },
    [ownerId],
  );

  const readDetail = useCallback(
    async (itemId: string, requestId: number): Promise<BoardDetail | undefined> => {
      // A synchronous local reply can beat React's reducer commit. Track reads at issuance.
      detailRead.current = requestId;
      const current = () => ownerRef.current === ownerId && detailRead.current === requestId;
      const api = personalTasksApi();
      const prior = ownerRef.current === ownerId && stateRef.current.detail.itemId === itemId
        ? stateRef.current.detail.data : undefined;
      const request = detailRequest(ownerId, itemId, prior);
      if (!api || !request) {
        dispatch({ type: 'detail:fail', requestId, message: '任务详情入口暂不可用。' });
        return undefined;
      }
      try {
        let parsed = parseDetail(await api(request),prior);
        if (!current()) return undefined;
        // A lost prefix, a changed Work token or a stale reply cannot be patched onto a different scope.
        // One clean read of the same authorized detail repairs a gap without polling or executing work.
        if (parsed?.missingProgress && request.progressAfter) {
          parsed = parseDetail(await api({op:'detail',ownerId,itemId}));
          if (!current()) return undefined;
        }
        if (!parsed || parsed.missingProgress) {
          dispatch({ type: 'detail:fail', requestId, message: '任务详情无法识别，未显示任何内容。' });
          return undefined;
        }
        dispatch({ type: 'detail:ok', requestId, data: parsed.detail, dropped: parsed.dropped });
        return parsed.detail;
      } catch (error) {
        dispatch({ type: 'detail:fail', requestId, message: errorText(error) });
        return undefined;
      }
    },
    [ownerId],
  );

  // Any user navigation, or a new owner, cancels an entry that is still in flight.
  const leaveEntry = useCallback(() => {
    detailRead.current = 0;
    missedChange.current = undefined;
    entryToken.current += 1;
    navigationToken.current += 1;
    snapSeq.current += 1;
    setEntryNotice('');
  }, []);
  useLayoutEffect(() => () => {
    detailRead.current = 0;
    entryToken.current += 1;
    snapSeq.current += 1;
  }, []);

  useEffect(() => () => { navigationToken.current += 1; }, []);

  const openWork = useCallback(async (sessionId: string, workToken: string) => {
    const from = stateRef.current;
    const api = personalTasksApi();
    const request = openWorkRequest(ownerId, from.detail.itemId, sessionId, workToken);
    if (!api || !request) return;
    const token = ++navigationToken.current;
    const current = () => token === navigationToken.current && ownerRef.current === ownerId;
    setEntryNotice('');
    try {
      const link = parseWorkExecutionLink(await api(request), request);
      if (!current()) return;
      if (!link) throw Error('无法核对执行会话，请刷新任务详情。');
      await onOpenWork(link, {
        itemId: request.itemId,
        ...(from.view === 'thread' && { sessionId }),
      }, current);
    } catch (error) {
      if (current()) setEntryNotice(errorText(error));
    }
  }, [onOpenWork, ownerId]);

  const readThread = useCallback(
    async (itemId: string, sessionId: string, requestId: number) => {
      const api = personalTasksApi();
      const request = threadRequest(ownerId, itemId, sessionId);
      if (!api || !request) {
        dispatch({ type: 'thread:fail', requestId, message: '执行会话入口暂不可用。' });
        return;
      }
      try {
        const parsed = parseThread(await api(request));
        if (!parsed) {
          dispatch({ type: 'thread:fail', requestId, message: '执行会话内容无法识别，未显示任何内容。' });
          return;
        }
        dispatch({ type: 'thread:ok', requestId, data: parsed });
      } catch (error) {
        dispatch({ type: 'thread:fail', requestId, message: errorText(error) });
      }
    },
    [ownerId],
  );

  const openDetail = useCallback(
    (itemId: string) => {
      leaveEntry();
      const requestId = ++seq.current;
      dispatch({ type: 'detail:open', requestId, itemId });
      void readDetail(itemId, requestId);
    },
    [leaveEntry, readDetail],
  );

  const openThread = useCallback(
    (sessionId: string) => {
      const { detail } = stateRef.current;
      if (!detail.itemId) return;
      leaveEntry();
      const requestId = ++seq.current;
      dispatch({ type: 'thread:open', requestId, itemId: detail.itemId, sessionId });
      void readThread(detail.itemId, sessionId, requestId);
    },
    [leaveEntry, readThread],
  );

  const backToList = useCallback(() => {
    leaveEntry();
    dispatch({ type: 'back:list', requestId: ++seq.current });
  }, [leaveEntry]);

  const backToDetail = useCallback(() => {
    leaveEntry();
    dispatch({ type: 'back:detail', requestId: ++seq.current });
  }, [leaveEntry]);

  const refreshDetail = useCallback(() => {
    const { detail } = stateRef.current;
    if (detail.status === 'loading') missedChange.current = detail.requestId;
    if (!detail.itemId || (detail.status !== 'ready' && detail.status !== 'error')) return;
    const requestId = ++seq.current;
    dispatch({ type: 'detail:refresh', requestId });
    void readDetail(detail.itemId, requestId);
  }, [readDetail]);

  useEffect(() => {
    if (state.detail.status === 'ready' && missedChange.current === state.detail.requestId) {
      missedChange.current = undefined;
      refreshDetail();
    }
  },[state.detail.status,state.detail.requestId,refreshDetail]);

  const refreshThread = useCallback(() => {
    const { thread } = stateRef.current;
    if (!thread.sessionId || (thread.status !== 'ready' && thread.status !== 'error')) return;
    const requestId = ++seq.current;
    dispatch({ type: 'thread:refresh', requestId });
    void readThread(thread.itemId, thread.sessionId, requestId);
  }, [readThread]);

  const retryList = useCallback(() => {
    void readList(++seq.current);
  }, [readList]);

  const refresh = useCallback(() => {
    const current = stateRef.current;
    void readList(++seq.current);
    if (current.view !== 'list') refreshDetail();
    if (current.view === 'thread') refreshThread();
  }, [readList, refreshDetail, refreshThread]);

  // A new owner starts from nothing: no row, detail or message read before may survive.
  useEffect(() => {
    // Only a real owner change cancels an entry that is still in flight.
    if (ownerRef.current !== ownerId) {
      ownerRef.current = ownerId;
      leaveEntry();
    }
    dispatch({ type: 'reset', requestId: ++seq.current });
    void readList(++seq.current);
  }, [leaveEntry, ownerId, readList]);

  useEffect(() => {
    const scheduleRefresh = () => {
      // Coalesce bursts so a token-level update cannot cause a read per event.
      if (timer.current) return;
      const wait = Math.max(600, 1500 - (Date.now() - lastRead.current));
      timer.current = setTimeout(() => {
        timer.current = undefined;
        lastRead.current = Date.now();
        refresh();
      }, wait);
    };
    const stop = onHostChanged(scheduleRefresh);
    window.addEventListener('pageshow',scheduleRefresh);
    window.addEventListener('online',scheduleRefresh);
    const visible = () => { if (document.visibilityState === 'visible') scheduleRefresh(); };
    document.addEventListener('visibilitychange',visible);
    return () => {
      stop();
      window.removeEventListener('pageshow',scheduleRefresh);
      window.removeEventListener('online',scheduleRefresh);
      document.removeEventListener('visibilitychange',visible);
      if (timer.current) {
        clearTimeout(timer.current);
        timer.current = undefined;
      }
    };
  }, [refresh]);

  // Move focus to the heading of the view the user just opened, never on first paint.
  const focusKey = state.view + '|' + state.detail.itemId + '|' + state.thread.sessionId;
  const lastFocusKey = useRef(focusKey);
  useEffect(() => {
    if (lastFocusKey.current === focusKey) return;
    lastFocusKey.current = focusKey;
    headingRef.current?.focus();
  }, [focusKey]);

  // Leaving a selection drops its snapshot at once, and a late answer with it.
  useEffect(() => {
    snapSeq.current += 1;
    setSnapshot(undefined);
  }, [ownerId, state.view, state.detail.itemId, state.thread.sessionId]);

  // A snapshot survives only while its execution still lists that exact path and version.
  useEffect(() => {
    if (!snapshot || snapshot.status !== 'ready') return;
    const listed = snapshot.reportId
      ? state.detail.data?.reports?.find((report) => report.id === snapshot.reportId)?.files.some(
          (file) => file.sessionId === snapshot.sourceId && file.path === snapshot.path && file.version === snapshot.version,
        )
      : snapshotStillListed(state.detail.data, snapshot.sourceId, snapshot.path, snapshot.version);
    if (state.view === 'detail' && listed) return;
    snapSeq.current += 1;
    setSnapshot(undefined);
  }, [snapshot, state.view, state.detail.data]);

  const openSnapshot = useCallback(
    async (sourceId: string, path: string, version: string, name: string, report?: ReportFileReference) => {
      if (report) {
        const api = personalTasksApi();
        const requestId = ++snapSeq.current;
        const base = { sourceId, path, version, name, reportId: report.reportId };
        setSnapshot({ ...base, status: 'loading', text: '', truncated: false, message: '' });
        try {
          if (!api) throw Error('成果快照入口暂不可用。');
          const file = { ownerId, itemId: report.itemId, sessionId: sourceId, path, version };
          const result = report.reportId
            ? await api({ op: 'reportFile', ...file, reportId: report.reportId })
            : await api({ op: 'savedFile', ...file });
          if (requestId !== snapSeq.current) return;
          if (result.sessionId !== sourceId || result.path !== path || result.version !== version)
            throw Error('本次交付的指定版本不可用。');
          if (result.kind === 'archive') {
            await window.friendPi.openDelivery(sourceId, version);
            if (requestId === snapSeq.current) setSnapshot(undefined);
          } else {
            setSnapshot({ ...base, status: 'ready', text: result.text, truncated: result.truncated, message: '' });
          }
        } catch (error) {
          if (requestId === snapSeq.current)
            setSnapshot({ ...base, status: 'error', text: '', truncated: false, message: errorText(error) });
        }
        return;
      }
      const api = localDeskApi();
      const request = personalMutationRequest(ownerId, { op: 'openFile', sourceId, version });
      const requestId = ++snapSeq.current;
      const base = { sourceId, path, version, name };
      if (!api || !request) {
        setSnapshot({ ...base, status: 'error', text: '', truncated: false, message: '成果快照入口暂不可用。' });
        return;
      }
      setSnapshot({ ...base, status: 'loading', text: '', truncated: false, message: '' });
      try {
        const held = holdPreview(await api(request), ownerId, sourceId, ownerId);
        if (requestId !== snapSeq.current) return;
        if (!held || held.path !== path || held.version !== version) {
          setSnapshot({
            ...base,
            status: 'error',
            text: '',
            truncated: false,
            message: '这份成果已不在可见范围，未显示内容。',
          });
          return;
        }
        setSnapshot({ ...base, status: 'ready', text: held.text, truncated: held.truncated, message: '' });
      } catch (error) {
        if (requestId !== snapSeq.current) return;
        setSnapshot({ ...base, status: 'error', text: '', truncated: false, message: errorText(error) });
      }
    },
    [ownerId],
  );

  const closeSnapshot = useCallback(() => {
    snapSeq.current += 1;
    setSnapshot(undefined);
  }, []);

  // A reference or report from the shell: read the detail first, and only an authorized
  // answer may open its execution session or its exact snapshot.
  useEffect(() => {
    if (!entry || !entryIsNew(consumedEntry.current, entry)) return;
    const current = entry;
    consumedEntry.current = current.request;
    const token = ++entryToken.current;
    navigationToken.current += 1;
    const requestId = ++seq.current;
    setEntryNotice('');
    dispatch({ type: 'detail:open', requestId, itemId: current.itemId });
    void runEntryFlow(current, token, {
      readDetail: (itemId) => readDetail(itemId, requestId),
      openThread: (sessionId) => {
        const threadRequestId = ++seq.current;
        dispatch({ type: 'thread:open', requestId: threadRequestId, itemId: current.itemId, sessionId });
        void readThread(current.itemId, sessionId, threadRequestId);
      },
      openSnapshot: (sourceId, path, version, name, report) => void openSnapshot(sourceId, path, version, name, report),
      refuse: (message) => setEntryNotice(message),
      alive: (candidate) => entryToken.current === candidate,
    });
  }, [entry, openSnapshot, readDetail, readThread]);

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'Escape') return;
    // Let the native dialog cancel a confirmation or close before board navigation.
    if (event.target instanceof Element && event.target.closest('dialog[open]')) {
      event.stopPropagation();
      return;
    }
    if (state.view === 'thread') {
      event.stopPropagation();
      backToDetail();
    } else if (state.view === 'detail') {
      event.stopPropagation();
      backToList();
    }
  };

  const snapshotView: BoardSnapshotView | undefined = snapshot && {
    status: snapshot.status,
    name: snapshot.name,
    text: snapshot.text,
    truncated: snapshot.truncated,
    message: snapshot.message,
  };

  // The list is the only place with entries of its own: the detail and the thread keep
  // their back navigation and this task's own content, nothing else.
  const listActions = (
    <>
    <div className="pi-board-toolbar">
      <button type="button" className="pi-button pi-primary" onClick={onNewMatter}>
        新建事项
      </button>
      <button type="button" className="pi-button" onClick={onMainChat}>
        打开主助理对话
      </button>
    </div>
    <PersonalDecisionList ownerId={ownerId} feed={decisionFeed} onOpenDetail={openDetail}
      items={state.list.status === 'ready' ? state.list.items : undefined} />
    <ProjectFollowupSettings key={ownerId} ownerId={ownerId} onOpenSource={onOpenSource} />
    <PersonalCollaborationPanel ownerId={ownerId} onOpenMatter={openDetail} />
    </>
  );

  return (
    <div className="pi-board" onKeyDown={onKeyDown}>
      {state.view === 'list' && (
        <BoardListView
          status={state.list.status}
          refreshing={state.list.refreshing}
          items={state.list.items}
          dropped={state.list.dropped}
          message={state.list.message}
          actions={listActions}
          onOpenDetail={openDetail}
          onRetry={retryList}
          headingRef={headingRef}
        />
      )}
      {state.view === 'detail' && (
        <BoardDetailView
          status={state.detail.status}
          refreshing={state.detail.refreshing}
          data={state.detail.data}
          dropped={state.detail.dropped}
          message={state.detail.message}
          notice={entryNotice}
          snapshot={snapshotView}
          onBack={backToList}
          onOpenThread={openThread}
          onOpenWork={(sessionId, token) => void openWork(sessionId, token)}
          onOpenReport={onOpenReport && ((id, version) => {
            const item = state.detail.data?.item;
            if (item) onOpenReport(id, item.id, item.title, version);
          })}
          candidateActions={PersonalCandidateActions}
          onOpenFile={(sourceId, path, version, name) => {
            const detail = state.detail.data;
            const report = detail?.reports?.find((item) =>
              item.files.some((file) => file.sessionId === sourceId && file.path === path && file.version === version),
            );
            const pinned = detail && (report || savedFileListed(detail,sourceId,path,version))
              ? { reportId: report?.id, itemId: detail.item.id }
              : undefined;
            void openSnapshot(sourceId, path, version, name, pinned);
          }}
          onCloseSnapshot={closeSnapshot}
          onRetry={refreshDetail}
          headingRef={headingRef}
        />
      )}
      {state.view === 'thread' && (
        <BoardThreadView
          status={state.thread.status}
          refreshing={state.thread.refreshing}
          data={state.thread.data}
          message={state.thread.message}
          notice={entryNotice}
          onBackToList={backToList}
          onBackToDetail={backToDetail}
          onOpenWork={(sessionId, token) => void openWork(sessionId, token)}
          onRetry={refreshThread}
          headingRef={headingRef}
        />
      )}
      {state.view === 'list' && <LocalDeskAux ownerId={ownerId} />}
    </div>
  );
}
