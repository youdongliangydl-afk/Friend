import { Icon } from '../../renderer/Icons';
import { NavigationGlyph } from './SidebarChrome';
import type { Snapshot } from '../shared';
import { TerminalTasksOverview } from './TerminalTasksOverview';
import './work-navigation-actions.css';

type Props = {
  snapshot: Snapshot;
  selectedId?: string;
  onSelect: (id: string) => void;
  onNew: () => void;
  onNewProject: () => void;
  onSearch: () => void;
  onResources: () => void;
  onSchedules: () => void;
  reviewing: boolean;
  reviewCount: number;
  onToggleReview: () => void;
  hint: (label: string, action: 'newTask' | 'search') => string;
};

export function WorkNavigationActions({
  snapshot, selectedId, onSelect, onNew, onNewProject, onSearch, onResources, onSchedules,
  reviewing, reviewCount, onToggleReview, hint,
}: Props) {
  const newHint = hint('新建会话', 'newTask');
  const shortcut = newHint.split(' · ')[1];
  const schedules = snapshot.chatSchedules?.filter(rule => rule.enabled).length ?? 0;
  return (
    <nav className="work-navigation-actions" aria-label="会话与工具">
      <div className="work-navigation-create">
      <button type="button" className="pi-nav-button pi-new-chat"
        aria-label="新建会话" title={newHint} onClick={() => onNew()}>
        <Icon name="plus" size={18} />
        <span className="pi-label">新建会话</span>
        {shortcut && <kbd aria-hidden="true">{shortcut}</kbd>}
      </button>
      <button type="button" className="pi-nav-button pi-new-project" aria-label="新建项目" title="新建项目" onClick={onNewProject}>
        <Icon name="folder" size={19} />
      </button>
      </div>
      <div className="work-navigation-tools">
        <button type="button" className="pi-nav-button work-find"
          aria-label="搜索会话" title={hint('搜索项目与会话', 'search')} onClick={onSearch}>
          <Icon name="search" size={19} />
        </button>
        <button type="button" className="pi-nav-button" aria-label="插件与技能"
          title="插件与技能" onClick={onResources}>
          <Icon name="skills" size={19} />
        </button>
        <button type="button" className="pi-nav-button" aria-label="定时任务"
          title={schedules ? '定时任务 · ' + schedules + ' 个已启用' : '定时任务'} onClick={onSchedules}>
          <NavigationGlyph name="calendar" size={19} />
        </button>
        <TerminalTasksOverview snapshot={snapshot} selectedId={selectedId} onSelect={onSelect} />
        <button type="button" className="pi-nav-button work-review" aria-label="审核" title="审核"
          aria-pressed={reviewing} aria-description={reviewCount ? reviewCount + ' 个会话待审核' : undefined}
          onMouseDown={event => event.preventDefault()} onClick={onToggleReview}>
          <NavigationGlyph name="review" size={19} />
          {reviewCount > 0 && <span className="work-review-count" aria-hidden="true">{reviewCount}</span>}
        </button>
      </div>
    </nav>
  );
}
