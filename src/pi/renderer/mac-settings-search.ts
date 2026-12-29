import type { MacState } from '../doro-mac-types';

export const macSettings = [
  { label: '电脑操作', terms: 'Computer Use 本机 Mac 本机Mac 暂停电脑操作 恢复电脑操作 解除暂停' },
  { label: '系统权限', terms: '辅助功能 输入监控 录屏 权限 刷新权限 在访达中显示待授权应用' },
  { label: '屏幕感知', terms: '电脑感知 看屏 读屏 局部画面 屏幕画面 视觉资料 模型去向 撤销授权' },
  { label: '允许操作敏感场景', terms: '敏感操作 敏感页面 敏感窗口 任务授权 接手' },
  { label: '当前窗口', terms: '本次目标窗口 · 后台操作 当前窗口操作 读取窗口控件' },
  { label: '当前窗口截图', terms: '共享当前窗口截图 目标窗口截图 屏幕录制' },
  { label: 'Freefall 前台操作', terms: '前台控制 键鼠事件' },
  { label: '共享桌面', terms: '后台应用' },
  { label: '语音模型', terms: '听写 通话 本地语音 语音输入 本机语音模型 离线识别 安装语音模型 修复语音模型' },
  { label: '消息感知', terms: '程序坞 角标' },
  { label: '飞书', terms: '飞书消息感知' },
  { label: '微信', terms: '微信消息感知' },
  { label: 'Apple 邮件', terms: '邮件草稿' },
  { label: '目录动态摘要', terms: '目录变化' },
].map((item) => ({ section: '助理工具' as const, ...item, anchor: item.label }));

export function macAnchor(anchor?: string) {
  return anchor === '本机 Mac' || macSettings.some((item) => item.anchor === anchor);
}

export function macSection(anchor?: string) {
  if (!macAnchor(anchor)) return;
  if (anchor === '微信' || anchor === '飞书') return '消息感知';
  return anchor;
}

// Only project choices here. macOS permissions and the actual operation are checked separately.
export function macChoiceLabels({ policy, voiceReady, sharedDesktop }: MacState) {
  const toggle = (value?: boolean) => (value === undefined ? '' : value ? '已开启' : '已关闭');
  return {
    屏幕感知: toggle(policy.screenPerception === true),
    允许操作敏感场景: toggle(policy.allowSensitive === true),
    当前窗口: { off: '已关闭', read: '读取', interact: '操作' }[policy.control],
    当前窗口截图: toggle(policy.visual),
    'Freefall 前台操作': toggle(policy.foreground === true),
    共享桌面: toggle(sharedDesktop),
    语音模型: voiceReady === undefined ? '' : voiceReady ? '已就绪' : '未安装',
  };
}
