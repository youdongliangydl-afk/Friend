import type { BrowserWindow } from 'electron';

// Only the first main document owns the launch. Native visibility matters even
// with backgroundThrottling disabled, when a hidden page can keep receiving rAF.
export function trackLaunchWindow(win: BrowserWindow) {
  const contents = win.webContents;
  const ipc = contents.ipc;
  let visible = false;
  let initialNavigationSeen = false;

  function publish(next: boolean, replay = false) {
    if (win.isDestroyed() || contents.isDestroyed()) return dispose();
    if (next === visible && !replay) return;
    visible = next;
    contents.send('pi:playLaunch', visible);
  }
  function show() {
    if (win.isDestroyed()) return dispose();
    publish(win.isVisible() && !win.isMinimized());
  }
  function pause() { publish(false); }
  function ready() {
    // A show before preload registered its listener may have gone unheard.
    if (!visible || win.isDestroyed()) return;
    publish(win.isVisible() && !win.isMinimized(), true);
  }
  function navigation({ isMainFrame, isSameDocument }: Electron.WebContentsDidStartNavigationEventParams) {
    if (!isMainFrame || isSameDocument) return;
    if (initialNavigationSeen) return dispose();
    initialNavigationSeen = true;
  }
  function dispose() {
    win.off('show', show);
    win.off('restore', show);
    win.off('hide', pause);
    win.off('minimize', pause);
    win.off('closed', dispose);
    contents.off('dom-ready', ready);
    contents.off('did-start-navigation', navigation);
    contents.off('render-process-gone', dispose);
    contents.off('destroyed', dispose);
    ipc.off('pi:launchFinished', dispose);
  }

  win.on('show', show);
  win.on('restore', show);
  win.on('hide', pause);
  win.on('minimize', pause);
  win.once('closed', dispose);
  contents.once('dom-ready', ready);
  contents.on('did-start-navigation', navigation);
  contents.once('render-process-gone', dispose);
  contents.once('destroyed', dispose);
  ipc.once('pi:launchFinished', dispose);
}
