import { Icon } from '../../renderer/Icons';
import './capability-sources.css';

type Props = { busy: boolean; create: () => void; install: () => void };

export function CapabilitySources({ busy, create, install }: Props) {
  return (
    <div className="pi-capability-sources">
      <div data-pref-anchor="创建新能力">
        <Icon name="smart" size={22} />
        <div>
          <strong>创建新能力</strong>
          <p>在新的 Work 临时会话中，用自己的话描述想重复完成的任务。</p>
        </div>
        <button type="button" className="pi-button" disabled={busy} onClick={create}>
          进入创造模式
        </button>
      </div>
      <div data-pref-anchor="安装 Skill">
        <Icon name="file" size={22} />
        <div>
          <strong>安装本地技能</strong>
          <p>选择可信的技能说明文件，安装后供会话使用。</p>
        </div>
        <button type="button" className="pi-button" disabled={busy} onClick={install}>
          选择 SKILL.md
        </button>
      </div>
    </div>
  );
}
