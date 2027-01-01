import type { IpcRenderer } from 'electron';
import { prepareLaunch, playLaunch } from './launch';

// A hidden stage is the handshake with React in the other JS world. Only
// the preload can talk to the layer; the page never receives a native API.
export function installNativeLaunch(ipc: IpcRenderer, theme: string) {
  const navigation = () => performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming | undefined;
  const initial = navigation();
  if (initial && initial.type !== 'navigate') return;
  const controller = new AbortController();
  const { signal } = controller;
  const reduced = matchMedia('(prefers-reduced-motion: reduce)');
  let native: boolean | undefined;
  let stage: HTMLElement | null = null;
  let shown = false, started = false, finished = false;
  let lastState = '';
  const root = new MutationObserver(setTheme);
  const layout = new MutationObserver(publish);
  function setTheme() {
    const html = document.documentElement;
    if (!html) return;
    root.disconnect();
    if (theme === 'dark' || theme === 'light') html.dataset.theme = theme;
  }
  function rail() {
    // React renders the welcome dialog before its effect calls showModal().
    if (document.querySelector('dialog.companion-intro')) return null;
    const target = document.querySelector('.pi-sidebar .pa-brand svg');
    if (!target) return null;
    const { left, top, width, height } = target.getBoundingClientRect();
    return width > 0 && height > 0 && left >= 0 && top >= 0 ? { left, top, width, height } : null;
  }
  function publish() {
    if (!native || signal.aborted) return;
    const ready = !!stage?.dataset.ready;
    const state = { ready, hidden: document.hidden, rail: ready ? rail() : null };
    const key = JSON.stringify(state);
    if (key === lastState) return;
    lastState = key;
    ipc.send('pi:nativeLaunchState', state);
  }
  function visibility(_event: unknown, visible = true) {
    shown = visible;
    if (native === false) playLaunch(visible);
    else if (native && visible && !started) {
      started = true;
      performance.mark('friend-launch-start', { detail: { native: true } });
    }
  }
  function release() {
    controller.abort();
    layout.disconnect();
    ipc.removeListener('pi:nativeLaunchEnded', ended);
  }
  function detach(reason?: string, input?: string) {
    if (finished) return;
    finished = true;
    ipc.removeListener('pi:playLaunch', visibility);
    ipc.send('pi:launchFinished', reason, input);
  }
  function stop(reason: string, input?: string) {
    if (signal.aborted) return;
    release();
    stage?.remove();
    performance.mark('friend-launch-finish', { detail: { reason, input, native: true } });
    detach(reason, input);
  }
  function ended(_event: unknown, detail?: { reason?: string; input?: string }) {
    const reason = detail?.reason;
    if (!reason || !['complete', 'input', 'error', 'reduced-motion', 'timeout', 'navigation'].includes(reason))
      return stop('error');
    const key = detail?.input;
    stop(reason, reason === 'input' && key && ['keydown', 'pointerdown', 'wheel'].includes(key) ? key : undefined);
  }
  function select() {
    if (signal.aborted || native === undefined) return;
    if (native) {
      visibility(undefined, shown);
      publish();
      return;
    }
    if (!stage) return;
    // A late failed attachment can race a mounted rail or welcome dialog.
    // Hand off once, retaining both the show signal and the ready marker.
    release();
    delete stage.dataset.nativeLaunch;
    prepareLaunch(theme, detach);
    if (document.querySelector('dialog.companion-intro:modal') && !stage.matches(':popover-open')) {
      stage.popover = 'manual';
      stage.showPopover();
    }
    if (stage.dataset.ready) stage.dispatchEvent(new Event('launch-ready'));
    if (shown) playLaunch();
  }
  function parsed() {
    const nav = navigation();
    if (nav && nav.type !== 'navigate') return stop('navigation');
    stage = document.getElementById('friend-launch');
    if (!stage) return stop('error');
    stage.dataset.nativeLaunch = '';
    stage.addEventListener('launch-error', () => stop('error'), { signal });
    stage.addEventListener('launch-ready', () => {
      const app = document.getElementById('root');
      if (app) layout.observe(app, { childList: true, subtree: true, attributes: true, attributeFilter: ['class', 'open', 'hidden'] });
      publish();
    }, { signal });
    select();
  }
  ipc.on('pi:playLaunch', visibility);
  ipc.on('pi:nativeLaunchEnded', ended);
  for (const name of ['pointerdown', 'keydown', 'wheel', 'beforeinput', 'paste'])
    window.addEventListener(name, () => stop('input', name), { capture: true, passive: true, signal });
  window.addEventListener('resize', publish, { signal });
  document.addEventListener('visibilitychange', publish, { signal });
  reduced.addEventListener('change', () => { if (reduced.matches) stop('reduced-motion'); }, { signal });
  if (document.documentElement) setTheme();
  else root.observe(document, { childList: true });
  // Accessibility can change after the host mounts the layer but before
  // preload starts. Dismiss it immediately, keeping only the themed loader.
  if (reduced.matches) return stop('reduced-motion');
  if (document.readyState === 'loading') document.addEventListener('readystatechange', parsed, { once: true, signal });
  else parsed();
  if (signal.aborted) return;
  async function attach() {
    try { native = await ipc.invoke('pi:nativeLaunch') === true; }
    catch { native = false; }
    select();
  }
  void attach();
}
