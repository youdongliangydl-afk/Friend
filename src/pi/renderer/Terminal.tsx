import { useEffect, useRef, useState, type CSSProperties } from 'react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import '@xterm/xterm/css/xterm.css';
import './terminal.css';
import type { DesktopPreferences } from '../preferences';
import { bottomTerminalSize, claimTerminalLaunch, readTerminalExit, type TerminalLayout } from './work-terminal-layout';

type State = 'starting' | 'ready' | 'exited' | 'error';

// xterm paints its own canvas. Change the color table in place, leaving
// the live shell, selection and scrollback alone.
function terminalTheme() {
  const root = document.documentElement.style;
  const color = (name: string, fallback: string) => root.getPropertyValue('--pi-' + name) || fallback;
  return {
    background: color('surface', '#252525'), foreground: color('ink', '#e8e8e8'),
    cursor: color('brand', '#d0d0d0'), selectionBackground: color('edge', '#525252'),
    red: color('danger', '#ff999c'), green: color('success', '#88d9b0'),
    yellow: color('warning', '#ffd08b'), blue: color('info', '#a9c7ff'),
  };
}
export interface TerminalPanelProps {
  shortcut: string;
  codeFont: DesktopPreferences['codeFont'];
  codeSize: DesktopPreferences['codeSize'];
  sessionId: string;
  open: boolean;
  hidden: boolean;
  placement?: 'bottom'|'right';
  launch?: TerminalLayout['launch'];
  focusRequest?: object;
  bottomHeight?: number;
  onResizeBottom?: (height: number) => void;
  onMove?: () => void;
  onHide: () => void;
  onClose: () => void;
}

// A rapid close/reopen must await release of the previous PTY, even across remounts.
const closingTerminals = new Map<string, Promise<void>>();

// Keep these stacks identical to the CSS variables in appearance.css.
const codeFontStacks: Record<DesktopPreferences['codeFont'], string> = {
  system: 'SFMono-Regular, Menlo, Monaco, monospace',
  native: 'ui-monospace, SFMono-Regular, Menlo, Monaco, monospace',
  jetbrains: '"JetBrains Mono", Menlo, monospace',
  menlo: 'Menlo, monospace',
  mono: 'Monaco, monospace',
  courier: '"Courier New", monospace',
};
const codeFontStack = (font: DesktopPreferences['codeFont']) => codeFontStacks[font] ?? codeFontStacks.system;

