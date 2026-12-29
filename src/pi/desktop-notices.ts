import type { MessageBoxOptions, MessageBoxReturnValue } from 'electron';
import type { CompanionAlert } from './companion-contract';

/** No titles, participant names, model content or links cross into Notification Center. */
export function urgentNotice({ conflict }: CompanionAlert, now = Date.now()) {
  if (!conflict) return {
    title: 'Friend · 紧急提醒', body: '有一件时间紧迫的事需要你确认。打开主对话查看。',
  };
  const minutes = Math.ceil((Math.max(...conflict.slots.map(s => s.start)) - now) / 60_000);
  const when = minutes > 0 && minutes <= 60 ? minutes + ' 分钟后' : '';
  return { title: 'Friend', body: when + '有两项安排重叠。点按查看冲突时段。' };
}

export function currentNotice(event: CompanionAlert, alerts: CompanionAlert[], now = Date.now()) {
  return alerts.some(a => a.id === event.id && a.at === event.at && a.conflict?.version === event.conflict?.version &&
    (!a.conflict || (!a.conflict.decision && !a.conflict.remindAt && a.conflict.until > now)));
}

type ClosePreferences = { keepAlive?: boolean; closeExplained?: boolean };
type CloseHost = {
  prompt: (options: MessageBoxOptions) => Promise<MessageBoxReturnValue>;
  save: (value: ClosePreferences) => Promise<void>;
  valid: () => boolean;
  running: number;
};

export async function closeDecision(prefs: ClosePreferences, host: CloseHost, exit = false) {
  let keepAlive = prefs.keepAlive !== false;
  const explain = !exit && !prefs.closeExplained;
  if (explain) {
    const result = await host.prompt({
      message: keepAlive ? '关闭后仍在后台运行' : '关闭后退出 Friend',
      detail: '保留后台时，任务和提醒会继续运行。点菜单栏中的 Friend 图标即可回来。完全退出会停止本机任务和提醒。可在设置中更改。',
      checkboxLabel: '关闭主窗口后保留后台', checkboxChecked: keepAlive,
      buttons: ['知道了', '退出并停止任务…', '取消'], defaultId: 0, cancelId: 2, noLink: true,
    });
    if (!host.valid() || result.response === 2) return;
    keepAlive = result.checkboxChecked;
    exit = result.response === 1;
  }
  if (exit || !keepAlive) {
    const result = await host.prompt({
      type: 'warning', message: '退出 Friend？',
      detail: (host.running ? '正在执行的 ' + host.running + ' 项本机任务和' : '本机任务和') + '后台提醒将停止。',
      buttons: ['取消', '退出并停止'], defaultId: 0, cancelId: 0, noLink: true,
    });
    if (!host.valid() || result.response !== 1) return;
  }
  if (explain) await host.save({ keepAlive, closeExplained: true });
  if (host.valid()) return exit || !keepAlive ? 'quit' : 'hide';
}
