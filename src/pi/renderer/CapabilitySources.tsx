import { Icon } from '../../renderer/Icons';
import './capability-sources.css';

type Props = { busy: boolean; create: () => void; install: () => void };

export function CapabilitySources({ busy, create, install }: Props) {
  return (
    <div className="pi-capability-sources">
      <button className="pi-button" data-pref-anchor="安装 Skill" disabled={busy}
        title="请选择可信的本地 SKILL.md" onClick={install}>
        <Icon name="file" size={16} />安装技能
      </button>
      <button className="pi-button pi-primary" data-pref-anchor="创建新能力" disabled={busy} onClick={create}>
        <Icon name="plus" size={16} />在对话中创建
      </button>
    </div>
  );
}
