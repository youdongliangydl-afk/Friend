import { useEffect, useRef, useState } from 'react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import '@xterm/xterm/css/xterm.css';
import './terminal.css';
import type { DesktopPreferences } from '../preferences';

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
  onClose,
  codeFont,
  codeSize,
}: TerminalPanelProps) {
  const container = useRef<HTMLDivElement>(null);
  const instance = useRef<Terminal | undefined>(undefined);
  const refit = useRef<(() => void) | undefined>(undefined);
  useEffect(() => {
    if (open && !hidden) instance.current?.focus();
  }, [open, hidden]);
  const [state, setState] = useState<State>('starting');
  const [detail, setDetail] = useState('');
  const [confirmStop, setConfirmStop] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [stopError, setStopError] = useState('');
  useEffect(() => { if (hidden) setConfirmStop(false); }, [hidden]);
  async function stop() {
    if (stopping) return;
    setStopping(true);
    setStopError('');
    try {
      await window.friendPi.terminal(sessionId, 'close');
      onClose();
    } catch (error) {
      setStopError(error instanceof Error ? error.message : String(error));
      setStopping(false);
    }
  }
  const [generation, setGeneration] = useState(0);

  useEffect(() => {
    if (!open || !container.current) return;
    const host = container.current;
    const bridge = window.friendPi;
    let disposed = false;
    let ready = false;
    let exited = false;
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
      setDetail(
        String(error instanceof Error ? error.message : error).replace(
          /^Error invoking remote method '[^']+': Error: /,
          '',
        ),
      );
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
          exited = true;
          ready = false;
          terminal.options.disableStdin = true;
          setState('exited');
          setDetail(/^\d+$/.test(data) ? `退出码 ${data}` : data);
        }
      });
      const initialCols = terminal.cols,
        initialRows = terminal.rows;
      await bridge.terminal(sessionId, 'start', undefined, initialCols, initialRows);
      if (!disposed && !exited) {
        ready = true;
        terminal.options.disableStdin = false;
        setState('ready');
        if (host.clientWidth > 0) terminal.focus();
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
      const closing = startup.then(() => bridge.terminal(sessionId, 'close'));
      closingTerminals.set(sessionId, closing);
      void closing
        .then(() => {
          if (closingTerminals.get(sessionId) === closing) closingTerminals.delete(sessionId);
        })
        .catch(() => {});
    };
  }, [sessionId, open, generation]);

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
  return (
    <section className="pi-terminal" aria-label="会话终端" hidden={hidden}>
      <header className="pi-terminal-header">
        <strong>
          <span aria-hidden="true">&gt;_</span> 终端
        </strong>
        <span className={'pi-terminal-status ' + state} role="status">
          {state === 'starting'
            ? '正在连接…'
            : state === 'ready'
              ? '已连接'
              : state === 'exited'
                ? detail || '已退出'
                : '连接失败'}
        </span>
        <div className="pi-terminal-actions">
          {onMove && <button type="button" onClick={onMove}>{placement==='bottom'?'右侧显示':'底部显示'}</button>}
          {(state === 'exited' || state === 'error') && (
            <button onClick={() => setGeneration((value) => value + 1)}>重新启动</button>
          )}
          <button
            type="button"
            aria-label="隐藏终端"
            title={'隐藏终端并保留进程' + shortcut}
            onClick={onHide}
          >
            −
          </button>
          {state !== 'exited' && (
            <button type="button" disabled={state === 'starting' || stopping}
              onClick={() => setConfirmStop(true)}>终止进程</button>
          )}
          <button type="button" aria-label="关闭终端" title="关闭终端标签并保留进程"
            onClick={state === 'exited' ? onClose : onHide}>
            ×
          </button>
        </div>
      </header>
      {confirmStop && state !== 'exited' &&
        <div className="desk-stop" role="group" aria-label="确认终止进程">
          <span>终止后，此终端中运行的程序也会停止。</span>
          <button disabled={stopping} onClick={() => setConfirmStop(false)}>取消</button>
          <button disabled={stopping} onClick={() => void stop()}>{stopping ? '终止中…' : '确认终止'}</button>
        </div>}
      {stopError && <div className="pi-terminal-error" role="alert">{stopError}</div>}
      {state === 'error' && (
        <div className="pi-terminal-error" role="alert">
          {detail}
        </div>
      )}
      <div ref={container} className="pi-terminal-content" />
      {state === 'ready' && <small className="desk-terminal-tip">切换标签或关闭工作台后，进程会继续运行。</small>}
    </section>
  );
}

export default TerminalPanel;
