import type { BrowserWindow, IpcMainEvent, IpcMainInvokeEvent } from 'electron';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { launchTiming, nativeLaunchPlan, type LaunchInk, type LaunchRail } from './launch-plan';

type Player = (op: 'ink' | 'mount' | 'update' | 'show' | 'pause' | 'status' | 'dismiss',
  plan?: string, handle?: Buffer) => string;
type Result = 'complete' | 'timeout' | 'reduced-motion' | 'error';
type End = { reason: Result | 'navigation' } | { reason: 'input'; input: 'keydown' | 'pointerdown' | 'wheel' | 'beforeinput' | 'paste' };
interface Status { ok: boolean; active: boolean; elapsedMs: number; playing: boolean; remainingMs?: number; reason?: Result }
interface Layout { ready: boolean; hidden: boolean; rail: LaunchRail | null }

export function loadNativeLaunch(reduced: () => boolean): Player | undefined {
  if (process.platform !== 'darwin') return;
  try {
    if (parseInt(process.getSystemVersion(), 10) < 14 || reduced()) return;
    const player = createRequire(__filename)(join(__dirname, 'launch.node'));
    if (typeof player === 'function') return player;
  } catch { /* The original web player remains available. */ }
}

function validLayout(state: Layout, width: number, height: number) {
  if (!state || typeof state.ready !== 'boolean' || typeof state.hidden !== 'boolean') return false;
  if (state.rail === null) return true;
  if (!state.ready || !state.rail) return false;
  const r = state.rail;
  return [r.left, r.top, r.width, r.height].every(Number.isFinite) &&
    r.width > 0 && r.height > 0 && r.width <= 80 && r.height <= 80 && r.left >= 0 && r.top >= 0 &&
    r.left + r.width <= width + 1 && r.top + r.height <= height + 1;
}

export function attachNativeLaunch(win: BrowserWindow, player: Player, trusted: string, dark: boolean,
  scaleFactor: () => number, mark: (stage: string) => void) {
  const wc = win.webContents;
  const ipc = wc.ipc;
  let layout: Layout = { ready: false, rail: null, hidden: false };
  let visible = false, playing = false, mounted = false;
  let ended: End | undefined;
  let ink: LaunchInk;
  let timer: NodeJS.Timeout | undefined;
  function trustedFrame(e: IpcMainEvent | IpcMainInvokeEvent) {
    return !wc.isDestroyed() && e.sender === wc && e.senderFrame === wc.mainFrame && e.senderFrame.url === trusted;
  }
  function plan() {
    const [width, height] = win.getContentSize();
    return nativeLaunchPlan({ width, height, zoom: wc.getZoomFactor(), dpr: scaleFactor(), ink,
      dark, ready: layout.ready, rail: layout.rail });
  }
  function finish(result: End) {
    if (ended) return;
    ended = result;
    clearTimeout(timer);
    ipc.off('pi:nativeLaunchState', update);
    wc.off('before-input-event', key);
    wc.off('before-mouse-event', mouse);
    win.off('resize', resize);
    win.off('move', resize);
    if (mounted) {
      try { player('dismiss'); } catch { /* CA also clears its own layer. */ }
      if (!wc.isDestroyed()) wc.send('pi:nativeLaunchEnded', result);
      mark('native-' + result.reason);
    }
  }
  function dispose(reason?: unknown, input?: unknown) {
    ipc.removeHandler('pi:nativeLaunch');
    if (reason === 'input' && (input === 'keydown' || input === 'pointerdown' || input === 'wheel' ||
        input === 'beforeinput' || input === 'paste')) finish({ reason, input });
    else if (reason === 'error' || reason === 'reduced-motion') finish({ reason });
    else finish({ reason: 'navigation' });
  }
  function key(_event: unknown, input: Electron.Input) {
    if (input.type === 'keyDown') finish({ reason: 'input', input: 'keydown' });
  }
  function mouse(_event: unknown, input: Electron.MouseInputEvent) {
    if (input.type === 'mouseDown') finish({ reason: 'input', input: 'pointerdown' });
    if (input.type === 'mouseWheel') finish({ reason: 'input', input: 'wheel' });
  }
  // CA owns the frame clock and its own expiry. This is only a cleanup
  // notification for the preload, including a document that never becomes ready.
  function invoke(op: 'update' | 'show' | 'pause' | 'status') {
    if (ended || !mounted) return;
    clearTimeout(timer);
    try {
      const state: Status = JSON.parse(op === 'update' ? player(op, plan()) : player(op));
      if (!state.ok || !state.active) return finish({ reason: state.reason ?? 'error' });
      playing = state.playing;
      if (playing) {
        const remaining = state.remainingMs ?? (layout.ready ? launchTiming.duration : 5000) - state.elapsedMs;
        timer = setTimeout(() => invoke('status'), Math.max(16, Math.ceil(remaining)));
        timer.unref();
      }
    } catch { finish({ reason: 'error' }); }
  }
  function sync() {
    const run = visible && !layout.hidden;
    if (run !== playing) {
      invoke(run ? 'show' : 'pause');
      if (!ended && mounted) mark(run ? 'native-show' : 'native-pause');
    }
  }
  function update(e: IpcMainEvent, next: Layout) {
    if (ended || !mounted || !trustedFrame(e)) return;
    const [width, height] = win.getContentSize();
    const zoom = wc.getZoomFactor();
    if (!validLayout(next, width / zoom, height / zoom) || (layout.ready && !next.ready)) return;
    const prev = layout;
    layout = next;
    if (next.ready && !prev.ready) mark('native-ready');
    invoke('update');
    sync();
  }
  function resize() { invoke('update'); }
  try {
    ink = JSON.parse(player('ink'));
    const result: Status = JSON.parse(player('mount', plan(), win.getNativeWindowHandle()));
    mounted = result.ok && result.active;
  } catch { /* Failed attachment falls back before the page starts. */ }
  if (mounted) {
    wc.on('before-input-event', key);
    wc.on('before-mouse-event', mouse);
    win.on('resize', resize);
    win.on('move', resize);
    ipc.on('pi:nativeLaunchState', update);
    mark('native-mounted');
  } else {
    try { player('dismiss'); } catch { /* No layer to keep. */ }
    mark('native-fallback');
  }
  ipc.handle('pi:nativeLaunch', event => {
    if (!mounted || !trustedFrame(event)) return false;
    // A real first input can arrive before the preload starts listening.
    if (ended) wc.send('pi:nativeLaunchEnded', ended);
    return true;
  });
  return { dispose, visibility(next: boolean) { visible = next; sync(); } };
}
