import { Icon } from '../../renderer/Icons';
import type { Snapshot } from '../shared';
import { TerminalTasksOverview } from './TerminalTasksOverview';
import './work-navigation-actions.css';

type Props = {
  snapshot: Snapshot;
  selectedId?: string;
  onSelect: (id: string) => void;
  onNew: () => void;
  onSearch: () => void;
  onResources: () => void;
  onSchedules: () => void;
  hint: (label: string, action: 'newTask' | 'search') => string;
};

export function WorkNavigationActions({
  snapshot, selectedId, onSelect, onNew, onSearch, onResources, onSchedules, hint,
}: Props) {
  const schedules = snapshot.chatSchedules?.filter(rule => rule.enabled).length ?? 0;
  return (
    <nav className="work-navigation-actions" aria-label="会话与工具">
      <div className="work-navigation-primary">
        <button type="button" className="pi-nav-button pi-new-chat"
          aria-label="新建会话" title={hint('新建会话', 'newTask')} onClick={() => onNew()}>
          <Icon name="plus" size={16} />
          <span className="pi-label">新建会话</span>
        </button>
        <button type="button" className="pi-nav-button work-find"
          aria-label="搜索会话" title={hint('搜索项目与会话', 'search')} onClick={onSearch}>
          <Icon name="search" size={18} />
        </button>
      </div>
      <div className="work-navigation-tools">
        <button type="button" className="pi-nav-button" aria-label="插件 · 技能"
          title="插件 · 技能" onClick={onResources}>
          <Icon name="skills" size={18} />
        </button>
        <button type="button" className="pi-nav-button" aria-label="定时"
          title={schedules ? '定时 · ' + schedules + ' 个已启用' : '定时'} onClick={onSchedules}>
          <Icon name="schedule" size={18} />
        </button>
        <TerminalTasksOverview snapshot={snapshot} selectedId={selectedId} onSelect={onSelect} />
      </div>
    </nav>
  );
}
