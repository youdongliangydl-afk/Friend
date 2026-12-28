import type { MacState } from '../doro-mac-types';

/** A preference, a macOS grant and a usable action are three separate facts. */
export function computerCapabilities(state: MacState) {
  const { policy, accessibility, freefallReady, inputMonitoring, inputPosting, screenCapture } = state;
  const windowsOff = policy.control === 'off' && !policy.foreground && !policy.visual;
  const off = windowsOff && !state.sharedDesktop && policy.mail === 'off';
  const preferences = [
    windowsOff ? '窗口操作、前台操作和截图均关闭' : [
      '窗口' + ({ off:'关闭', read:'仅读取', interact:'可操作' } as const)[policy.control],
      '前台操作' + (policy.foreground ? '开启' : '关闭'),
      '截图' + (policy.visual ? '开启' : '关闭'),
    ].join('，'),
    state.sharedDesktop ? '共享桌面开启' : '',
    policy.mail === 'off' ? '' : policy.mail === 'read' ? '邮件仅读取' : '邮件可拟草稿',
  ].filter(Boolean).join('，');
  const missing = [
    !accessibility && '辅助功能未授权',
    !freefallReady && 'Freefall 组件未就绪',
    inputPosting === false ? 'Freefall 尚未获准控制鼠标和键盘' : inputPosting !== true && '键鼠权限待核对',
    inputMonitoring !== true && '输入监控未授权',
    policy.visual && !screenCapture && '录屏未授权',
  ].filter(Boolean).join(' · ');
  const canRead = policy.control !== 'off' && accessibility;
  const canUse = canRead && policy.control === 'interact';
  const canUseForeground = canUse && policy.foreground && freefallReady && inputMonitoring && inputPosting;
  const ability = !canRead ? '助理目前无法读取或操作目标窗口，也不能代你使用鼠标和键盘。' :
    [canUse ? '后台可读取和操作目标窗口' : '后台只能读取目标窗口控件',
      canUseForeground ? '前台操作需在主对话确认范围' : '不能代你使用前台键鼠',
      policy.visual && screenCapture ? '明确要求后可共享目标窗口截图' : ''].filter(Boolean).join('，') + '。';
  return { off, preferences, missing, ability };
}
