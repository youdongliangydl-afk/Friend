import { Icon, type IconName } from '../../renderer/Icons';

const icons: Record<string, IconName> = {
  '屏幕感知': 'eye', '允许操作敏感场景': 'hand',
  '当前窗口截图': 'eye', '系统权限': 'shield', 'Freefall 前台操作': 'hand',
  '共享桌面': 'forward', '消息感知': 'chat', '目录动态摘要': 'folder', 'Apple 邮件': 'file',
};

export function MacSettingsIcon({ label }: { label: string }) {
  if (label === '电脑操作' || label === '当前窗口' || label === '语音模型')
    return <svg width="18" height="18" viewBox="0 0 20 20" fill="none" stroke="currentColor"
      strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {label === '语音模型'
        ? <path d="M2 8v4m4-7v10M10 2v16m4-13v10m4-7v4"/>
        : <path d="M2 3h16v11H2zM10 14v3m-4 0h8"/>}
    </svg>;
  return <Icon name={icons[label] ?? 'chat'} size={18} />;
}

export function MacSearchEntry({ label, status }: { label: string; status?: string }) {
  return <>
    <MacSettingsIcon label={label} />
    <span className="mac-entry-title">
      <strong>{label}</strong>
      {label === '电脑操作' && <small>当前窗口与前台操作</small>}
    </span>
    {status && <small className="mac-entry-choice">{status}</small>}
    {label !== '电脑操作' && <span aria-hidden="true" className="mac-entry-next">›</span>}
  </>;
}

export function AssistantToolsStart({ enabled, open, configure }: {
  enabled: boolean; open: () => void; configure: () => void;
}) {
  return <div className="assistant-tools-start">
    <span>{enabled ? '首次打开个人助理后可管理工具。' : '请先在实验室启用助理协作。'}</span>
    <button type="button" className="pi-button pi-primary" onClick={enabled ? open : configure}>
      {enabled ? '打开个人助理' : '前往实验室'} <Icon name="forward" size={16} />
    </button>
  </div>;
}
