import * as electron from 'electron';

type Actions = { show: () => void; assistant: () => void; settings: () => void; quit: () => void };
type State = {
  menuBar: boolean;
  keepAwake: boolean;
  running: number;
  waiting: number;
  scheduled: boolean;
  assistantEnabled?: boolean;
};
type Runtime = Pick<typeof electron, 'Tray' | 'Menu' | 'nativeImage' | 'powerMonitor' | 'powerSaveBlocker'>;

/** Runtime injection permits lifecycle tests without starting Electron. */
export function createAppPresence(actions: Actions, runtime: Runtime = electron) {
  let state: State = { menuBar: false, keepAwake: false, running: 0, waiting: 0, scheduled: false };
  let tray: Electron.Tray | undefined;
  let blocker: number | undefined;
  let suspended = false;
  let disposed = false;
  let battery = runtime.powerMonitor.isOnBatteryPower();

  function release() {
    if (blocker !== undefined) {
      runtime.powerSaveBlocker.stop(blocker);
      blocker = undefined;
    }
  }
  function reconcilePower() {
    const needed =
      !disposed && !suspended && state.keepAwake && !battery && (state.running > 0 || state.scheduled);
    if (needed && blocker === undefined) blocker = runtime.powerSaveBlocker.start('prevent-app-suspension');
    else if (!needed) release();
  }
  function makeIcon() {
    // A tilted beer mug with a foam cap and a single splash, drawn as a template
    // so macOS can tint the menu bar independently of the app theme.
    const glyph = [
      '          ##    ',
      '      #######  #',
      '     ##     ### ',
      '    ##       ###',
      '    ##########  ',
      '  ####  ######  ',
      ' ## ##  ##  ##  ',
      ' #  ## ###  ##  ',
      ' #  #  ### ###  ',
      '## ##  ##  ##   ',
      '## ## ###  ##   ',
      ' #### ### ###   ',
      '   #########    ',
      '   #########    ',
      '       #####    ',
      '                ',
    ];
    const pixels = Buffer.alloc(16 * 16 * 4);
    glyph.forEach((row, y) => {
      for (let x = 0; x < row.length; x++) if (row[x] === '#') pixels[(y * 16 + x) * 4 + 3] = 255;
    });
    const image = runtime.nativeImage.createFromBitmap(pixels, { width: 16, height: 16, scaleFactor: 1 });
    if (image.isEmpty()) throw new Error('Friend tray icon could not be created');
    image.setTemplateImage(true);
    return image;
  }
  function reconcileTray() {
    if (!state.menuBar) {
      tray?.destroy();
      tray = undefined;
      return;
    }
    if (!tray) {
      tray = new runtime.Tray(makeIcon());
      tray.setToolTip('Friend');
      tray.on('click', actions.show);
    }
    tray.setContextMenu(
      runtime.Menu.buildFromTemplate([
        { label: `运行中 ${state.running} · 待处理 ${state.waiting}`, enabled: false },
        { type: 'separator' },
        { label: '打开 Friend', click: actions.show },
        ...(state.assistantEnabled === false ? [] : [{ label: 'Doro助理', click: actions.assistant }]),
        { label: '设置', click: actions.settings },
        { type: 'separator' },
        { label: '退出', click: actions.quit },
      ]),
    );
  }
  const onAc = () => {
    battery = false;
    reconcilePower();
  };
  const onBattery = () => {
    battery = true;
    reconcilePower();
  };
  const onSuspend = () => {
    suspended = true;
    reconcilePower();
  };
  const onResume = () => {
    suspended = false;
    battery = runtime.powerMonitor.isOnBatteryPower();
    reconcilePower();
  };
  runtime.powerMonitor.on('on-ac', onAc);
  runtime.powerMonitor.on('on-battery', onBattery);
  runtime.powerMonitor.on('suspend', onSuspend);
  runtime.powerMonitor.on('resume', onResume);
  return {
    update(next: State) {
      if (disposed) return;
      const refresh =
        next.menuBar !== state.menuBar ||
        next.running !== state.running ||
        next.waiting !== state.waiting ||
        next.assistantEnabled !== state.assistantEnabled;
      state = { ...next };
      battery = runtime.powerMonitor.isOnBatteryPower();
      reconcilePower();
      if (refresh) reconcileTray();
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      release();
      tray?.destroy();
      tray = undefined;
      runtime.powerMonitor.removeListener('on-ac', onAc);
      runtime.powerMonitor.removeListener('on-battery', onBattery);
      runtime.powerMonitor.removeListener('suspend', onSuspend);
      runtime.powerMonitor.removeListener('resume', onResume);
    },
  };
}