export function TerminalPanel({
  shortcut,
  sessionId,
  open,
  hidden,
  onHide, placement, onMove,
  launch, focusRequest, bottomHeight, onResizeBottom,
  onClose,
  codeFont,
  codeSize,
}: TerminalPanelProps) {
  const container = useRef<HTMLDivElement>(null);
  const panel = useRef<HTMLElement>(null);
  const instance = useRef<Terminal | undefined>(undefined);
  const refit = useRef<(() => void) | undefined>(undefined);
  const handledFocus = useRef<object | undefined>(undefined);
  const restartFocus = useRef(false);
  const attachedWorkTerminal = placement !== undefined;
  const ownsProcess = useRef(false);
  const resizeFrom = useRef<{ y: number; height: number } | undefined>(undefined);
  const [state, setState] = useState<State>('starting');
  useEffect(() => {
    if (!open || hidden || state !== 'ready' || !container.current?.isConnected) return;
    if (attachedWorkTerminal && !restartFocus.current && (!focusRequest || focusRequest === handledFocus.current)) return;
    restartFocus.current = false;
    handledFocus.current = focusRequest;
    instance.current?.focus();
  }, [open, hidden, state, attachedWorkTerminal, focusRequest]);
  const [detail, setDetail] = useState('');
  const [confirm, setConfirm] = useState<'stop' | 'restart'>();
  const [stopping, setStopping] = useState(false);
  const [stopError, setStopError] = useState('');
  const [generation, setGeneration] = useState(0);
  useEffect(() => {
    if (hidden) {
      setConfirm(undefined);
      restartFocus.current = false;
    }
  }, [hidden]);
  function restart() {
    setStopError('');
    setGeneration(value => value + 1);
  }
  async function stop() {
    if (stopping) return;
    const restartAfterStop = confirm === 'restart';
    if (restartAfterStop) restartFocus.current = true;
    setStopping(true);
    setStopError('');
    try {
      await window.friendPi.terminal(sessionId, 'close');
      closingTerminals.delete(sessionId);
      setConfirm(undefined);
      if (restartAfterStop) restart();
      else onClose();
    } catch {
      restartFocus.current = false;
      setStopError('终止失败');
    } finally {
      setStopping(false);
    }
  }

  useEffect(() => {
    if (!open || !container.current) return;
    if (launch && generation === 0 && !claimTerminalLaunch(launch)) {
      setState('error');
      setDetail('进程状态未知');
      return;
    }
    const host = container.current;
    const bridge = window.friendPi;
    let disposed = false;
    let ready = false;
    let exited = false;
    let sawTerminalEvent = false;
    let started = false;
    let unsubscribe: (() => void) | undefined;
    setState('starting');
    setDetail('');

    const terminal = new Terminal({
      cursorBlink: true,
      cursorStyle: 'bar',
      disableStdin: true,
      fontFamily: codeFontStack(codeFont),
      fontSize: 12,
      scrollback: 3000,
      theme: terminalTheme(),
      minimumContrastRatio: 4.5,
    });
    instance.current = terminal;
    const fit = new FitAddon();
    terminal.loadAddon(fit);
    terminal.open(host);
    const repaint = () => { terminal.options.theme = terminalTheme(); };
    window.addEventListener('friend:palette', repaint);

    function fail(error: unknown) {
      if (disposed || exited) return;
      ready = false;
      terminal.options.disableStdin = true;
      setState('error');
      const message = error instanceof Error ? error.message : String(error);
      setDetail(!started && message.endsWith('工作区目录不可用') ? '工作区目录不可用' : '进程状态未知');
    }
    function resize() {
      if (disposed || !host.clientWidth || !host.clientHeight) return;
      const size = fit.proposeDimensions();
      if (!size || !Number.isFinite(size.cols) || !Number.isFinite(size.rows)) return;
      const cols = Math.max(2, Math.min(500, size.cols));
      const rows = Math.max(2, Math.min(250, size.rows));
      if (cols === terminal.cols && rows === terminal.rows) return;
      terminal.resize(cols, rows);
      if (ready) void bridge.terminal(sessionId, 'resize', undefined, cols, rows).catch(fail);
    }
    const observer = new ResizeObserver(resize);
    refit.current = resize;
    observer.observe(host);
    resize();
    const input = terminal.onData((data) => {
      if (ready && !disposed) void bridge.terminal(sessionId, 'write', data).catch(fail);
    });

    const previous = closingTerminals.get(sessionId);
    const startup = (async () => {
      if (previous) await previous.catch(() => bridge.terminal(sessionId, 'close'));
      if (disposed) return;
      unsubscribe = bridge.terminalEvent((id, kind, data) => {
        if (disposed || id !== sessionId) return;
        if (kind === 'data') terminal.write(data);
        else {
          sawTerminalEvent = true;
          const outcome = readTerminalExit(data);
          exited = outcome.state === 'exited';
          if (exited) ownsProcess.current = false;
          ready = false;
          terminal.options.disableStdin = true;
          setState(outcome.state);
          setDetail(outcome.detail);
        }
      });
      const initialCols = terminal.cols,
        initialRows = terminal.rows;
      await bridge.terminal(sessionId, 'start', undefined, initialCols, initialRows);
      started = true;
      if (!disposed && !exited) ownsProcess.current = true;
      if (!disposed && !sawTerminalEvent) {
        ready = true;
        terminal.options.disableStdin = false;
        setState('ready');
        if (terminal.cols !== initialCols || terminal.rows !== initialRows) {
          await bridge.terminal(sessionId, 'resize', undefined, terminal.cols, terminal.rows);
        }
      }
    })().catch(fail);

    return () => {
      disposed = true;
      window.removeEventListener('friend:palette', repaint);
      refit.current = undefined;
      observer.disconnect();
      input.dispose();
      unsubscribe?.();
      instance.current = undefined;
      terminal.dispose();
      ownsProcess.current = false;
      const closing = startup.then(async () => {
        if (started && !exited) await bridge.terminal(sessionId, 'close');
      });
      closingTerminals.set(sessionId, closing);
      void closing
        .then(() => {
          if (closingTerminals.get(sessionId) === closing) closingTerminals.delete(sessionId);
        })
        .catch(() => {});
    };
  }, [sessionId, open, generation, launch]);

  // Apply appearance changes to the existing PTY instead of restarting its shell.
  useEffect(() => {
    const terminal = instance.current;
    if (!terminal || !open) return;
    terminal.options.fontFamily = codeFontStack(codeFont);
    terminal.options.fontSize = codeSize;
    const frame = requestAnimationFrame(() => refit.current?.());
    return () => cancelAnimationFrame(frame);
  }, [sessionId, open, hidden, generation, codeFont, codeSize]);

  if (!open) return null;
  const resizeBottom = placement === 'bottom' && onResizeBottom;
  return (
    <section ref={panel} className="pi-terminal" aria-label="会话终端" data-state={state} hidden={hidden}
      data-bottom-resize={!!resizeBottom || undefined}
      style={resizeBottom ? { '--terminal-bottom-height': `${bottomHeight}px` } as CSSProperties : undefined}>
      {resizeBottom && <div className="pi-terminal-resizer" role="separator" tabIndex={0}
        aria-label="调整终端高度" aria-orientation="horizontal" aria-valuenow={bottomHeight}
        aria-valuemin={bottomTerminalSize.min} aria-valuemax={bottomTerminalSize.max}
        onPointerDown={event => {
          if (event.button !== 0 || !panel.current) return;
          event.preventDefault();
          resizeFrom.current = { y: event.clientY, height: panel.current.getBoundingClientRect().height };
          event.currentTarget.setPointerCapture(event.pointerId);
        }}
        onPointerMove={event => {
          if (resizeFrom.current && event.currentTarget.hasPointerCapture(event.pointerId))
            resizeBottom(resizeFrom.current.height + resizeFrom.current.y - event.clientY);
        }}
        onLostPointerCapture={() => { resizeFrom.current = undefined; }}
        onDoubleClick={() => resizeBottom(bottomTerminalSize.default)}
        onKeyDown={event => {
          if (!['ArrowUp', 'ArrowDown', 'Home'].includes(event.key) || !panel.current) return;
          event.preventDefault();
          resizeBottom(event.key === 'Home' ? bottomTerminalSize.default :
            panel.current.getBoundingClientRect().height + (event.key === 'ArrowUp' ? 24 : -24));
        }} />}
      <header className="pi-terminal-header">
        <strong>
          {!attachedWorkTerminal && <span aria-hidden="true">&gt;_</span>}终端
        </strong>
        {(!attachedWorkTerminal || state !== 'ready') && <span className={'pi-terminal-status ' + state} role="status">
          {state === 'starting'
            ? '正在连接…'
            : state === 'ready'
              ? '已连接'
              : state === 'exited'
                ? detail ? `已退出 · ${detail}` : '已退出'
                : '连接失败'}
        </span>}
        <div className="pi-terminal-actions">
          {onMove && <button type="button" onClick={onMove}>{placement==='bottom'?'右侧显示':'底部显示'}</button>}
          {(state === 'exited' || state === 'error') && (
            <button type="button" disabled={stopping} onClick={() => {
              if (ownsProcess.current && state === 'error') setConfirm('restart');
              else {
                restartFocus.current = true;
                restart();
              }
            }}>重新启动</button>
          )}
          <button
            type="button"
            aria-label="隐藏终端"
            title={'隐藏终端' + shortcut}
            onClick={onHide}
          >
            −
          </button>
          {state !== 'exited' && (
            <button type="button" className="pi-terminal-stop" disabled={state === 'starting' || stopping}
              onClick={() => setConfirm('stop')}>终止进程</button>
          )}
          {(!attachedWorkTerminal || state === 'exited') && <button type="button" aria-label="关闭终端"
            onClick={state === 'exited' ? onClose : onHide}>
            ×
          </button>}
        </div>
      </header>
      {confirm && state !== 'exited' &&
        <div className="desk-stop" role="group" aria-label="确认终止进程">
          <span>终止此终端及其中运行的程序？</span>
          <button disabled={stopping} onClick={() => setConfirm(undefined)}>取消</button>
          <button disabled={stopping} onClick={() => void stop()}>
            {stopping ? '终止中…' : confirm === 'restart' ? '终止并重启' : '确认终止'}
          </button>
        </div>}
      {stopError && <div className="pi-terminal-error" role="alert">{stopError}</div>}
      {state === 'error' && <div className="pi-terminal-error" role="alert">{detail}</div>}
      <div ref={container} className="pi-terminal-content" />
    </section>
  );
}

export default TerminalPanel;
