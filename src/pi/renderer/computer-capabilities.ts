import type { MacState } from '../doro-mac-types';

/** A preference, a macOS grant and a usable action are three separate facts. */
export function computerCapabilities(state: MacState) {
  const { policy, accessibility, freefallReady, inputMonitoring, inputPosting, screenCapture, screenModel } = state;
  const windowsOff = policy.control === 'off' && !policy.foreground && !policy.visual;
  const off = windowsOff && !policy.screenPerception && !policy.allowSensitive && !state.sharedDesktop && policy.mail === 'off';
  const missing = [
    !accessibility && '辅助功能未授权',
    !freefallReady && '电脑控制组件未就绪',
    inputPosting === false ? '键鼠控制未授权' : inputPosting !== true && '键鼠权限待核对',
    inputMonitoring !== true && '输入监控未授权',
    (policy.visual || policy.screenPerception) && !screenCapture && '录屏未授权',
  ].filter(Boolean).join(' · ');
  const destination = screenModel && { local: '本机', remote: '云端', unknown: '去向待核对' }[screenModel.destination];
  const model = screenModel ? [
    screenModel.destination === 'unknown' && screenModel.label === '当前模型不可用' ? '不可用' : screenModel.label,
    destination, screenModel.destination === 'unknown' ? '授权待核对' :
      screenModel.readable === false ? '应用信息或电脑感知授权不足' :
      !screenModel.vision ? '不支持图片' : screenModel.granted ? '视觉资料已授权' : '视觉资料未授权',
  ].join(' · ') : '去向与视觉授权待核对';
  const system = [accessibility ? '辅助功能已授权' : '辅助功能未授权',
    screenCapture ? '录屏已授权' : '录屏未授权'].join(' · ');
  const screenBlocker = state.paused ? '暂停中' :
    !accessibility && !screenCapture ? '待系统授权' :
    !screenModel || screenModel.destination === 'unknown' ? '待核对模型' :
    screenModel.readable === false ? '待数据授权' :
    !screenCapture ? '录屏未授权' : !screenModel.vision ? '模型不支持图片' :
    !screenModel.granted ? '待看图授权' : '';
  const screenReady = policy.screenPerception === true && !screenBlocker;
  const screenStatus = policy.screenPerception ? (screenBlocker ? '已开启 · ' + screenBlocker : '已授权 · 按需感知') :
    '未持续授权 · 可单次确认局部画面';
  return { off, missing, model, system, screenReady, screenStatus };
}
