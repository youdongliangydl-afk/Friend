import * as electron from 'electron';

type Actions = {
  show: () => void;
  assistant: () => void;
  settings: () => void;
  quit: () => void;
  overlay?: () => void;
  sensing?: (pause: boolean) => void;
  operations?: (pause: boolean) => void;
  keepAlive?: (enabled: boolean) => void;
};
type State = {
  menuBar: boolean;
  keepAlive?: boolean;
  keepAwake: boolean;
  running: number;
  waiting: number;
  scheduled: boolean;
  assistantEnabled?: boolean;
  sensing?: 'off' | 'active' | 'paused';
  operationsPaused?: boolean;
  activity?: { title: string; detail?: string };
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
    const controls: Electron.MenuItemConstructorOptions[] = [];
    if (actions.keepAlive) controls.push({
      label: '关闭主窗口后保留后台', type: 'checkbox', checked: state.keepAlive !== false,
      click: () => actions.keepAlive?.(state.keepAlive === false),
    });
    if (state.assistantEnabled !== false && actions.sensing && state.sensing) {
      const sensing = state.sensing;
      controls.push({
        label: sensing === 'off' ? '主动感知已关闭' : sensing === 'active' ? '暂停主动感知' : '恢复主动感知',
        enabled: sensing !== 'off',
        click: () => actions.sensing?.(sensing === 'active'),
      });
    }
    if (actions.operations && state.operationsPaused !== undefined) {
      const paused = state.operationsPaused;
      controls.push({ label: paused ? '恢复电脑操作' : '暂停电脑操作', click: () => actions.operations?.(!paused) });
    }
    const status = `运行中 ${state.running} · 待处理 ${state.waiting}`;
    const name = actions.overlay ? 'Friend · 后台运行中 · ' + status : status;
    const label = (value: string) => value.replace(/[\r\n\t]/gu, ' ').trim().slice(0, 100);
    tray.setContextMenu(runtime.Menu.buildFromTemplate([
      { label: name, enabled: false },
      ...(state.activity?.title ? [{ label: label(state.activity.title), sublabel: state.activity.detail && label(state.activity.detail), enabled: false }] : []),
      { type: 'separator' },
      ...controls,
      ...(controls.length ? [{ type: 'separator' as const }] : []),
      { label: actions.overlay ? '打开主窗口' : '打开 Friend', click: actions.show },
      ...(state.assistantEnabled === false ? [] : [
        { label: '个人助理', click: actions.assistant },
        ...(actions.overlay ? [{ label: '打开悬浮窗', click: actions.overlay }] : []),
      ]),
      { label: '设置', click: actions.settings },
      { type: 'separator' },
      { label: actions.overlay ? '退出 Friend' : '退出', click: actions.quit },
    ]));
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
        next.keepAlive !== state.keepAlive ||
        next.running !== state.running ||
        next.waiting !== state.waiting ||
        next.assistantEnabled !== state.assistantEnabled ||
        next.sensing !== state.sensing || next.operationsPaused !== state.operationsPaused ||
        next.activity?.title !== state.activity?.title || next.activity?.detail !== state.activity?.detail;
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
